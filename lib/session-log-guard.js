'use strict';

// libsignal passes the entire session record to the global console during
// normal key rotation. Suppress only these events in the dedicated worker.
module.exports = function guardSessionLogs(output) {
    const labels = new Set(['Closing session:', 'Opening session:', 'Removing old closed session:', 'Session already closed', 'Migrating session to:']);
    const isSignalSession = (arg) => arg && typeof arg === 'object' && ('_chains' in arg || 'currentRatchet' in arg || 'rootKey' in arg);
    for (const level of ['info', 'warn', 'log', 'error']) {
        if (typeof output[level] !== 'function') continue;
        const original = output[level].bind(output);
        output[level] = (...args) => {
            if (labels.has(args[0])) return;
            if (args.some(isSignalSession)) {
                original(...args.map(arg => isSignalSession(arg) ? '[SignalSession redacted]' : arg));
                return;
            }
            original(...args);
        };
    }
};
