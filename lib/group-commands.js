'use strict';
const { phoneNumber, participantSucceeded } = require('./command-access');
const { GROUP_COMMANDS } = require('./command-parser');
const lastAnnouncement = new Map();

// Single group dispatcher; use fresh roster data for authorization.
module.exports = async function groupCommand({ sock, jid, m, cmd, parts, prefix, enabled, normalize, reply }) {
    if (!GROUP_COMMANDS.has(cmd)) return false;
    const owner = m.key.fromMe === true;
    if (!jid.endsWith('@g.us') || !enabled) {
        if (owner) await reply(!enabled ? 'Group admin tools are disabled.' : 'This command works in groups only.');
        return true;
    }
    try {
        const meta = await sock.groupMetadata(jid);
        const roster = Array.isArray(meta?.participants) ? meta.participants : [];
        const norm = id => typeof id === 'string' && id ? normalize(id) : '';
        const ids = row => [row.id, row.lid, row.phoneNumber].map(norm).filter(Boolean);
        const member = id => roster.find(row => ids(row).includes(norm(id)));
        const admin = row => row && (row.admin === 'admin' || row.admin === 'superadmin' || row.isSuperAdmin === true);
        const sender = member(m.key.participant);
        if (!owner && !admin(sender)) return true;
        const bot = roster.find(row => [sock.user?.id, sock.user?.lid, sock.authState?.creds?.me?.id].map(norm).filter(Boolean).some(id => ids(row).includes(id)));
        if (!admin(bot)) { await reply('The linked account must be a group administrator.'); return true; }
        const ctx = m.message?.extendedTextMessage?.contextInfo || {};
        const num = phoneNumber(parts[0] || '');
        const rawTarget = ctx.mentionedJid?.[0] || ctx.participant || (num ? num + '@s.whatsapp.net' : '');
        const target = member(rawTarget)?.id || (cmd === 'add' && num ? num + '@s.whatsapp.net' : '');
        const sub = (parts[0] || '').toLowerCase();
        const text = parts.join(' ').trim();
        if (['kick','remove','promote','demote','add'].includes(cmd)) {
            if (!target) { await reply('Usage: ' + prefix + cmd + ' @member (or reply to a member; add requires a full number).'); return true; }
            if (bot && ids(bot).includes(norm(target))) { await reply('Use the account settings to manage the linked account.'); return true; }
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
            const result = await sock.groupRequestParticipantsUpdate(jid, [num + '@s.whatsapp.net'], cmd);
            await reply(participantSucceeded(result) ? 'Join request operation confirmed.' : 'Join request operation not confirmed.');
        } else if (cmd === 'ephemeral') {
            const durations = { off: 0, '1': 86400, '24h': 86400, '7d': 604800, '90d': 7776000 };
            if (!Object.hasOwn(durations, sub)) { await reply('Usage: ' + prefix + cmd + ' off | 24h | 7d | 90d'); return true; }
            await sock.groupToggleEphemeral(jid, durations[sub]); await reply('Disappearing-message setting updated.');
        } else if (cmd === 'joinmode' || cmd === 'addmode') {
            if (!['on','off'].includes(sub)) { await reply('Usage: ' + prefix + cmd + ' on | off'); return true; }
            if (cmd === 'joinmode') await sock.groupJoinApprovalMode(jid, sub);
            else await sock.groupMemberAddMode(jid, sub === 'on' ? 'admin_add' : 'all_member_add');
            await reply('Group setting updated.');
        } else if (cmd === 'desc') {
            if (!text || text.length > 512) { await reply('Usage: ' + prefix + cmd + ' <description, up to 512 characters>'); return true; }
            await sock.groupUpdateDescription(jid, text); await reply('Description updated.');
        } else if (cmd === 'revoke') {
            await sock.groupRevokeInvite(jid); await reply('Invite link revoked.');
        } else if (cmd === 'leave') {
            if (!owner) return true;
            if (sub !== 'confirm') { await reply('Use ' + prefix + 'leave confirm to leave this group.'); return true; }
            await sock.groupLeave(jid);
        } else if (cmd === 'rules') {
            await reply((meta.subject || 'Group') + '\nMembers: ' + roster.length + '\n' + (meta.desc || 'No description.'));
        } else if (cmd === 'tagall' || cmd === 'hidetag') {
            // Keep announcements visible and limit repeated group broadcasts.
            if (!text || text.length > 1000) { await reply('Usage: ' + prefix + cmd + ' <announcement>'); return true; }
            const now = Date.now();
            if (now - (lastAnnouncement.get(jid) || 0) < 60000) { await reply('Please wait before another announcement.'); return true; }
            lastAnnouncement.delete(jid);
            lastAnnouncement.set(jid, now);
            if (lastAnnouncement.size > 1024) lastAnnouncement.delete(lastAnnouncement.keys().next().value);
            await reply('Group announcement: ' + text);
        }
    } catch (err) {
        console.error('[GroupCommand]', cmd, err.message);
        if (owner) await reply('Group operation failed or could not be confirmed.');
    }
    return true;
};
