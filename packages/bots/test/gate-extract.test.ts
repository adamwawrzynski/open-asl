import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { hashValue } from '@asl/engine';
import type { Action, Engine, GameState } from '@asl/engine';
import { redactState } from '@asl/rules';
import { rngFor } from '../src';
import { evaluate } from '../src/search/eval';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { attackerOf } from './harness';
import {
  PlayerTurnTracker,
  boundaryOutcome,
  excludedOf,
  extractRows,
  readRecords,
  selectRecords,
  type GateRecord,
} from '../eval/gate-extract';

/** Plays a game with a seeded random driver to its end (or `cap` decisions) and keeps every state. */
function playRandom(
  id: string,
  seed: string,
  cap = 4000,
): { engine: Engine; states: GameState[]; actions: Action[] } {
  const sc = scenarioById(id)!;
  const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
  const rand = rngFor(seed, 'driver', 'random');
  const states = [s0];
  const actions: Action[] = [];
  let state = s0;
  for (let i = 0; i < cap && !state.result; i++) {
    const dec = engine.currentDecision(state);
    if (!dec) break;
    const legal = engine.legalActions(state, dec.owner);
    const a = legal[Math.floor(rand() * legal.length)]!;
    state = engine.submit(state, a).state;
    actions.push(a);
    states.push(state);
  }
  return { engine, states, actions };
}

/**
 * A record as the arena writes it. The bots are only labels here (the game itself is played by the seeded random
 * driver), which is all the extractor reads of them.
 */
function recordOf(
  id: string,
  seed: string,
  over: Partial<GateRecord> = {},
): { rec: GateRecord; engine: Engine; states: GameState[] } {
  const { engine, states, actions } = playRandom(id, seed);
  const last = states[states.length - 1]!;
  const sc = scenarioById(id)!;
  const sides = sc.sides.map((s) => s.side);
  const rec: GateRecord = {
    key: `key-${id}-${seed}`,
    scenarioId: id,
    seed,
    mirror: false,
    los: 'grid',
    bots: { [sides[0]!]: { id: 'heuristic' }, [sides[1]!]: { id: 'heuristic2' } },
    actions,
    checkpoints: [{ seq: last.seq, hash: hashValue(last) }],
    result: last.result,
    capped: !last.result,
    ...over,
  };
  return { rec, engine, states };
}

/** A header-only record for the selection filter (no actions needed). */
const stub = (over: Partial<GateRecord> = {}): GateRecord => ({
  key: 'k',
  scenarioId: 'sk-s7',
  seed: 'arena-0',
  mirror: false,
  los: 'grid',
  bots: { am: { id: 'heuristic' }, ge: { id: 'heuristic2' } },
  actions: [],
  checkpoints: [],
  result: { winner: 'am', reason: 'scenario end' },
  capped: false,
  ...over,
});

describe('[EVL-003] record selection', () => {
  it('keeps a decided game of a search scenario played by heuristic / heuristic2 seats', () => {
    for (const bots of [
      { am: { id: 'heuristic' }, ge: { id: 'heuristic' } },
      { am: { id: 'heuristic' }, ge: { id: 'heuristic2' } },
      { am: { id: 'heuristic2' }, ge: { id: 'heuristic2' } },
    ]) {
      const { selected, dropped } = selectRecords([stub({ bots })]);
      expect(selected).toHaveLength(1);
      expect(dropped).toEqual({});
    }
  });

  it('drops non-search scenarios, random or pass seats, capped and undecided games, with the reason counted', () => {
    const recs = [
      stub({ key: 'a', scenarioId: 'sk-s17' }), // a fallback (HIP) scenario
      stub({ key: 'b', scenarioId: 'no-such-scenario' }),
      stub({ key: 'c', bots: { am: { id: 'random' }, ge: { id: 'heuristic2' } } }),
      stub({ key: 'd', bots: { am: { id: 'heuristic' }, ge: { id: 'pass' } } }),
      stub({ key: 'e', capped: true, result: null }),
      stub({ key: 'f', result: null }),
      stub({ key: 'g', result: { winner: null, reason: 'draw' } }),
      stub({ key: 'ok' }),
    ];
    const { selected, dropped } = selectRecords(recs);
    expect(selected.map((r) => r.key)).toEqual(['ok']);
    expect(dropped).toEqual({ 'not a search scenario': 2, 'not a decided bot': 2, 'capped or undecided': 3 });
  });

  it('caps games per scenario deterministically by seed then key, whatever the input order', () => {
    const recs = ['d', 'b', 'a', 'c'].map((key) => stub({ key, seed: key }));
    const a = selectRecords(recs, 2);
    const b = selectRecords([...recs].reverse(), 2);
    expect(a.selected.map((r) => r.key)).toEqual(['a', 'b']);
    expect(b.selected.map((r) => r.key)).toEqual(['a', 'b']);
    expect(a.dropped).toEqual({ 'over the per-scenario cap': 2 });
    // another scenario has its own quota
    const two = selectRecords([...recs, stub({ key: 'z', seed: 'z', scenarioId: 'lma-6' })], 2);
    expect(two.selected.map((r) => r.key)).toEqual(['a', 'b', 'z']);
  });

  it('the cap keeps whole seeds: games sharing a seed are never cut apart, seeds go in stable order', () => {
    // seeds p, q, r with 3, 3 and 2 games; a cap of 4 holds p whole (3), cannot hold q whole (6 > 4) and stops
    const recs = [
      ...['p1', 'p2', 'p3'].map((key) => stub({ key, seed: 'p' })),
      ...['q1', 'q2', 'q3'].map((key) => stub({ key, seed: 'q' })),
      ...['r1', 'r2'].map((key) => stub({ key, seed: 'r' })),
    ];
    const a = selectRecords(recs, 4);
    expect(a.selected.map((r) => r.key)).toEqual(['p1', 'p2', 'p3']);
    expect(a.dropped).toEqual({ 'over the per-scenario cap': 5 });
    expect(selectRecords([...recs].reverse(), 4).selected.map((r) => r.key)).toEqual(['p1', 'p2', 'p3']);
    // a cap larger than everything keeps all
    expect(selectRecords(recs, 100).selected).toHaveLength(8);
  });

  it('the cap never drops a scenario below the minimum seeds when enough exist (12 seeds of 6 games exceed a cap of 60)', () => {
    const recs: GateRecord[] = [];
    for (let k = 0; k < 20; k++) {
      for (let g = 0; g < 6; g++) recs.push(stub({ key: `k${String(k).padStart(2, '0')}-${g}`, seed: `seed${String(k).padStart(2, '0')}` }));
    }
    const seedsOf = (sel: GateRecord[]): Set<string> => new Set(sel.map((r) => r.seed));
    // without the floor the cap of 60 keeps 10 seeds
    expect(seedsOf(selectRecords(recs, 60).selected).size).toBe(10);
    const floored = selectRecords(recs, 60, 12);
    expect(seedsOf(floored.selected).size).toBe(12);
    expect(floored.selected).toHaveLength(72);
    // every kept seed is whole
    for (const seed of seedsOf(floored.selected)) {
      expect(floored.selected.filter((r) => r.seed === seed)).toHaveLength(6);
    }
    expect(floored.dropped).toEqual({ 'over the per-scenario cap': 48 });
    // fewer seeds than the floor: all kept even over the cap
    expect(selectRecords(recs.slice(0, 18), 5, 12).selected).toHaveLength(18);
  });

  it('only the 14 SEARCH_SCENARIOS are eligible', () => {
    const { selected } = selectRecords(SEARCH_SCENARIOS.map((id) => stub({ key: id, scenarioId: id })));
    expect(selected).toHaveLength(14);
  });
});

describe('[EVL-003] exclusions', () => {
  it('counts games without a winner over the same games the cap selects from, so counts and rows share one scope', () => {
    // 'a' has no winner and holds a slot of the cap like any decided-bot game of the scenario; 'c' is over the cap
    const recs = ['a', 'b', 'c'].map((key) => stub({ key, seed: key, ...(key === 'a' ? { result: null, capped: true } : {}) }));
    const { selected, dropped } = selectRecords(recs, 2);
    expect(selected.map((r) => r.key)).toEqual(['b']);
    expect(dropped).toEqual({ 'capped or undecided': 1, 'over the per-scenario cap': 1 });
    expect(excludedOf(dropped, 0).noWinner).toBe(1);
  });

  it('counts games without a winner among decided-bot games of search scenarios, and the finished positions', () => {
    const recs = [
      stub({ key: 'a', capped: true, result: null }),
      stub({ key: 'b', result: { winner: null, reason: 'draw' } }),
      stub({ key: 'c', bots: { am: { id: 'random' }, ge: { id: 'heuristic2' } }, result: null }), // not a decided-bot game
      stub({ key: 'd', scenarioId: 'sk-s17', result: null }), // not a search scenario
      stub({ key: 'ok' }),
    ];
    const { selected, dropped } = selectRecords(recs);
    expect(selected.map((r) => r.key)).toEqual(['ok']);
    expect(excludedOf(dropped, 5)).toEqual({ noWinner: 2, finished: 5 });
    expect(excludedOf({}, 0)).toEqual({ noWinner: 0, finished: 0 });
  });
});

describe('[EVL-003] observed positions', () => {
  it('observes the end of Player Turn 2 and 4 only, and counts those already finished instead of emitting them', () => {
    expect(boundaryOutcome(2, false)).toBe('row');
    expect(boundaryOutcome(4, false)).toBe('row');
    expect(boundaryOutcome(2, true)).toBe('finished');
    expect(boundaryOutcome(4, true)).toBe('finished');
    for (const k of [null, 1, 3, 5, 6]) {
      expect(boundaryOutcome(k, false)).toBe('none');
      expect(boundaryOutcome(k, true)).toBe('none');
    }
  });
});

describe('[EVL-003] the attacker of a scenario', () => {
  it('is sk-s7 am, lma-6 br, demo-armor am', () => {
    expect(attackerOf(scenarioById('sk-s7')!)).toBe('am');
    expect(attackerOf(scenarioById('lma-6')!)).toBe('br');
    expect(attackerOf(scenarioById('demo-armor')!)).toBe('am');
  });
});

describe('[EVL-003] Player Turn boundaries on a real game', () => {
  // sk-s7: am moves first, so Player Turn 1 = (game turn 1, am), 2 = (1, ge), 3 = (2, am), 4 = (2, ge).
  const { states } = playRandom('sk-s7', 'gate-turns');
  const sc = scenarioById('sk-s7')!;

  it('counts Player Turns monotonically from the first non-setup state, and the setup is not one', () => {
    const t = new PlayerTurnTracker();
    let prev = 0;
    const seen = new Set<number>();
    for (const s of states) {
      const n = t.update(s);
      expect(n).toBeGreaterThanOrEqual(prev);
      expect(n - prev).toBeLessThanOrEqual(1);
      if (s.phase === 'setup') expect(n).toBe(0);
      prev = n;
      seen.add(n);
    }
    expect(states.some((s) => s.phase === 'setup')).toBe(true);
    expect(prev).toBeGreaterThanOrEqual(5);
    for (let k = 1; k <= prev; k++) expect(seen.has(k)).toBe(true);
  });

  it('reports the end of Player Turn 2 when the third begins, after both sides moved', () => {
    const t = new PlayerTurnTracker();
    const ended: { k: number; state: GameState }[] = [];
    for (const s of states) {
      const k = t.update(s);
      if (t.endedTurn !== null) ended.push({ k: t.endedTurn, state: s });
      expect(k).toBeGreaterThanOrEqual(0);
    }
    const two = ended.find((e) => e.k === 2)!;
    const four = ended.find((e) => e.k === 4)!;
    expect(two).toBeDefined();
    expect(four).toBeDefined();
    // Turn 2 is observed where the first-moving side's second Player Turn (game turn 2) begins.
    expect(two.state.turn).toBe(2);
    expect(two.state.attacker).toBe(sc.firstSide);
    expect(two.state.phase).toBe('RPh');
    // Turn 4 is observed where game turn 3 begins, again with the first-moving side.
    expect(four.state.turn).toBe(3);
    expect(four.state.attacker).toBe(sc.firstSide);
    // Turns 1 and 3 end on the other side's start.
    const one = ended.find((e) => e.k === 1)!;
    expect(one.state.turn).toBe(1);
    expect(one.state.attacker).not.toBe(sc.firstSide);
    expect(ended.map((e) => e.k)).toEqual([...ended.map((e) => e.k)].sort((a, b) => a - b));
  });

  it('an interrupt decision by the other side inside a Player Turn does not start a new one', () => {
    const t = new PlayerTurnTracker();
    let ends = 0;
    for (const s of states) {
      t.update(s);
      if (t.endedTurn !== null) ends++;
    }
    // every game turn but the last contributes at most two boundaries
    const lastTurn = states[states.length - 1]!.turn;
    expect(ends).toBeLessThanOrEqual(2 * lastTurn);
  });
});

describe('[EVL-003] extractRows end to end on one recorded game', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-extract-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const { rec, engine, states } = recordOf('sk-s7', 'gate-e2e');
  const attacker = attackerOf(scenarioById('sk-s7')!);

  it('the played game is long enough for turns 2 and 4 and decided', () => {
    expect(rec.result?.winner).toBeTruthy();
    expect(states[states.length - 1]!.turn).toBeGreaterThanOrEqual(4);
  });

  it('writes and reads back a gzip JSONL, then yields one row per observed turn with the attacker view value', () => {
    // Two gzip members, as the arena's RecordWriter appends them, with a heavy field the reader must drop.
    const file = join(dir, 'games-0001.jsonl.gz');
    const withTraj = { ...rec, trajectory: { initial: states[0], steps: [] }, run: { id: 'x' } };
    writeFileSync(file, Buffer.concat([gzipSync(JSON.stringify(withTraj) + '\n'), gzipSync(JSON.stringify(stub()) + '\n')]));
    const read = [...readRecords(dir)];
    expect(read).toHaveLength(2);
    expect('trajectory' in read[0]!).toBe(false);
    expect(read[0]!.key).toBe(rec.key);

    const out = extractRows(read[0]!);
    expect(out.skipped).toBeNull();
    expect(out.rows.map((r) => r.turn)).toEqual([2, 4]);

    // The oracle: Player Turn 2 ends where game turn 2 begins, Player Turn 4 where game turn 3 begins.
    const at = (gameTurn: number): GameState => states.find((s) => s.turn === gameTurn && s.phase !== 'setup')!;
    for (const [row, gameTurn] of [
      [out.rows[0]!, 2],
      [out.rows[1]!, 3],
    ] as const) {
      const state = at(gameTurn);
      expect(row.value).toBe(evaluate(redactState(engine, state, attacker), attacker, engine));
      expect(row.scenario).toBe('sk-s7');
      expect(row.game).toBe(rec.key);
      expect(row.seed).toBe('gate-e2e');
      expect(row.attackerWon).toBe(rec.result!.winner === attacker);
    }
    // the view is the attacker's: a non-terminal state, so the value is a real evaluation in [-1, 1]
    for (const r of out.rows) expect(Math.abs(r.value)).toBeLessThanOrEqual(1);
  });

  it('a game that ends before Player Turn 4 yields the earlier row only (lma-10 ends in game turn 2)', () => {
    const short = recordOf('lma-10', 's15');
    expect(short.rec.result?.winner).toBeTruthy();
    expect(short.states[short.states.length - 1]!.turn).toBe(2);
    const out = extractRows(short.rec);
    expect(out.skipped).toBeNull();
    expect(out.rows.map((r) => r.turn)).toEqual([2]);
    expect(out.finished).toBe(0);
  });

  it('skips a replay that is undecided where the record says decided (the record was cut)', () => {
    const cut = 40;
    const state = states[cut]!;
    const bad: GateRecord = {
      ...rec,
      actions: rec.actions.slice(0, cut),
      checkpoints: [{ seq: state.seq, hash: hashValue(state) }],
    };
    expect(extractRows(bad).skipped).toBe('result differs from the record');
  });

  it('skips an undecided record without replaying it', () => {
    expect(extractRows({ ...rec, result: null, capped: true }).skipped).toBe('undecided');
    expect(extractRows({ ...rec, result: { winner: null, reason: 'draw' } }).skipped).toBe('undecided');
  });

  it('skips a record whose checkpoint hash does not match the replay', () => {
    const bad: GateRecord = { ...rec, checkpoints: [{ seq: rec.checkpoints[0]!.seq, hash: 'deadbeef' }] };
    const out = extractRows(bad);
    expect(out.rows).toEqual([]);
    expect(out.skipped).toBe('checkpoint mismatch');
  });

  it('skips a record whose action the engine rejects', () => {
    const bad: GateRecord = { ...rec, actions: [{ type: 'endPhase', side: 'am', decisionId: 'nope' }, ...rec.actions] };
    const out = extractRows(bad);
    expect(out.rows).toEqual([]);
    expect(out.skipped).toBe('action rejected');
  });
});
