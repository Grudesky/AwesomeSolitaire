const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../www/game.js'), 'utf8');
const start = source.indexOf('function exportBackup()');
const end = source.indexOf('function importBackup()', start);
assert.ok(start >= 0 && end > start);
const exportSource = source.slice(start, end);

function harness(mac) {
  const notes = [];
  const context = {
    window: { awesomeNativeMac: mac },
    backupData: () => ({}),
    todayStr: () => '2026-01-01',
    backupNote: note => notes.push(note),
    document: {
      createElement: () => ({ click() {}, remove() {} }),
      body: { appendChild() {} },
    },
    URL: { createObjectURL: () => 'blob:backup', revokeObjectURL() {} },
    Blob,
    setTimeout() {},
  };
  vm.runInNewContext(exportSource, context);
  return { context, notes };
}

test('Mac backup waits for a successful save and reports cancellation', () => {
  const { context, notes } = harness(true);
  context.exportBackup();
  assert.equal(notes.at(-1), 'Choose where to save your backup.');
  context.window.onBackupSaved(false);
  assert.equal(notes.at(-1), 'Backup not saved.');
  context.window.onBackupSaved(true);
  assert.equal(notes.at(-1), 'Backup saved.');
});

test('browser and iOS backup retain their existing download message', () => {
  const { context, notes } = harness(false);
  context.exportBackup();
  assert.equal(notes.at(-1), 'Backup saved to your downloads.');
});
