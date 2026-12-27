const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const solver = require('../www/solver.js');

const source = fs.readFileSync(path.join(__dirname, '../www/game.js'), 'utf8');
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing source section: ${start}`);
  return source.slice(first, last);
}

function dealHarness(settings, result = null) {
  const previous = { deck: [8, 9], mode: 3, started: true };
  const calls = { deals: [], dialogs: [] };
  const context = {
    settings: { mode: 3, winnable: false, baby: false, ...settings },
    S: previous, dealPending: false,
    setTimeout: () => 1, clearTimeout: () => {},
    takeDeal: async () => result, dailyDeck: async () => result, todayStr: () => '2026-12-26',
    deal: (deck, daily, mode, verified) => {
      calls.deals.push({ deck, daily, mode, verified });
      context.S = { mode, started: false };
    },
    dialog: (...args) => calls.dialogs.push(args),
    closeDialog: () => {}, saveSettings: () => {}, renderSettings: () => {},
    updateDailyTag: () => {}, save: () => {}, callout: () => {},
  };
  vm.runInNewContext(section('async function newGame(kind)', '\nfunction deal(deckIn'), context);
  return { context, calls, previous };
}

test('failed verified, baby and daily deals preserve the current game', async () => {
  for (const [kind, settings] of [
    ['new', { winnable: true }], ['new', { baby: true }], ['daily', {}],
  ]) {
    const { context, calls, previous } = dealHarness(settings);
    assert.equal(await context.newGame(kind), false);
    assert.equal(context.S, previous);
    assert.equal(calls.deals.length, 0);
    assert.equal(calls.dialogs[0][0], 'Unable to deal');
    assert.equal(context.dealPending, false);
  }
});

test('a pending verified deal cannot fall back to random after settings change', async () => {
  const { context, calls, previous } = dealHarness({ winnable: true });
  let resolve;
  context.takeDeal = () => new Promise(r => { resolve = r; });
  const pending = context.newGame('new');
  context.settings.winnable = false;
  resolve(null);
  assert.equal(await pending, false);
  assert.equal(context.S, previous);
  assert.equal(calls.deals.length, 0);
});

test('verified and random deals retain their intended behavior', async () => {
  const deck = [1, 2, 3], verified = dealHarness({ winnable: true }, deck);
  assert.equal(await verified.context.newGame('new'), true);
  assert.equal(verified.calls.deals[0].deck, deck);
  assert.equal(verified.calls.deals[0].verified, true);
  const random = dealHarness({});
  assert.equal(await random.context.newGame('new'), true);
  assert.equal(random.calls.deals[0].deck, null);
  assert.equal(random.calls.deals[0].verified, false);
});

test('a worker error resolves every pending request', async () => {
  let worker;
  const errors = [];
  const context = {
    Worker: function () { worker = this; this.postMessage = () => {}; this.terminate = () => {}; },
    URL: { createObjectURL: () => 'blob:test' }, Blob: function () {},
    KSolverFactory: function () {}, console: { error: (...args) => errors.push(args) },
  };
  vm.runInNewContext(section('const Solver = (() => {', '\nconst WIN_BUDGET') + '\nglobalThis.solver = Solver;', context);
  const first = context.solver.run('winnable', [3, 10]), second = context.solver.run('hint', [{}, 10]);
  worker.onerror({ message: 'worker failed' });
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.equal(errors.length, 1);
});

test('startup does not create a random deal when a solved deal is required', () => {
  for (const required of [true, false]) {
    let dealt = 0;
    const context = {
      S: null, LS: { get: () => null }, wantsSolvedDeal: () => required, deal: () => { dealt++; },
      makeEls: () => {}, wire: () => {}, renderHelp: () => {}, applyTheme: () => {},
      setMult: () => {}, updateHud: () => {}, updateDailyTag: () => {}, sizeUp: () => {},
      startTimer: () => {}, Stars: { start: () => {} }, show: () => {}, setTimeout: () => {},
      prefetchWinnable: () => {}, settings: { mode: 3 },
    };
    vm.runInNewContext(section('// ---------- boot ----------', '// test hook for the automated test suite'), context);
    assert.equal(dealt, required ? 0 : 1);
  }
});

const hintSource = section('// ---------- hint ----------', 'function flashHint(h)');
function state() {
  return {
    tab: [[], [], [], [], [], [], []], stock: [], waste: [], found: [[], [], [], []],
    up: Array(52).fill(true), mode: 1, verified: true, won: false,
  };
}
function hintHarness(game, responses, finishPlan = null) {
  const calls = { solver: 0, flashes: [], dialogs: [] };
  const context = {
    S: game, undoStack: ['previous move'], finishing: false, drag: null, current: 'game',
    HINT_BUDGET: 60000, dealing: () => false, top: a => a[a.length - 1],
    locate: c => {
      for (let i = 0; i < game.tab.length; i++) {
        const j = game.tab[i].indexOf(c);
        if (j >= 0) return { pile: 'tab', i, j };
      }
      return { pile: 'waste', i: 0 };
    },
    Solver: { run: async () => {
      const result = responses[calls.solver++];
      return result === 'error' ? null : { path: result ?? null };
    } },
    solvePlan: () => finishPlan, flashHint: h => calls.flashes.push(h),
    dialog: (...args) => calls.dialogs.push(args), closeDialog: () => {}, buzz: () => {},
  };
  vm.runInNewContext(hintSource, context);
  return { context, calls };
}

test('unproved positions do not produce looping hints or claim a deal is unwinnable', async () => {
  for (const verified of [false, true]) {
    const game = state();
    game.tab[0] = [32, 5]; game.tab[1] = [45]; game.verified = verified;
    const before = JSON.stringify(game), { context, calls } = hintHarness(game, [null]);
    await context.showHint();
    assert.equal(calls.flashes.length, 0);
    assert.equal(calls.dialogs[0][0], 'No winning path found');
    assert.match(calls.dialogs[0][1], verified ? /verified when dealt/ : /may still be solvable/);
    assert.equal(JSON.stringify(game), before);
  }
});

test('solver errors are distinct from an unproved position', async () => {
  const { context, calls } = hintHarness(state(), ['error']);
  await context.showHint();
  assert.equal(calls.dialogs[0][0], 'Hint unavailable');
});

test('following a verified hint keeps its winning path, including stock draws', async () => {
  const game = state();
  game.mode = 3; game.stock = [0]; game.up[0] = false;
  const { context, calls } = hintHarness(game, [[['wf', 1, 0, 0]]]);
  await context.showHint();
  assert.equal(calls.flashes[0].stock, true);
  const card = game.stock.pop(); game.up[card] = true; game.waste.push(card);
  await context.showHint();
  assert.equal(calls.solver, 1);
  assert.equal(JSON.stringify(calls.flashes[1]), JSON.stringify({ cards: [0], found: 0 }));
});

test('a changed position discards the old solver path', async () => {
  const game = state();
  game.tab[0] = [5]; game.tab[1] = [32];
  const { context, calls } = hintHarness(game, [[['tt', 0, 1, 1, false]], null]);
  await context.showHint();
  game.stock.push(10);
  await context.showHint();
  assert.equal(calls.solver, 2);
  assert.equal(calls.dialogs[0][0], 'No winning path found');
});

test('a complete auto-finish plan supplies a hint when the solver returns an empty path', async () => {
  const game = state();
  game.tab[0] = [0];
  const { context, calls } = hintHarness(game, [[]], [['tab', 0, 0]]);
  await context.showHint();
  assert.equal(JSON.stringify(calls.flashes[0]), JSON.stringify({ cards: [0], found: 0 }));
});

for (const mode of [1, 3]) {
  test(`verified hints lead a Draw ${mode} deal to a win without repeating a board`, async () => {
    let deck;
    for (let seed = 1; seed <= 50 && !deck; seed++) {
      const candidate = solver.seededDeck(seed);
      if (solver.solveDeck(candidate, mode, 60000)) deck = candidate;
    }
    assert.ok(deck, 'No verified test deal found');
    const layout = solver.layout(deck), game = state();
    game.mode = mode; game.tab = layout.tab; game.stock = layout.stock;
    game.up.fill(false); game.tab.forEach(t => { game.up[t[t.length - 1]] = true; });
    game.fan = 0; game.moves = 0;
    const context = {
      S: game, undoStack: [], finishing: false, drag: null, current: 'game',
      HINT_BUDGET: 60000, dealing: () => false,
      Solver: { run: async (_op, [g, budget]) => ({ path: solver.solve(g, budget, true) || null }) },
      flashHint: h => { context.hint = h; },
      dialog: (title, message) => { context.failure = `${title}: ${message}`; },
      save: () => {}, updateHud: () => {}, render: () => {}, scoreMove: () => {},
      markStarted: () => {}, sfx: () => {}, buzz: () => {}, afterMove: () => {},
      callout: () => {}, flipGlint: () => {}, setTimeout: () => {}, closeDialog: () => {},
    };
    context.snap = () => JSON.stringify(context.S);
    vm.runInNewContext(
      section('const SUITS =', '// flavors:') +
      section('// ---------- rules ----------', 'function autoTarget(') +
      section('function solvePlan()', 'let plan = null') +
      section('function locate(c)', 'let drag = null') +
      hintSource + '\nglobalThis.api = { legal, doMove, tapStock, locate, showHint };', context
    );
    const seen = new Set();
    for (let steps = 0; game.found.reduce((n, f) => n + f.length, 0) < 52; steps++) {
      assert.ok(steps < 3000, 'Hints did not lead to a win');
      const key = JSON.stringify([game.tab, game.stock, game.waste, game.found, game.up]);
      assert.ok(!seen.has(key), 'Hints returned to an earlier board');
      seen.add(key); context.hint = null;
      await context.api.showHint();
      assert.ok(context.hint, context.failure || 'No hint');
      if (context.hint.stock) context.api.tapStock();
      else {
        const src = context.api.locate(context.hint.cards[0]);
        const dst = context.hint.found != null
          ? { pile: 'found', i: context.hint.found } : { pile: 'tab', i: context.hint.col };
        assert.ok(context.api.legal(src, dst), 'Hint suggested an illegal move');
        context.api.doMove(src, dst);
      }
    }
  });
}
