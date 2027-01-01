'use strict';

const { sanitizeGroupOverrides } = require('../worker-settings');

const MAX_GROUP_OVERRIDES = 200;

module.exports = async function antivvCommand({ cmd, jid, parts, prefix, reply, apply, userSettings, fb, DIV, onOff }) {
    const a = (parts[0] || '').toLowerCase();
    const b = (parts[1] || '').toLowerCase();
    const isGroup = jid.endsWith('@g.us');
    const label = 'ANTIVV';

    if (!parts.length || a === 'status') {
        const master = Boolean(userSettings.antivv);
        const dmOn = master && userSettings.antivvDm !== false;
        const groupsDefault = userSettings.antivvGroups !== false;
        const overrides = sanitizeGroupOverrides(userSettings.antivvGroupOverrides);
        const lines = [
            `⚙️ *${fb(label)}* is ${onOff(master)}`,
            DIV,
            `Private chats (DMs) · ${onOff(dmOn)}`,
            `Groups default · ${onOff(master && groupsDefault)}`
        ];
        if (isGroup) {
            const hasOverride = Object.prototype.hasOwnProperty.call(overrides, jid);
            const eff = hasOverride ? overrides[jid] : groupsDefault;
            lines.push(`This group · ${onOff(master && eff)} (${hasOverride ? 'custom' : 'default'})`);
        }
        lines.push(
            '',
            `Usage: \`${prefix}${cmd} on/off\``,
            `\`${prefix}${cmd} dm on/off\``,
            `\`${prefix}${cmd} group on/off/reset\``,
            `\`${prefix}${cmd} groups on/off\``
        );
        return reply(lines.join('\n'));
    }

    if (parts.length === 1 && (a === 'on' || a === 'off')) {
        const on = a === 'on';
        return apply({ antivv: on },
            `${on ? '✅' : '⛔'} *${fb(label)} ${fb(a.toUpperCase())}*
${DIV}
Done. ${on ? 'Feature enabled.' : 'Feature disabled.'}`);
    }

    if (a === 'dm' && (b === 'on' || b === 'off')) {
        const on = b === 'on';
        const changes = on && !userSettings.antivv ? { antivv: true, antivvDm: true } : { antivvDm: on };
        return apply(changes,
            `${on ? '✅' : '⛔'} *${fb(label)} DM ${fb(b.toUpperCase())}*
${DIV}
Auto View-Once for private chats is now ${on ? 'enabled' : 'disabled'}.`);
    }

    if ((a === 'groups' && (b === 'on' || b === 'off')) || ((a === 'on' || a === 'off') && b === 'all')) {
        const enable = a === 'groups' ? b === 'on' : a === 'on';
        const changes = enable && !userSettings.antivv
            ? { antivv: true, antivvGroups: true, antivvGroupOverrides: {} }
            : { antivvGroups: enable, antivvGroupOverrides: {} };
        return apply(changes,
            `${enable ? '✅' : '⛔'} *${fb(label)} GROUPS ${fb(enable ? 'ON' : 'OFF')}*
${DIV}
Auto View-Once for all groups is now ${enable ? 'enabled' : 'disabled'} (per-group overrides cleared).`);
    }

    if (a === 'group' && ['on', 'off', 'default', 'reset'].includes(b)) {
        if (!isGroup) {
            return reply(`Run \`${prefix}${cmd} group ${b}\` inside a group, or use \`${prefix}${cmd} groups on/off\` for all groups.`);
        }
        const next = sanitizeGroupOverrides(userSettings.antivvGroupOverrides);
        if (b === 'default' || b === 'reset') {
            delete next[jid];
            return apply({ antivvGroupOverrides: next },
                `♻️ *${fb(label)} GROUP RESET*
${DIV}
This group now follows the groups default (${userSettings.antivvGroups !== false ? 'ON' : 'OFF'}).`);
        }
        const on = b === 'on';
        if (!Object.prototype.hasOwnProperty.call(next, jid)) {
            const keys = Object.keys(next);
            while (keys.length >= MAX_GROUP_OVERRIDES) {
                delete next[keys.shift()];
            }
        }
        next[jid] = on;
        const changes = on && !userSettings.antivv
            ? { antivv: true, antivvGroupOverrides: next }
            : { antivvGroupOverrides: next };
        return apply(changes,
            `${on ? '✅' : '⛔'} *${fb(label)} GROUP ${fb(b.toUpperCase())}*
${DIV}
Auto View-Once for this group is now ${on ? 'enabled' : 'disabled'}.`);
    }

    return reply(
        `⚙️ *${fb(label)}* is ${onOff(userSettings.antivv)}
${DIV}
Usage: \`${prefix}${cmd} on/off\`, \`${prefix}${cmd} dm on/off\`, \`${prefix}${cmd} group on/off/reset\`, \`${prefix}${cmd} groups on/off\`, or \`${prefix}${cmd} status\``
    );
};
