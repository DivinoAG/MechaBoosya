'use strict';

// The guard is the only code in the bot that punishes a member without being asked, so every
// branch that can fire it — and every branch that must not — is pinned here.

require('../test-support/quiet-console').quietConsole();

const test = require('node:test');
const assert = require('node:assert');

const { createSpamGuard, SPAM_WINDOW_MS, SPAM_CHANNEL_THRESHOLD, SPAM_TIMEOUT_MS } = require('./spam-guard');

const TEXT = 'free nitro at the link in my profile';
const GUILD_ID = 'g1';
const LOG_CHANNEL_ID = 'log1';

function harness({ rolePosition = 10, muteRolePosition = 5, timeoutRejects = false } = {}) {
    const deleted = [];
    const log = [];
    const timeouts = [];
    const rolesAdded = [];

    const logChannel = {
        send: async payload => {
            log.push(payload);
        },
    };

    const client = {
        channels: {
            fetch: async id => (id === LOG_CHANNEL_ID ? logChannel : null),
        },
    };

    const store = {
        getSetting: (guildId, key) => {
            void guildId;
            return key === 'log_channel' ? LOG_CHANNEL_ID : null;
        },
    };

    const muteRole = { id: 'muted', position: muteRolePosition };

    const guild = {
        id: GUILD_ID,
        roles: { fetch: async id => (id === 'muted' ? muteRole : null) },
        members: {
            me: { roles: { highest: { position: rolePosition } } },
            fetch: async id => makeMember(id),
        },
    };

    function makeMember(userId) {
        return {
            id: userId,
            roles: {
                add: async (role, reason) => {
                    rolesAdded.push({ userId, roleId: role.id, reason });
                },
            },
            timeout: async (ms, reason) => {
                if (timeoutRejects) throw new Error('Missing Permissions');
                timeouts.push({ userId, ms, reason });
            },
        };
    }

    function message({ id, userId = 'u1', content = TEXT, channelId, channelName = channelId, bot = false }) {
        return {
            id,
            content,
            channelId,
            channel: { id: channelId, name: channelName },
            author: { id: userId, bot, username: `user-${userId}` },
            guild,
            member: makeMember(userId),
            delete: async () => {
                if (id.startsWith('undeletable')) throw new Error('Unknown Message');
                deleted.push(id);
            },
        };
    }

    let clock = 1_000;
    const now = () => clock;
    const advance = ms => {
        clock += ms;
    };

    const guard = createSpamGuard({ client, store, log: { error: () => {}, warn: () => {}, log: () => {} }, now });

    return { guard, message, deleted, log, timeouts, rolesAdded, advance };
}

test.afterEach(() => {
    delete process.env.SPAM_MUTE_ROLE_ID;
});

test('the same text in three channels is deleted, the member timed out and the log written', async () => {
    const h = harness();
    const a = h.message({ id: 'm1', channelId: 'c1' });
    const b = h.message({ id: 'm2', channelId: 'c2' });
    const c = h.message({ id: 'm3', channelId: 'c3' });

    await h.guard.handle(a);
    await h.guard.handle(b);
    assert.deepStrictEqual(h.deleted, [], 'two channels is not spam yet');

    await h.guard.handle(c);

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
    assert.deepStrictEqual(h.timeouts, [{ userId: 'u1', ms: SPAM_TIMEOUT_MS, reason: 'cross-channel spam' }]);
    assert.strictEqual(h.log.length, 1);
    assert.match(h.log[0].content, /<@u1>/);
    assert.match(h.log[0].content, /3 channels/);
    assert.deepStrictEqual(h.log[0].allowedMentions, { parse: [] }, 'the alert must not ping anyone');
});

test('the same text from different members is not spam, however many channels it reaches', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', userId: 'u1', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'm2', userId: 'u2', channelId: 'c2' }));
    await h.guard.handle(h.message({ id: 'm3', userId: 'u3', channelId: 'c3' }));

    assert.deepStrictEqual(h.deleted, [], 'only one member repeating the text is a spam run');
    assert.deepStrictEqual(h.timeouts, []);
    assert.deepStrictEqual(h.log, []);
});

test('two members at two channels each do not add up to one spam run', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'a1', userId: 'u1', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'a2', userId: 'u1', channelId: 'c2' }));
    await h.guard.handle(h.message({ id: 'b1', userId: 'u2', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'b2', userId: 'u2', channelId: 'c2' }));

    assert.deepStrictEqual(h.deleted, []);
    assert.deepStrictEqual(h.timeouts, []);
});

test('a bystander posting the same text loses nothing', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'x1', userId: 'spammer', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'x2', userId: 'spammer', channelId: 'c2' }));
    await h.guard.handle(h.message({ id: 'bystander', userId: 'u2', channelId: 'c3' }));
    await h.guard.handle(h.message({ id: 'x3', userId: 'spammer', channelId: 'c4' }));

    assert.deepStrictEqual(h.deleted.sort(), ['x1', 'x2', 'x3'], 'only the spammer is punished');
    assert.deepStrictEqual(h.timeouts, [{ userId: 'spammer', ms: SPAM_TIMEOUT_MS, reason: 'cross-channel spam' }]);
    assert.match(h.log[0].content, /<@spammer>/, 'the alert names the spammer, not the bystander');
});

test('two channels inside the window is not spam', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2' }));

    assert.deepStrictEqual(h.deleted, []);
    assert.deepStrictEqual(h.timeouts, []);
    assert.deepStrictEqual(h.log, []);
});

test('repeating the same text inside one channel is not spam', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c1' }));

    assert.deepStrictEqual(h.deleted, []);
    assert.deepStrictEqual(h.timeouts, []);
});

test('case, surrounding and repeated whitespace do not hide a duplicate', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1', content: '  FREE   Nitro At The Link  ' }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2', content: 'free nitro at the link' }));
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c3', content: 'Free Nitro  at the  link' }));

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
});

test('entries older than the window do not count', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1' }));
    h.advance(SPAM_WINDOW_MS + 1);
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2' }));
    h.advance(SPAM_WINDOW_MS + 1);
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c3' }));

    assert.deepStrictEqual(h.deleted, []);
    assert.deepStrictEqual(h.timeouts, []);
});

test('different text in three channels is not spam', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1', content: 'first message here' }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2', content: 'a different message' }));
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c3', content: 'something else entirely' }));

    assert.deepStrictEqual(h.deleted, []);
});

test('very short messages are ignored even across three channels', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: 'lol' }));
    }

    assert.deepStrictEqual(h.deleted, []);
    assert.deepStrictEqual(h.timeouts, []);
});

test('messages from bots are ignored', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, bot: true }));
    }

    assert.deepStrictEqual(h.deleted, []);
    assert.deepStrictEqual(h.timeouts, []);
});

test('the muted role is added when SPAM_MUTE_ROLE_ID is set', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'muted';
    const h = harness({ muteRolePosition: 5 });
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.rolesAdded, [{ userId: 'u1', roleId: 'muted', reason: 'cross-channel spam' }]);
});

test('no role is touched when the muted role is not configured', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.rolesAdded, [], 'an unset SPAM_MUTE_ROLE_ID means timeout only');
});

test('a mute role above the bot is refused rather than silently ignored', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'muted';
    const h = harness({ rolePosition: 1, muteRolePosition: 5 });
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.rolesAdded, []);
    assert.strictEqual(h.timeouts.length, 1, 'the timeout still happened');
});

test('a refused timeout still deletes the messages and still writes the log', async () => {
    const h = harness({ timeoutRejects: true });
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
    assert.strictEqual(h.log.length, 1);
});

test('one message that cannot be deleted does not stop the others', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2' }));
    await h.guard.handle(h.message({ id: 'undeletable3', channelId: 'c3' }));

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2']);
    assert.strictEqual(h.timeouts.length, 1, 'the punishment does not depend on every delete landing');
});

test('one punishment per run: the same user cannot be timed out twice for one burst', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }
    await h.guard.handle(h.message({ id: 'm4', channelId: 'c4' }));

    assert.strictEqual(h.timeouts.length, 1);
    assert.strictEqual(h.log.length, 1);
    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3'], 'the burst was already handled');
});

test('a message with no text is ignored', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: '' }));
    }

    assert.deepStrictEqual(h.deleted, []);
});

test('the threshold is three distinct channels', () => {
    assert.strictEqual(SPAM_CHANNEL_THRESHOLD, 3);
    assert.ok(SPAM_WINDOW_MS > 0 && SPAM_WINDOW_MS <= 60_000);
});
