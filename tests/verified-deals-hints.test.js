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

function recoveryHarness(responses) {
  const calls = [], warnings = [];
  const math = Object.create(Math);
  const cache = new Map();
  const context = {
    Math: math, WIN_BUDGET: 60000, DAILY_BUDGET: 100000,
    window: { KSolver: solver },
    LS: { get: (key, fallback) => cache.has(key) ? cache.get(key) : fallback, set: (key, value) => cache.set(key, value) },
    Solver: { run: async (...args) => { calls.push(args); return responses.shift() ?? null; } },
    console: { warn: (...args) => warnings.push(args) },
  };
  vm.runInNewContext(
    section('const recoveryDeals = {', '\nlet dealPending = false;') +
      '\nglobalThis.api = { recoveryDeal, takeDeal, prefetchDeal, dailyDeck };',
    context
  );
  return { context, math, calls, warnings };
}

test('an exhausted search retries and uses the next verified result without an alert', async () => {
  const deck = [1, 2, 3];
  const { context, calls, warnings } = recoveryHarness([{ deck: null }, { deck }]);
  assert.equal(await context.api.takeDeal('winnable', 3), deck);
  assert.equal(calls.length, 3);
  assert.equal(warnings.length, 0);
});

test('exhausted or failed solver requests recover with a verified deal', async () => {
  for (const [kind, responses, expectedCalls] of [
    ['winnable', [{ deck: null }, { deck: null }], 2], ['winnable', [null], 1], ['easy', [null], 1],
  ]) {
    const { context, calls, warnings } = recoveryHarness(responses);
    const deck = await context.api.takeDeal(kind, 3);
    assert.equal(calls.length, expectedCalls);
    assert.equal(warnings.length, 1);
    assert.equal(new Set(deck).size, 52);
    assert.ok(solver.solveDeck(deck, 3, 60000));
    if (kind === 'easy') assert.ok(solver.blindWin(deck, 3));
  }
});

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

test('a solver failure deals a verified recovery hand without showing an error', async () => {
  const game = dealHarness({ winnable: true }), recovery = recoveryHarness([null]);
  game.context.takeDeal = recovery.context.api.takeDeal;
  assert.equal(await game.context.newGame('new'), true);
  assert.equal(game.calls.dialogs.length, 0);
  assert.equal(game.calls.deals[0].verified, true);
  assert.ok(solver.solveDeck(game.calls.deals[0].deck, 3, 60000));
});

test('recovery pauses background prefetch until another deal is requested', async () => {
  const deck = [1, 2, 3], responses = [null, { deck }];
  const { context, calls } = recoveryHarness(responses);
  await context.api.takeDeal('winnable', 3);
  context.api.prefetchDeal('winnable', 3);
  assert.equal(calls.length, 1);
  assert.equal(await context.api.takeDeal('winnable', 3), deck);
  assert.equal(calls.length, 3);
});

test('daily solver errors are retried and a successful daily deal is cached', async () => {
  const deck = [1, 2, 3], { context, calls } = recoveryHarness([null, { result: { deck } }]);
  assert.equal(await context.api.dailyDeck('2026-12-27', 3), deck);
  assert.equal(await context.api.dailyDeck('2026-12-27', 3), deck);
  assert.equal(calls.length, 2);
});

test('an exhausted daily search uses the same verified recovery deal across devices', async () => {
  for (const mode of [1, 3]) {
    const first = recoveryHarness([{ result: null }]), second = recoveryHarness([{ result: null }]);
    const a = await first.context.api.dailyDeck('2026-12-27', mode);
    const b = await second.context.api.dailyDeck('2026-12-27', mode);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.ok(solver.solveDeck(a, mode, 60000));
    assert.equal(first.warnings.length, 1);
  }
});

test('persistent daily solver errors are not mistaken for an exhausted search', async () => {
  const { context, calls } = recoveryHarness([null, null]);
  assert.equal(await context.api.dailyDeck('2026-12-27', 3), null);
  assert.equal(calls.length, 2);
});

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
  const failedWorker = worker;
  worker.onerror({ message: 'worker failed' });
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.equal(errors.length, 1);
  const retried = context.solver.run('winnable', [3, 10]);
  assert.notEqual(worker, failedWorker);
  worker.onmessage({ data: { id: 3, r: { deck: [1, 2, 3] } } });
  assert.equal((await retried).deck.length, 3);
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

test('every recovery deal and suit variation wins through the game rules in both modes', async () => {
  const { context, math } = recoveryHarness([]);
  for (const kind of ['winnable', 'easy']) {
    for (let index = 0; index < 4; index++) {
      for (const red of [.1, .9]) for (const black of [.1, .9]) for (const colors of [.1, .9]) {
        const values = [(index + .1) / 4, red, black, colors];
        math.random = () => values.shift();
        const deck = context.api.recoveryDeal(kind);
        assert.equal(deck.length, 52);
        assert.equal(new Set(deck).size, 52);
        for (const mode of [1, 3]) {
          assert.ok(solver.solveDeck(deck, mode, 60000), `${kind} deal ${index}, draw ${mode}`);
          if (kind === 'easy') assert.ok(solver.blindWin(deck, mode), `Baby Mode deal ${index}, draw ${mode}`);
          const layout = solver.layout(deck), game = state();
          game.mode = mode; game.tab = layout.tab; game.stock = layout.stock;
          game.up.fill(false); game.tab.forEach(t => { game.up[t[t.length - 1]] = true; });
          game.fan = 0; game.moves = 0;
          const play = {
            S: game, undoStack: [], finishing: false, drag: null, current: 'game',
            HINT_BUDGET: 60000, dealing: () => false,
            Solver: { run: async (_op, [g, budget]) => ({ path: solver.solve(g, budget, true) || null }) },
            flashHint: h => { play.hint = h; },
            dialog: (title, message) => { play.failure = `${title}: ${message}`; },
            save: () => {}, updateHud: () => {}, render: () => {}, scoreMove: () => {},
            markStarted: () => {}, sfx: () => {}, buzz: () => {}, afterMove: () => {},
            callout: () => {}, flipGlint: () => {}, setTimeout: () => {}, closeDialog: () => {},
          };
          play.snap = () => JSON.stringify(play.S);
          vm.runInNewContext(
            section('const SUITS =', '// flavors:') +
              section('// ---------- rules ----------', 'function autoTarget(') +
              section('function solvePlan()', 'let plan = null') +
              section('function locate(c)', 'let drag = null') +
              hintSource + '\nglobalThis.api = { legal, doMove, tapStock, locate, showHint };', play
          );
          const seen = new Set();
          for (let steps = 0; game.found.reduce((n, f) => n + f.length, 0) < 52; steps++) {
            assert.ok(steps < 3000, 'Hints did not lead to a win');
            const key = JSON.stringify([game.tab, game.stock, game.waste, game.found, game.up]);
            assert.ok(!seen.has(key), 'Hints returned to an earlier board');
            seen.add(key); play.hint = null;
            await play.api.showHint();
            assert.ok(play.hint, play.failure || 'No hint');
            if (play.hint.stock) play.api.tapStock();
            else {
              const src = play.api.locate(play.hint.cards[0]);
              const dst = play.hint.found != null
                ? { pile: 'found', i: play.hint.found } : { pile: 'tab', i: play.hint.col };
              assert.ok(play.api.legal(src, dst), 'Hint suggested an illegal move');
              play.api.doMove(src, dst);
            }
          }
        }
      }
    }
  }
});
