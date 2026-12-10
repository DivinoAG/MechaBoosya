'use strict';

// The guard is the only code in the bot that punishes a member without being asked, so every
// branch that can fire it — and every branch that must not — is pinned here.

require('../test-support/quiet-console').quietConsole();

const test = require('node:test');
const assert = require('node:assert');

const { createSpamGuard, SPAM_WINDOW_MS, SPAM_CHANNEL_THRESHOLD } = require('./spam-guard');

const TEXT = 'free nitro at the link in my profile';
const GUILD_ID = 'g1';
const LOG_CHANNEL_ID = 'log1';

function harness({ rolePosition = 10, muteRolePosition = 5, roleAddRejects = false } = {}) {
    const deleted = [];
    const log = [];
    // Records any timeout call: the muted role is the punishment, so this must stay empty.
    const timeouts = [];
    const rolesAdded = [];
    // What the guard writes to the server terminal (console), captured as one string per call.
    const lines = [];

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
                    if (roleAddRejects) throw new Error('Missing Permissions');
                    rolesAdded.push({ userId, roleId: role.id, reason });
                },
            },
            timeout: async (ms, reason) => {
                timeouts.push({ userId, ms, reason });
            },
        };
    }

    function message({ id, userId = 'u1', content = TEXT, channelId, channelName = channelId, bot = false, embeds, attachments }) {
        return {
            id,
            content,
            embeds,
            attachments,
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

    const guard = createSpamGuard({
        client,
        store,
        log: {
            log: (...args) => lines.push(args.join(' ')),
            error: (...args) => lines.push(args.join(' ')),
            warn: () => {},
        },
        now,
    });

    return { guard, message, deleted, log, lines, timeouts, rolesAdded, advance };
}

test.afterEach(() => {
    delete process.env.SPAM_MUTE_ROLE_ID;
});

test('the same text in three channels is deleted and the alert is written', async () => {
    const h = harness();
    const a = h.message({ id: 'm1', channelId: 'c1' });
    const b = h.message({ id: 'm2', channelId: 'c2' });
    const c = h.message({ id: 'm3', channelId: 'c3' });

    await h.guard.handle(a);
    await h.guard.handle(b);
    assert.deepStrictEqual(h.deleted, [], 'two channels is not spam yet');

    await h.guard.handle(c);

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
    assert.strictEqual(h.log.length, 1);
    assert.match(h.log[0].content, /<@u1>/);
    assert.match(h.log[0].content, /3 channels/);
    assert.match(h.log[0].content, /not set, nobody muted/, 'the alert says what happened about the mute');
    assert.deepStrictEqual(h.log[0].allowedMentions, { parse: [], users: ['u1'] }, 'the alert tags the author and nothing else');
    assert.deepStrictEqual(h.timeouts, [], 'the role is the punishment, never a timeout');
    assert.strictEqual(h.lines.length, 1, 'a hit is written to the server terminal as well');
    assert.match(h.lines[0], /^\[spam\] u1\(user-u1\) 3 message\(s\) in 3 channels \(c1, c2, c3\) · 3 deleted/);
});

test('a four-character repeat is a hit: there is no minimum length', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: 'Test' }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
});

test('the same link pasted in three channels is a hit', async () => {
    const h = harness();
    const link = 'https://example.com/free-nitro';
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: link }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
});

test('an embed-only message carries the payload: same embed in three channels is a hit', async () => {
    const h = harness();
    const embed = { url: 'https://example.com/free-nitro', title: 'FREE NITRO' };
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: '', embeds: [embed] }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
});

test('an empty message and a different embed do not match each other', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1', content: '', embeds: [{ url: 'https://a.example' }] }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2', content: '', embeds: [{ url: 'https://b.example' }] }));
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c3', content: 'some actual text' }));

    assert.deepStrictEqual(h.deleted, []);
});

test('the same file with no caption in three channels is a hit', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: '', attachments: new Map([['a1', { name: 'nitro.png', size: 47_213 }]]) }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
});

test('the same file name at a different size is not the same file', async () => {
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1', content: '', attachments: new Map([['a1', { name: 'shot.png', size: 1_000 }]]) }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2', content: '', attachments: new Map([['a1', { name: 'shot.png', size: 2_000 }]]) }));
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c3', content: '', attachments: new Map([['a1', { name: 'shot.png', size: 3_000 }]]) }));

    assert.deepStrictEqual(h.deleted, []);
});

test('a caption takes precedence over the file, so identical images with different captions do not match', async () => {
    const h = harness();
    const file = new Map([['a1', { name: 'nitro.png', size: 47_213 }]]);
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1', content: 'look at this', attachments: file }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2', content: 'and this too', attachments: file }));
    await h.guard.handle(h.message({ id: 'm3', channelId: 'c3', content: 'one more here', attachments: file }));

    assert.deepStrictEqual(h.deleted, [], 'the documented shortcut: the text is what gets compared');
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
    assert.deepStrictEqual(h.rolesAdded, [], 'no muted role configured in this case, so no mute either');
    assert.deepStrictEqual(h.timeouts, [], 'and no timeout at all');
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

test('very short messages are caught like any other repeat', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId, content: 'lol' }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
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
    assert.deepStrictEqual(h.timeouts, [], 'the role is the whole punishment; no timeout is applied');
});

test('no role is touched when the muted role is not configured', async () => {
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.rolesAdded, [], 'there is no fallback punishment');
    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3'], 'the messages are still deleted');
    assert.match(h.log[0].content, /SPAM_MUTE_ROLE_ID not set/, 'the alert names the missing configuration');
});

test('a mute role above the bot is refused rather than silently ignored', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'muted';
    const h = harness({ rolePosition: 1, muteRolePosition: 5 });
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.rolesAdded, []);
    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3'], 'the delete does not depend on the role');
    assert.match(h.log[0].content, /sits above the bot/, 'the alert explains why nobody was muted');
});

test('a failed role add still deletes the messages and still writes the log', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'muted';
    const h = harness({ roleAddRejects: true });
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3']);
    assert.strictEqual(h.log.length, 1);
    assert.match(h.log[0].content, /muted role failed/);
});

test('one message that cannot be deleted does not stop the others', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'muted';
    const h = harness();
    await h.guard.handle(h.message({ id: 'm1', channelId: 'c1' }));
    await h.guard.handle(h.message({ id: 'm2', channelId: 'c2' }));
    await h.guard.handle(h.message({ id: 'undeletable3', channelId: 'c3' }));

    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2']);
    assert.strictEqual(h.rolesAdded.length, 1, 'the mute does not depend on every delete landing');
});

test('one punishment per run: the same member is not muted twice for one burst', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'muted';
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }
    await h.guard.handle(h.message({ id: 'm4', channelId: 'c4' }));

    assert.strictEqual(h.rolesAdded.length, 1);
    assert.strictEqual(h.log.length, 1);
    assert.deepStrictEqual(h.deleted.sort(), ['m1', 'm2', 'm3'], 'the burst was already handled');
});

test('a muted role id that does not exist is named in the alert', async () => {
    process.env.SPAM_MUTE_ROLE_ID = 'gone';
    const h = harness();
    for (const [id, channelId] of [['m1', 'c1'], ['m2', 'c2'], ['m3', 'c3']]) {
        await h.guard.handle(h.message({ id, channelId }));
    }

    assert.deepStrictEqual(h.rolesAdded, []);
    assert.match(h.log[0].content, /muted role gone not found/);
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
