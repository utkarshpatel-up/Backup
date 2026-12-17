'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PythonBridge } = require('../electron/python-bridge');

test('a terminated engine reports its final diagnostic and signal, then accepts a fresh request',
  { skip: process.platform === 'win32' }, async () => {
    const events = [];
    const bridge = new PythonBridge({ onStatus: msg => events.push(msg) });
    let first = true;
    bridge.resolveCommands = () => {
      const action = first
        ? "process.stderr.write('copy failed', () => process.kill(process.pid, 'SIGTERM'));"
        : "console.log(JSON.stringify({ id: JSON.parse(data).id, ok: true, result: 'ok' }));";
      first = false;
      return [{ cmd: process.execPath, args: ['-e', `
        console.log(JSON.stringify({event: 'ready', data: {}}));
        process.stdin.once('data', data => { ${action} });
      `] }];
    };
    try {
      await assert.rejects(bridge.call('execute_plan'), /SIGTERM.*copy failed/);
      assert.equal(events.at(-1).signal, 'SIGTERM');
      assert.equal(bridge.pending.size, 0);
      assert.equal(await bridge.call('ping'), 'ok');
    } finally { bridge.stop(); }
  });
