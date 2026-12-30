// Tests for opening Settings from the Mac app's menu. Run with: node --test tests/native-settings.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../www/game.js'), 'utf8');
const start = source.indexOf('window.openNativeSettings = function ()');
const end = source.indexOf('// ---------- boot ----------', start);
assert.ok(start >= 0 && end > start);
const settingsSource = source.slice(start, end);

// openNativeSettings() cut out of game.js, with stand-ins for the rest of the game: on the board with nothing in the way,
// unless `overrides` says otherwise. -> { context, calls: what it did }
function harness(overrides = {}) {
  const calls = [];
  const context = {
    window: {}, current: 'game', finishing: false,
    dialogOpen: () => false, dealing: () => false,
    $: () => ({ classList: { contains: () => true } }),
    stopFx: () => calls.push('stopFx'),
    show: (screen, animated) => calls.push([screen, animated]),
    ...overrides,
  };
  vm.runInNewContext(settingsSource, context);
  return { context, calls };
}

test('native Settings opens the existing panel without changing the game', () => {
  const { context, calls } = harness();
  assert.equal(context.window.openNativeSettings(), true);
  assert.deepEqual(calls, ['stopFx', ['settings', false]]);
});

for (const [description, overrides] of [
  ['a dialog', { dialogOpen: () => true }],
  ['the art editor', { $: () => ({ classList: { contains: () => false } }) }],
  ['a deal in progress', { dealing: () => true }],
  ['auto-finish', { finishing: true }],
]) {
  test(`native Settings waits for ${description}`, () => {
    const { context, calls } = harness(overrides);
    assert.equal(context.window.openNativeSettings(), false);
    assert.deepEqual(calls, []);
  });
}

test('native Settings can replace the splash without being overridden by startup', () => {
  let cancelled = false;
  const { context, calls } = harness({
    current: 'splash', turning: true, queuedShow: ['menu', true],
    $: selector => selector === '#splash'
      ? { getAnimations: () => [{ cancel: () => { cancelled = true; } }] }
      : { classList: { contains: () => true } },
  });
  assert.equal(context.window.openNativeSettings(), true);
  assert.equal(cancelled, true);
  assert.equal(context.turning, false);
  assert.equal(context.queuedShow, null);
  assert.deepEqual(calls, ['stopFx', ['settings', false]]);

  const bootStart = source.indexOf('setTimeout(() => { if (current === \'splash\'');
  const bootEnd = source.indexOf('\n', bootStart);
  assert.ok(bootStart >= 0 && bootEnd > bootStart);
  let splashTimeout;
  context.setTimeout = callback => { splashTimeout = callback; };
  vm.runInNewContext(source.slice(bootStart, bootEnd), context);
  context.current = 'settings';
  context.turning = false;
  splashTimeout();
  assert.equal(calls.length, 2);
  context.current = 'splash';
  context.turning = true;
  splashTimeout();
  assert.equal(calls.length, 2);
  context.turning = false;
  splashTimeout();
  assert.deepEqual(calls.at(-1), ['menu', true]);
});
