'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { acquireInstanceLock } = require('../lib/instance-lock');
const { stopWorker, hasExited, restartPlan } = require('../lib/worker-lifecycle');
(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-lifecycle-'));
    let child, release;
    try {
        assert.deepEqual([0,1,2,3,4].map(n => restartPlan(n, 100).delay), [3000,6000,12000,24000,48000]);
        assert.equal(restartPlan(5, 59999), null);
        assert.deepEqual(restartPlan(5, 60000), { failures: 1, delay: 3000 });
        const file = path.join(dir, 'autoviewer.lock');
        release = acquireInstanceLock(file);
        assert.throws(() => acquireInstanceLock(file), /Manager lock exists/);
        assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
        release();
        release = acquireInstanceLock(file);
        release();
        if (process.platform === 'linux' && require('node:child_process').spawnSync('flock', ['--version']).status === 0) {
            child = spawn(process.execPath, ['-e', `
                require(${JSON.stringify(require.resolve('../lib/instance-lock'))}).acquireInstanceLock(process.argv[1]);
                console.log('locked'); setInterval(() => {}, 1000);
            `, file], { stdio: ['ignore','pipe','inherit'] });
            await once(child.stdout, 'data');
            assert.throws(() => acquireInstanceLock(file), /Manager lock exists/);
            const exited = once(child, 'exit');
            child.kill('SIGKILL');
            await exited;
            release = acquireInstanceLock(file);
            release();
            fs.writeFileSync(file, 'unknown');
            assert.throws(() => acquireInstanceLock(file), /Manager lock exists/);
        }
        child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),80));console.log('ready');setInterval(()=>{},1000);"], { stdio: ['ignore','pipe','inherit'] });
        await once(child.stdout, 'data');
        const a = stopWorker(child, 1000, 1000), b = stopWorker(child, 1000, 1000);
        assert.equal(a, b, 'concurrent stops must share a promise');
        await a;
        assert.equal(hasExited(child), true);
        assert.equal(child.exitCode, 0);
        console.log('Lifecycle checks passed');
    } finally {
        if (child && !hasExited(child)) child.kill('SIGKILL');
        release?.(); fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
