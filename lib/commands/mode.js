'use strict';
const { MODES } = require('../command-access');
module.exports = async function modeCommand({ parts, prefix, reply, apply, userSettings }) {
    const choice = parts[0]?.toLowerCase();
    if (parts.length !== 1 || !Object.hasOwn(MODES, choice)) {
        const choices = Object.entries(MODES).map(([name, description]) => prefix + 'mode ' + name + ' — ' + description);
        return reply(['*Command access*', ...choices, 'Current mode — ' + userSettings.mode].join('\n'));
    }
    await apply({ mode: choice }, '*Command access — ' + choice + '*\n' + MODES[choice]);
};
