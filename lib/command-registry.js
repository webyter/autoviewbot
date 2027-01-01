'use strict';

const { GROUP_COMMANDS, parseCommand } = require('./command-parser');
const { DIV, fb, finishCard } = require('./command-style');
const sectionIcons = {
    General: '⚙️', Access: '👑', ChatAI: '💬', Automation: '👁️',
    Media: '📥', Fun: '🎉', 'Group moderation': '🔱'
};
const guide = require('./command-help');
const { validInput } = require('./command-input');
const index = new Map();
const entries = [];

// Module names are supplied only by the declarations below, never by chat input.
function register(section, names, access, usage = '', options = {}) {
    const [name, ...aliases] = names.split(' ');
    const group = section === 'Group moderation';
    const run = group ? require('./group-commands') : require('./commands/' + (options.handler || name));
    if (typeof run !== 'function' || !['owner', 'admin', 'public', 'group'].includes(access)) {
        throw new Error('Invalid command registration ' + name);
    }
    const entry = Object.freeze({ name, aliases: Object.freeze(aliases), section, access, usage, group, run,
        independent: options.independent === true, privateReply: options.privateReply === true });
    for (const key of [name, ...aliases]) {
        if (index.has(key)) throw new Error('Duplicate command ' + key);
        index.set(key, entry);
    }
    entries.push(entry);
}

const quick = { independent: true };
const sensitive = { privateReply: true };
register('General', 'menu', 'public', '— command list', quick);
register('General', 'help', 'public', '[command] — explanations', { ...quick, handler: 'menu' });
register('General', 'ping', 'public', '— check latency', quick);
register('General', 'alive', 'admin', '— worker status', quick);
register('General', 'settings setting', 'admin', '— private summary', { ...quick, ...sensitive });
register('General', 'clear reset new', 'public', '— clear AI history');
register('Access', 'mode', 'owner', 'self/private/public');
register('Access', 'prefix commandprefix', 'owner', '<prefix>');
register('Access', 'admin', 'owner', 'add/del/list <number>', sensitive);
register('ChatAI', 'chatai autoreply', 'admin', 'on/off', { handler: 'toggle' });
register('ChatAI', 'groupai groupchatai', 'admin', 'on/off', { handler: 'ai-options' });
register('ChatAI', 'voicenotes vn', 'admin', 'on/off', { handler: 'ai-options' });
register('ChatAI', 'voicereplies', 'admin', 'on/off', { handler: 'ai-options' });
register('ChatAI', 'imageai', 'admin', 'on/off', { handler: 'ai-options' });
register('ChatAI', 'persona', 'admin', '<text> or clear', sensitive);
for (const name of ['allow', 'block']) {
    register('ChatAI', name, 'admin', 'add/del/list <number>', { ...sensitive, handler: 'lists' });
}
register('Automation', 'presence', 'admin', 'auto/online/typing/recording/off');
register('Automation', 'ghost', 'admin', 'on/off');
for (const names of ['autostatus','antidelete','antideletestatus','antiedit','antitagstatus antitag',
    'anticall','groupadmin','antilink']) {
    register('Automation', names, 'admin', 'on/off', { handler: 'toggle' });
}
register('Automation', 'antivv avv', 'admin', 'on/off/dm/group/groups/status');
register('Automation', 'viewstatus viewstatuses readstatus', 'admin', '— view cached statuses');
register('Automation', 'statusreact', 'admin', 'on/off');
register('Automation', 'emojis reactemojis', 'admin', '<emojis>');
register('Media', 'save', 'owner', '— save a status');
register('Media', 'media', 'owner', '— save quoted media privately');
register('Media', 'vv', 'owner', '— reply to media (visible in groups)');
register('Media', 'vv2 pvv rvo', 'owner', '— reply to media (always private)', { handler: 'vv', privateReply: true });
for (const [name, usage] of Object.entries({
    flip: '— flip a coin', roll: '[2d20]', pick: 'a, b, c', '8ball': '<question>',
    love: '@user', joke: '', quote: '', poll: 'question | a | b'
})) register('Fun', name, 'public', usage, { independent: name === 'flip' || name === 'roll' });

const groupUsage = {
    approve: '<number>', reject: '<number>', kick: '@member', remove: '@member', promote: '@member', demote: '@member', add: '<number>',
    tagall: '<announcement>', hidetag: '<announcement>', ephemeral: '24h/7d/90d/off',
    joinmode: 'on/off', addmode: 'on/off', desc: '<text>', leave: 'confirm'
};
for (const name of GROUP_COMMANDS) {
    register('Group moderation', name, name === 'leave' ? 'owner' : 'group', groupUsage[name]);
}

function allowed(entry, { isOwner, listedAdmin, mode }) {
    if (isOwner) return true;
    if (entry.access === 'owner' || !['private','public'].includes(mode)) return false;
    // The group handler also checks the live roster before any moderation action.
    return listedAdmin || (mode === 'public' && ['public','group'].includes(entry.access));
}
const featureByCommand = {
    chatai:'autoreply', groupai:'groupChatAI', voicenotes:'voiceNotes', voicereplies:'voiceReplies',
    imageai:'imageAI', autostatus:'autostatus', viewstatus:'autostatus', antidelete:'antideleteMsg',
    antideletestatus:'antideleteStatus', antiedit:'antiedit', antitagstatus:'antiTagStatus', antivv:'antivv', vv:'antivv', vv2:'antivv',
    anticall:'anticall', groupadmin:'groupAdmin', antilink:'antilink', statusreact:'statusReact', emojis:'statusReact'
};
function restricted(entry, actor) {
    const feature = entry.group ? 'groupAdmin' : featureByCommand[entry.name];
    return !!feature && !!actor.blockedFeatures?.includes(feature);
}
function visibleTo(actor) {
    return entries.filter(entry => allowed(entry, actor) && !restricted(entry, actor) &&
        (!entry.group || actor.isOwner || actor.listedAdmin));
}

function renderMenu(actor, prefix, explain = false, topic = '') {
    const visible = visibleTo(actor);
    const code = name => '`' + prefix + name + '`';
    if (explain && topic) {
        const name = topic.trim();
        const parsed = parseCommand(name, prefix);
        const entry = index.get(parsed?.cmd || name.toLowerCase().split(/\s+/)[0]);
        if (!visible.includes(entry)) return finishCard(['*📖 ' + fb('HELP') + '*', DIV,
            'No matching command in your menu.', 'Try ' + code('menu') + ' or ' + code('help roll') + '.'].join('\n'));
        const [description, args] = guide[entry.name];
        const example = entry.name + (args ? ' ' + args : '');
        const lines = ['*' + sectionIcons[entry.section] + ' ' + fb(entry.name.toUpperCase()) + '*', DIV,
            description, '', '*Example*', code(example)];
        if (entry.usage && !entry.usage.startsWith('—')) lines.push('Usage · ' + code(entry.name) + ' ' + entry.usage);
        if (entry.aliases.length) lines.push('Aliases · ' + entry.aliases.map(code).join(' · '));
        if (entry.access === 'owner') lines.push('_Owner only._');
        if (entry.access === 'admin') lines.push('_Owner or listed bot admin._');
        if (entry.group) lines.push('_Requires group tools and WhatsApp admin rights._');
        if (entry.privateReply) lines.push('_The bot replies privately._');
        return finishCard(lines.join('\n'));
    }

    const lines = ['*' + (explain ? '📖 ' + fb('HELP') : '✦ ' + fb('COMMANDS')) + '*', DIV,
        'Prefix ' + code('') + '  ·  ' + visible.length + ' commands',
        explain ? 'Try ' + code('help roll') + ' for an example.' : 'For details, send ' + code('help') + '.'];
    for (const [section, icon] of Object.entries(sectionIcons)) {
        const items = visible.filter(entry => entry.section === section);
        if (!items.length) continue;
        lines.push('', icon + ' *' + fb(section) + '*');
        if (items[0].group) lines.push('_Requires group tools and WhatsApp admin rights._');
        for (const entry of items) {
            if (explain) {
                lines.push('› ' + code(entry.name) + ' — ' + guide[entry.name][0]);
            } else {
                const names = [entry.name, ...entry.aliases].map(code).join(' · ');
                lines.push(('› ' + names + ' ' + entry.usage).trimEnd());
            }
        }
    }
    return finishCard(lines.join('\n'));
}
function resolveCommand(parsed, context = {}, prefix = '.') {
    const entry = index.get(parsed?.cmd);
    return validInput(entry, parsed, context, prefix, name => index.has(name)) ? entry : null;
}
module.exports = { resolveCommand, sectionIcon: section => sectionIcons[section], lookup: name => index.get(name), entries: Object.freeze(entries), allowed, restricted, renderMenu };
