'use strict';

// libsignal passes the entire session record to the global console during
// normal key rotation. Suppress only these events in the dedicated worker.
module.exports = function guardSessionLogs(output) {
    const labels = new Set(['Closing session:', 'Opening session:', 'Removing old closed session:', 'Session already closed']);
    for (const level of ['info', 'warn']) {
        const original = output[level].bind(output);
        output[level] = (...args) => {
            if (!labels.has(args[0])) original(...args);
        };
    }
};
