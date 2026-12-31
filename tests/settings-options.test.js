// Test for the Settings screen's flavor and game mode pictures. Run with: node --test tests/settings-options.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../www/game.js'), 'utf8');
const start = source.indexOf('function renderSettings()');
const end = source.indexOf('// fills in the Stats screen', start);
assert.ok(start >= 0 && end > start);

test('settings options render and update their selected artwork', () => {
  // a stand-in for one option button; art.image is the picture it shows
  const option = dataset => {
    const art = {};
    return { dataset, art, querySelector: selector => selector === '.opt-art' ? art : null };
  };
  const modes = ['1', '3'].map(mode => option({ mode }));
  const flavors = ['awesome', 'lofi'].map(flavor => option({ flavor }));
  const controls = new Map();
  const row = { querySelector: () => ({ style: {} }), classList: { toggle() {} } };
  const settings = { mode: 1, flavor: 'awesome' };
  const context = {
    settings, Custom: {}, S: null,
    $$: selector => selector === '[data-mode]' ? modes : flavors,
    $: selector => {
      if (selector.startsWith('.custom-row')) return row;
      if (!controls.has(selector)) controls.set(selector, {});
      return controls.get(selector);
    },
    setBtnImg: (art, name) => { art.image = name; },
  };
  vm.runInNewContext(source.slice(start, end), context);
  context.renderSettings();
  assert.deepEqual(modes.map(button => button.art.image), ['draw1-on', 'draw3-off']);
  assert.deepEqual(flavors.map(button => button.art.image), ['awesome-on', 'lofi-off']);

  settings.mode = 3;
  settings.flavor = 'lofi';
  context.renderSettings();
  assert.deepEqual(modes.map(button => button.art.image), ['draw1-off', 'draw3-on']);
  assert.deepEqual(flavors.map(button => button.art.image), ['awesome-off', 'lofi-on']);
});
