'use strict';

const { phoneNumber, MODES } = require('./command-access');
const { validPrefix, parseEmojis, parseCommand } = require('./command-parser');

function dice(parts) {
    if (!parts.length) return {count:1, sides:6};
    const match = parts.length === 1 && /^(\d{1,3})d(\d{1,4})$/i.exec(parts[0]);
    if (!match) return null;
    const count = Number(match[1]), sides = Number(match[2]);
    return count >= 1 && count <= 100 && sides >= 2 && sides <= 1000 ? {count, sides} : null;
}

function poll(bodyClean) {
    const [name, ...values] = bodyClean.replace(/^\S+\s*/, '').split('|').map(s => s.trim());
    if (!name || name.length > 200 || values.length < 2 || values.length > 12 ||
        values.some(v => !v || v.length > 100) || new Set(values.map(v => v.toLowerCase())).size !== values.length) return null;
    return {name, values, selectableCount:1};
}

// Check syntax before the worker queues any action. Bare settings commands
// are valid queries. Authorization and live WhatsApp checks stay in dispatch.
function validInput(entry, parsed, context, prefix, lookup) {
    if (!entry) return false;
    const {parts, bodyClean} = parsed;
    const first = parts[0]?.toLowerCase();
    const second = parts[1]?.toLowerCase();
    const text = parts.join(' ');
    const toggle = parts.length === 1 && (first === 'on' || first === 'off');
    const mentions = context.mentionedJid || [];
    switch (entry.name) {
        case 'help': {
            if (!parts.length) return true;
            const topic = parseCommand(text, prefix);
            return topic ? !topic.parts.length && !!lookup(topic.cmd) : parts.length === 1 && !!lookup(first);
        }
        case 'prefix': return !parts.length || validPrefix(text);
        case 'mode': return !parts.length || (parts.length === 1 && Object.hasOwn(MODES, first));
        case 'presence': return !parts.length || (parts.length === 1 && ['auto','online','typing','recording','off'].includes(first));
        case 'persona': return text.length <= 1000;
        case 'admin': case 'allow': case 'block':
            if (!parts.length || (first === 'list' && parts.length === 1)) return true;
            return ['add','del','remove'].includes(first) && !!phoneNumber(parts.slice(1).join(' '));
        case 'statusreact':
            if (['emoji','emojis'].includes(first)) return parts.length === 1 || !!parseEmojis(parts.slice(1).join(' '));
            return !parts.length || toggle;
        case 'emojis': return !parts.length || !!parseEmojis(text);
        case 'antivv':
            return !parts.length ||
                (parts.length === 1 && (first === 'on' || first === 'off' || first === 'status')) ||
                (parts.length === 2 && first === 'dm' && ['on', 'off'].includes(second)) ||
                (parts.length === 2 && first === 'groups' && ['on', 'off'].includes(second)) ||
                (parts.length === 2 && first === 'group' && ['on', 'off', 'default', 'reset'].includes(second)) ||
                (parts.length === 2 && ['on', 'off'].includes(first) && second === 'all');
        case 'vv': case 'vv2': case 'media': return !parts.length && !!(context.quotedMessage || context.stanzaId);
        case 'roll': return !!dice(parts);
        case 'poll': return !!poll(bodyClean);
        case 'pick': return text.split(',').filter(s => s.trim()).length >= 2;
        case '8ball': return !!text;
        case 'love': return mentions.length === 1 || mentions.length === 2;
        case 'approve': case 'reject': case 'add': return !!phoneNumber(text);
        case 'kick': case 'remove': case 'promote': case 'demote':
            return mentions.length === 1 || (!mentions.length && (!!phoneNumber(text) || (!parts.length && !!context.participant)));
        case 'tagall': case 'hidetag': return !!text && text.length <= 1000;
        case 'desc': return !!text && text.length <= 512;
        case 'ephemeral': return parts.length === 1 && ['off','1','24h','7d','90d'].includes(first);
        case 'joinmode': case 'addmode': return toggle;
        case 'leave': return parts.length === 1 && first === 'confirm';
        default: return !parts.length || (entry.usage === 'on/off' && toggle);
    }
}
module.exports = { validInput, dice, poll };
