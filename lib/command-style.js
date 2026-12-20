'use strict';

const DIV = '─────────────────────';

// Unicode letterforms — WhatsApp has no font choice, so titles use
// Mathematical Sans-Serif Bold glyphs (render as a distinct font on Android).
const fb = (s) => String(s).replace(/[A-Za-z0-9]/g, (c) => {
    const o = c.codePointAt(0);
    if (c >= 'A' && c <= 'Z') return String.fromCodePoint(0x1D5D4 + o - 65);
    if (c >= 'a' && c <= 'z') return String.fromCodePoint(0x1D5EE + o - 97);
    if (c >= '0' && c <= '9') return String.fromCodePoint(0x1D7EC + o - 48);
    return c;
});

// Keep the frame open on the right so WhatsApp can wrap long lines.
function finishCard(text) {
    const lines = text.split('\n');
    if (lines[1] !== DIV || lines[0].startsWith('╭─')) return text;
    const body = lines.slice(2).map(line => {
        if (line === DIV) return '├────────────';
        return line ? '│  ' + line : '│';
    });
    return ['╭─ ' + lines[0], '│', ...body, '╰───────────── ✦'].join('\n');
}

// Only the command dispatcher calls this. Leave native polls, forwards,
// quoted messages, mention targets and binary attachments intact.
function commandContentStyle(content, title, icon = '✦') {
    const field = typeof content.text === 'string' ? 'text' : 'caption';
    const text = content[field];
    if (!text || typeof text !== 'string' || text.startsWith('╭─ ')) return content;
    let card = finishCard(text);
    if (card === text) {
        const [heading, ...lines] = text.split('\n');
        const hasHeading = lines.length && /^\*.+\*$/.test(heading);
        const label = hasHeading ? heading : '*' + icon + ' ' + fb(title.toUpperCase()) + '*';
        card = finishCard([label, DIV, ...(hasHeading ? lines : [text])].join('\n'));
    }
    return { ...content, [field]:card };
}

function uptime(seconds = process.uptime()) {
    const units = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60];
    return units.map(n => String(n).padStart(2, '0')).join(':');
}

module.exports = { DIV, fb, finishCard, uptime, commandContentStyle };
