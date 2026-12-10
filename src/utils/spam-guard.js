'use strict';

// The same text in three channels inside half a minute is one spam run, not conversation, and
// Discord has no native rule for it. State is in memory on purpose: a restart forgets a burst in
// progress, which is the right trade for a guard that must never grow.
//
// shortcut: fixed thresholds in code, no per-guild tuning; move them to compose if a guild needs
// different numbers.

const { notify } = require('./guild-log');

const SPAM_WINDOW_MS = 30_000;
const SPAM_CHANNEL_THRESHOLD = 3;

function normalize(content) {
    return String(content ?? '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

// A run can be text, a link, an embed-only message or a file with no caption, so the compared
// payload is the text when there is one, then the embed's url/title/description, then the files'
// name and size. A link posted as text needs nothing extra: it is already the content.
// shortcut: a caption wins over the attachment, so identical images with different text never match;
// attachment urls are useless for comparison because they carry the message id.
function keyOf(message) {
    const text = normalize(message.content);
    if (text) return text;

    const embeds = message.embeds ?? [];
    const embedKey = normalize(embeds.map(embed => `${embed.url ?? ''} ${embed.title ?? ''} ${embed.description ?? ''}`).join(' '));
    if (embedKey) return embedKey;

    const files = [...(message.attachments?.values?.() ?? [])].map(file => `${file.name}:${file.size}`);
    return normalize(files.join(' '));
}

function createSpamGuard({ client, store, log = console, now = Date.now }) {
    /** @type {Map<string, { key: string, channelId: string, message: any, at: number }[]>} */
    const seen = new Map();

    async function handle(message) {
        if (message.author?.bot || !message.guild) return;

        const key = keyOf(message);
        if (!key) return; // nothing comparable: an empty message with no embed and no file

        const at = now();
        const entries = (seen.get(message.author.id) ?? []).filter(entry => at - entry.at < SPAM_WINDOW_MS);
        entries.push({ key, channelId: message.channelId, message, at });
        seen.set(message.author.id, entries);

        const hits = entries.filter(entry => entry.key === key);
        const channels = new Set(hits.map(entry => entry.channelId));
        if (channels.size < SPAM_CHANNEL_THRESHOLD) return;

        // The burst is handled once: the same text a fourth time is not a second punishment.
        seen.delete(message.author.id);
        await punish(message, hits, channels);
    }

    async function punish(message, hits, channels) {
        const author = message.author;
        const member = message.member ?? (await message.guild.members.fetch(author.id).catch(() => null));

        const deleted = await Promise.allSettled(hits.map(entry => entry.message.delete()));
        const deletedCount = deleted.filter(result => result.status === 'fulfilled').length;

        const muted = await applyMuteRole(message, member);
        const channelList = [...channels].join(', ');

        // Goes to stdout and therefore to bot.log too: a hit is visible without opening Discord.
        log.log(`[spam] ${author.id}(${author.username}) ${hits.length} message(s) in ${channels.size} channels (${channelList}) · ${deletedCount} deleted · ${muted}`);
        // The alert tags the author, so a moderator can act on the right member without searching.
        notify(client, store, message.guild.id, `🚫 Cross-channel spam by <@${author.id}> (${author.username}) — ${deletedCount} of ${hits.length} message(s) deleted in ${channels.size} channels · ${muted}`, [author.id]).catch(
            () => {},
        );
    }

    // The muted role is the punishment; the outcome string is what the alert tells a moderator, so
    // each way it can fail is named instead of collapsing into "no".
    async function applyMuteRole(message, member) {
        const roleId = process.env.SPAM_MUTE_ROLE_ID;
        if (!roleId) return 'SPAM_MUTE_ROLE_ID not set, nobody muted';
        if (!member) return 'member not in the guild, nobody muted';

        try {
            const role = await message.guild.roles.fetch(roleId).catch(() => null);
            if (!role) return `muted role ${roleId} not found`;

            const me = message.guild.members.me;
            if (me && me.roles.highest.position <= role.position) return `muted role ${roleId} sits above the bot`;

            await member.roles.add(role, 'cross-channel spam');
            return 'muted role added';
        } catch (error) {
            log.error(`[spam] could not add muted role ${roleId}:`, error.message);
            return `muted role failed: ${error.message}`;
        }
    }

    return { handle, seen };
}

module.exports = { createSpamGuard, normalize, keyOf, SPAM_WINDOW_MS, SPAM_CHANNEL_THRESHOLD };
