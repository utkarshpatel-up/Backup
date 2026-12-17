'use strict';

// Exercise the same JSON bridge and frozen engine shipped inside the .app.
// Two destinations force a real copy even on a runner with just one volume.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PythonBridge } = require('../electron/python-bridge');

async function testCopy(exe) {
  const bridge = new PythonBridge({});
  bridge.resolveCommands = () => [{ cmd: exe, args: [] }];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-backup-test-'));
  const timer = setTimeout(() => {
    console.error('Packaged copy timed out');
    bridge.stop();
    process.exitCode = 1;
  }, 120000);
  try {
    const card = path.join(root, 'card');
    fs.mkdirSync(card);
    const source = path.join(card, 'ફાઇલ 01.mov');
    const bytes = Buffer.alloc(14 * 1024 * 1024 + 123, 0x51);
    bytes.write('middle', 7 * 1024 * 1024);
    fs.writeFileSync(source, bytes);
    const journal = path.join(root, 'journal');
    for (const verify of ['balanced', 'hash', 'size']) {
      const targets = ['A', 'B'].map(role => ({
        role, source_root: card, dest_root: path.join(root, verify, role),
        session_name: 'Test session', allow_no_master: true, cams: { 1: [source] },
      }));
      const plan = await bridge.call('build_plan', { targets });
      plan.verify = verify;
      const result = await bridge.call('execute_plan', { plan, journal_dir: journal });
      assert.equal(result.completed, true, JSON.stringify(result.errors));
      assert.equal(result.copied, 2);
      assert.equal(result.manifests.length, 2);
      assert.deepEqual(await bridge.call('pending_backups', { journal_dir: journal }), []);
      for (const target of result.plan.targets) {
        const [item] = target.items;
        assert.equal(item.verification, verify);
        assert.ok(fs.readFileSync(item.final_dst || item.dst).equals(bytes));
      }
      assert.ok(fs.readFileSync(source).equals(bytes));
      console.log('Packaged copy passed', verify);
    }
  } finally {
    clearTimeout(timer);
    bridge.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

testCopy(path.resolve(process.argv[2])).catch(err => { console.error(err); process.exitCode = 1; });
