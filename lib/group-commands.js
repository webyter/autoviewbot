'use strict';
const { phoneNumber, participantSucceeded, groupRoster } = require('./command-access');
const { GROUP_COMMANDS, commandContent } = require('./command-parser');
const standaloneAnnouncements = new Map();

const ADMIN_REQUIRED_COMMANDS = new Set([
    'kick', 'remove', 'promote', 'demote', 'add', 'mute', 'unmute',
    'invite', 'revoke', 'requests', 'approve', 'reject', 'ephemeral',
    'joinmode', 'addmode', 'desc'
]);

async function lidAliases(sock, ...ids) {
    const out = ids.filter(Boolean);
    const map = sock?.signalRepository?.lidMapping;
    if (!map) return out;
    for (const raw of [...out]) {
        try {
            if (String(raw).endsWith('@lid') && typeof map.getPNForLID === 'function') {
                const pn = await map.getPNForLID(raw);
                if (pn) out.push(pn);
            } else if (String(raw).endsWith('@s.whatsapp.net') && typeof map.getLIDForPN === 'function') {
                const lid = await map.getLIDForPN(raw);
                if (lid) out.push(lid);
            }
        } catch {}
    }
    return out;
}

// Single group dispatcher; use fresh roster data for authorization.
module.exports = async function groupCommand({ fail = () => {}, lastAnnouncement = standaloneAnnouncements, sock, send = (...args) => sock.sendMessage(...args), jid, m, cmd, parts, prefix, enabled, normalize, reply }) {
    if (!GROUP_COMMANDS.has(cmd)) return false;
    const owner = m.key.fromMe === true;
    if (!jid.endsWith('@g.us') || !enabled) {
        if (owner) await reply(!enabled ? 'Group admin tools are disabled.' : 'This command works in groups only.');
        return owner;
    }
    let authorized = owner;
    try {
        const meta = await sock.groupMetadata(jid);
        const { rows: roster, member, admin } = groupRoster(meta, normalize);
        const senderIds = await lidAliases(sock, m.key.participant, m.participant, m.key.participantAlt);
        const sender = member(...senderIds);
        authorized = owner || admin(sender);
        if (!authorized) return false;
        const bot = member(sock.user?.id, sock.user?.lid, sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.lid);
        if (ADMIN_REQUIRED_COMMANDS.has(cmd) && !admin(bot)) {
            await reply('The linked account must be a group administrator.');
            return true;
        }
        const { context: ctx } = commandContent(m.message);
        const num = phoneNumber(parts.join(' '));
        const sub = (parts[0] || '').toLowerCase();
        const text = parts.join(' ').trim();
        if (['kick','remove','promote','demote','add'].includes(cmd)) {
            const mentions = ctx.mentionedJid || [];
            if (cmd !== 'add' && mentions.length > 1) { await reply('Choose one member at a time.'); return true; }
            // An explicit target wins over the author of a quoted message.
            // Never fall back to the quoted member if the argument was invalid.
            const phoneJid = num && num + '@s.whatsapp.net';
            const selected = cmd === 'add' ? phoneJid : (mentions[0] || phoneJid || (!parts.length && ctx.participant));
            const targetIds = selected
                ? await lidAliases(sock, selected, !parts.length && !mentions[0] ? ctx.participantAlt : null, !parts.length && !mentions[0] ? ctx.participantPn : null)
                : [];
            const targetRow = member(...targetIds);
            if (cmd === 'add' && targetRow) { await reply('That person is already a member.'); return true; }
            const target = cmd === 'add' ? phoneJid : targetRow?.id;
            if (!target) {
                await reply('Usage: ' + prefix + cmd + (cmd === 'add' ? ' <full phone number>' : ' @member (or reply to a member).'));
                return true;
            }
            if (targetRow === bot) { await reply('Use the account settings to manage the linked account.'); return true; }
            const result = await sock.groupParticipantsUpdate(jid, [target], ['kick','remove'].includes(cmd) ? 'remove' : cmd);
            await reply(participantSucceeded(result) ? 'Member operation confirmed.' : 'WhatsApp did not confirm the member operation.');
        } else if (cmd === 'mute' || cmd === 'unmute') {
            await sock.groupSettingUpdate(jid, cmd === 'mute' ? 'announcement' : 'not_announcement');
            await reply(cmd === 'mute' ? 'Group muted.' : 'Group unmuted.');
        } else if (cmd === 'invite') {
            const code = await sock.groupInviteCode(jid);
            await reply(typeof code === 'string' && code ? 'https://chat.whatsapp.com/' + code : 'No invite link returned.');
        } else if (cmd === 'requests') {
            const pending = await sock.groupRequestParticipantsList(jid);
            if (!Array.isArray(pending)) throw new Error('Invalid join request response');
            await reply(pending.length ? 'Pending requests: ' + pending.length + '\n' + pending.slice(0,20).map(r => r.jid || '').join('\n') : 'No pending join requests.');
        } else if (cmd === 'approve' || cmd === 'reject') {
            if (!num) { await reply('Usage: ' + prefix + cmd + ' <full phone number>'); return true; }
            let targetJid = num + '@s.whatsapp.net';
            if (typeof sock.groupRequestParticipantsList === 'function') {
                const pending = await sock.groupRequestParticipantsList(jid).catch(() => null);
                if (Array.isArray(pending) && pending.length) {
                    const want = new Set((await lidAliases(sock, targetJid)).map(normalize));
                    for (const reqItem of pending) {
                        const aliases = (await lidAliases(sock, reqItem.jid)).map(normalize);
                        if (aliases.some(a => want.has(a) || phoneNumber(a) === num)) {
                            targetJid = reqItem.jid;
                            break;
                        }
                    }
                }
            }
            const result = await sock.groupRequestParticipantsUpdate(jid, [targetJid], cmd);
            await reply(participantSucceeded(result) ? 'Join request operation confirmed.' : 'Join request operation not confirmed.');
        } else if (cmd === 'ephemeral') {
            const durations = { off: 0, '1': 86400, '24h': 86400, '7d': 604800, '90d': 7776000 };
            if (parts.length !== 1 || !Object.hasOwn(durations, sub)) { await reply('Usage: ' + prefix + cmd + ' off | 24h | 7d | 90d'); return true; }
            await sock.groupToggleEphemeral(jid, durations[sub]); await reply('Disappearing-message setting updated.');
        } else if (cmd === 'joinmode' || cmd === 'addmode') {
            if (parts.length !== 1 || !['on','off'].includes(sub)) { await reply('Usage: ' + prefix + cmd + ' on | off'); return true; }
            if (cmd === 'joinmode') await sock.groupJoinApprovalMode(jid, sub);
            else await sock.groupMemberAddMode(jid, sub === 'on' ? 'admin_add' : 'all_member_add');
            await reply('Group setting updated.');
        } else if (cmd === 'desc') {
            if (!text || text.length > 512) { await reply('Usage: ' + prefix + cmd + ' <description, up to 512 characters>'); return true; }
            await sock.groupUpdateDescription(jid, text); await reply('Description updated.');
        } else if (cmd === 'revoke') {
            const code = await sock.groupRevokeInvite(jid);
            await reply(code ? 'Invite link revoked.' : 'WhatsApp did not confirm the new invite link.');
        } else if (cmd === 'leave') {
            if (!owner) return true;
            if (sub !== 'confirm' || parts.length !== 1) { await reply('Use ' + prefix + 'leave confirm to leave this group.'); return true; }
            await sock.groupLeave(jid);
        } else if (cmd === 'rules') {
            await reply((meta.subject || 'Group') + '\nMembers: ' + roster.length + '\n' + (meta.desc || 'No description.'));
        } else if (cmd === 'tagall' || cmd === 'hidetag') {
            // Keep announcements visible and limit repeated group broadcasts.
            if (!text || text.length > 1000) { await reply('Usage: ' + prefix + cmd + ' <announcement>'); return true; }
            const now = Date.now();
            if (now - (lastAnnouncement.get(jid) || 0) < 60000) { await reply('Please wait before another announcement.'); return true; }
            const mentions = [...new Set(roster.filter(row => row !== bot).map(row => row.id))];
            if (!mentions.length) { await reply('There are no other members to notify.'); return true; }
            await send(jid, { text: 'Group announcement: ' + text, mentions }, { quoted: m });
            lastAnnouncement.delete(jid);
            lastAnnouncement.set(jid, now);
            if (lastAnnouncement.size > 1024) lastAnnouncement.delete(lastAnnouncement.keys().next().value);
        }
    } catch (err) {
        fail();
        console.error('[GroupCommand]', cmd, err.message);
        if (authorized) await reply('Group operation failed or could not be confirmed.');
    }
    return true;
};
