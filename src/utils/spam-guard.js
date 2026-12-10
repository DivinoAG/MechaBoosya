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
const SPAM_TIMEOUT_MS = 10 * 60_000;
// "lol" in three channels is a member being quick, not spam.
const MIN_CONTENT_CHARS = 10;

function normalize(content) {
    return String(content ?? '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

function createSpamGuard({ client, store, log = console, now = Date.now }) {
    /** @type {Map<string, { key: string, channelId: string, message: any, at: number }[]>} */
    const seen = new Map();

    async function handle(message) {
        if (message.author?.bot || !message.guild) return;

        const key = normalize(message.content);
        if (key.length < MIN_CONTENT_CHARS) return;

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

        const timedOut = await applyTimeout(member);
        const muted = await applyMuteRole(message, member);

        const outcome = [
            `${deletedCount} of ${hits.length} message(s) deleted in ${channels.size} channels`,
            timedOut ? `timeout ${Math.round(SPAM_TIMEOUT_MS / 60_000)}m` : 'timeout refused',
            muted ? 'muted role added' : 'no muted role',
        ];
        // Fire and forget: the punishment is already done, and a slow log channel must not delay it.
        notify(client, store, message.guild.id, `🚫 Cross-channel spam by <@${author.id}> (${author.username}) — ${outcome.join(' · ')}`).catch(
            () => {},
        );
    }

    async function applyTimeout(member) {
        if (!member) return false;
        return member.timeout(SPAM_TIMEOUT_MS, 'cross-channel spam').then(
            () => true,
            error => {
                log.error(`[spam] timeout failed for ${member.id}:`, error.message);
                return false;
            },
        );
    }

    async function applyMuteRole(message, member) {
        const roleId = process.env.SPAM_MUTE_ROLE_ID;
        if (!roleId || !member) return false;

        try {
            const role = await message.guild.roles.fetch(roleId);
            if (!role) {
                log.warn(`[spam] muted role ${roleId} not found`);
                return false;
            }
            const me = message.guild.members.me;
            if (me && me.roles.highest.position <= role.position) {
                log.warn(`[spam] muted role ${roleId} sits above the bot; cannot grant it`);
                return false;
            }
            await member.roles.add(role, 'cross-channel spam');
            return true;
        } catch (error) {
            log.error(`[spam] could not add muted role ${roleId}:`, error.message);
            return false;
        }
    }

    return { handle, seen };
}

module.exports = { createSpamGuard, normalize, SPAM_WINDOW_MS, SPAM_CHANNEL_THRESHOLD, SPAM_TIMEOUT_MS, MIN_CONTENT_CHARS };
