import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { MIRROR, hashValue } from '@asl/engine';
import type { Action, Engine, GameState } from '@asl/engine';
import { redactState } from '@asl/rules';
import { rngFor } from '../src';
import { VALUE_FEATURE_NAMES, valueFeatures } from '../src/search/value';
import { attackerOf } from './harness';
import { PlayerTurnTracker, type GateRecord } from '../eval/gate-extract';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { buildValueOutput, extractValueRows, parseLimit, readRecordsListing, valueBoundary } from '../eval/value-extract';

/** Plays a game with a seeded random driver to its end (or `cap` decisions) and keeps every state. */
function playRandom(id: string, seed: string, mirror = false, cap = 4000): { engine: Engine; states: GameState[]; actions: Action[] } {
  const sc = scenarioById(id)!;
  const { engine, state: s0 } = newGame(sc, mirror ? seed + MIRROR : seed, { los: 'grid' });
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

/** A record as the arena writes it (the bots are labels; the game is played by the seeded random driver). */
function recordOf(id: string, seed: string, over: Partial<GateRecord> = {}): { rec: GateRecord; engine: Engine; states: GameState[] } {
  const mirror = over.mirror ?? false;
  const { engine, states, actions } = playRandom(id, seed, mirror);
  const last = states[states.length - 1]!;
  const sides = scenarioById(id)!.sides.map((s) => s.side);
  const rec: GateRecord = {
    key: `key-${id}-${seed}-${mirror ? 'm' : 'p'}`,
    scenarioId: id,
    seed,
    mirror,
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

describe('[VAL-004] the value rows of a recorded game', () => {
  const { rec, engine, states } = recordOf('sk-s7', 'gate-e2e');
  const attacker = attackerOf(scenarioById('sk-s7')!);

  // The oracle: every Player Turn end of the played states, from an independent tracker.
  const tracker = new PlayerTurnTracker();
  const ends: { k: number; state: GameState }[] = [];
  let finishedEnds = 0;
  for (const s of states) {
    tracker.update(s);
    if (tracker.endedTurn !== null) {
      if (s.result) finishedEnds++;
      else ends.push({ k: tracker.endedTurn, state: s });
    }
  }

  it('[VAL-004] the played game is decided and lasted several Player Turns', () => {
    expect(rec.result?.winner).toBeTruthy();
    expect(ends.length).toBeGreaterThanOrEqual(5);
  });

  it('[VAL-004] yields one row per Player Turn end, turns 1..n, none from the finished position, one label', () => {
    const out = extractValueRows(rec);
    expect(out.skipped).toBeNull();
    expect(out.noWinner).toBe(false);
    expect(out.rows.map((r) => r.turn)).toEqual(ends.map((e) => e.k));
    expect(out.rows.map((r) => r.turn)).toEqual(Array.from({ length: out.rows.length }, (_, i) => i + 1));
    expect(out.finished).toBe(finishedEnds);
    const label = rec.result!.winner === attacker;
    for (const r of out.rows) {
      expect(r.attackerWon).toBe(label);
      expect(r.scenario).toBe('sk-s7');
      expect(r.game).toBe(rec.key);
      expect(r.seed).toBe('gate-e2e');
      expect(r.baseSeed).toBe('gate-e2e');
      expect(r.mirror).toBe(false);
    }
  });

  it('[VAL-004] a game that ends in game turn 2 yields rows for turns 1 to 3 (lma-10: Player Turn 4 begins in game turn 2 and the game ends in it)', () => {
    const short = recordOf('lma-10', 's15');
    expect(short.rec.result?.winner).toBeTruthy();
    expect(short.states[short.states.length - 1]!.turn).toBe(2);
    const out = extractValueRows(short.rec);
    expect(out.skipped).toBeNull();
    expect(out.rows.map((r) => r.turn)).toEqual([1, 2, 3]);
  });

  it('[VAL-004] the features equal valueFeatures on the same replayed position, and have the model width', () => {
    const out = extractValueRows(rec);
    expect(out.rows.length).toBe(ends.length);
    out.rows.forEach((row, i) => {
      const { state } = ends[i]!;
      expect(row.features).toEqual(valueFeatures(redactState(engine, state, attacker), attacker, engine));
      expect(row.features).toHaveLength(VALUE_FEATURE_NAMES.length);
    });
    // wired to the real function: the scenario one-hot of sk-s7 is set
    expect(out.rows[0]!.features[VALUE_FEATURE_NAMES.indexOf('scn:sk-s7')]).toBe(1);
  });

  it('[VAL-004] the boundary outcome is a row at any ended Player Turn, a finished position when the game has a result, else none', () => {
    for (const k of [1, 2, 3, 4, 5, 9]) {
      expect(valueBoundary(k, false)).toBe('row');
      expect(valueBoundary(k, true)).toBe('finished');
    }
    expect(valueBoundary(null, false)).toBe('none');
    expect(valueBoundary(null, true)).toBe('none');
  });

  it('[VAL-004] a mismatching checkpoint hash yields no rows and is counted as skipped', () => {
    const bad: GateRecord = { ...rec, checkpoints: [{ seq: rec.checkpoints[0]!.seq, hash: 'deadbeef' }] };
    const out = extractValueRows(bad);
    expect(out.rows).toEqual([]);
    expect(out.finished).toBe(0);
    expect(out.skipped).toBe('checkpoint mismatch');
    const agg = buildValueOutput([bad], { dir: 'd', files: [] });
    expect(agg.rows).toEqual([]);
    expect(agg.excluded.skipped).toEqual({ 'checkpoint mismatch': 1 });
    expect(agg.excluded.finished).toBe(0);
  });

  it('[VAL-004] a mismatching result yields no rows and is counted as skipped', () => {
    const bad: GateRecord = { ...rec, result: { winner: rec.result!.winner === 'am' ? 'ge' : 'am', reason: rec.result!.reason } };
    const out = extractValueRows(bad);
    expect(out.rows).toEqual([]);
    expect(out.skipped).toBe('result differs from the record');
    expect(buildValueOutput([bad], { dir: 'd', files: [] }).excluded.skipped).toEqual({ 'result differs from the record': 1 });
  });

  it('[VAL-004] a rejected action yields no rows and is counted as skipped', () => {
    const bad: GateRecord = { ...rec, actions: [{ type: 'endPhase', side: 'am', decisionId: 'nope' }, ...rec.actions] };
    const out = extractValueRows(bad);
    expect(out.rows).toEqual([]);
    expect(out.skipped).toBe('action rejected');
  });

  it('[VAL-004] a game without a winner yields no rows and is counted as noWinner, not as skipped', () => {
    const draw = { ...rec, result: { winner: null, reason: 'draw' } } as GateRecord;
    const capped: GateRecord = { ...rec, result: null, capped: true };
    for (const r of [draw, capped]) {
      const out = extractValueRows(r);
      expect(out.rows).toEqual([]);
      expect(out.noWinner).toBe(true);
      expect(out.skipped).toBeNull();
    }
    const agg = buildValueOutput([draw, capped, rec], { dir: 'd', files: [] });
    expect(agg.excluded.noWinner).toBe(2);
    expect(agg.excluded.skipped).toEqual({});
    expect(agg.games).toBe(1);
  });

  it('[VAL-004] a record with a pass or random seat is skipped and counted, a heuristic variant is not', () => {
    const sides = scenarioById('sk-s7')!.sides.map((s) => s.side);
    const withBots = (a: string, b: string): GateRecord => ({ ...rec, bots: { [sides[0]!]: { id: a }, [sides[1]!]: { id: b } } });
    const recs = [withBots('random', 'heuristic2'), withBots('heuristic', 'pass'), withBots('heuristic2-tuned', 'mcts2')];
    const [r, p, ok] = recs.map((x) => extractValueRows(x));
    expect(r!.rows).toEqual([]);
    expect(r!.skipped).toBe('pass or random seat');
    expect(p!.rows).toEqual([]);
    expect(p!.skipped).toBe('pass or random seat');
    expect(ok!.skipped).toBeNull();
    expect(ok!.rows.length).toBeGreaterThan(0);
    const agg = buildValueOutput(recs, { dir: 'd', files: [] });
    expect(agg.excluded.skipped).toEqual({ 'pass or random seat': 2 });
  });

  it('[VAL-004] a scenario outside the 14 search scenarios is skipped and counted', () => {
    const other = { ...rec, scenarioId: 'sk-s17' };
    const out = extractValueRows(other);
    expect(out.rows).toEqual([]);
    expect(out.skipped).toBe('not a search scenario');
    expect(buildValueOutput([other], { dir: 'd', files: [] }).excluded.skipped).toEqual({ 'not a search scenario': 1 });
  });

  it('[VAL-004] a balanced scenario is skipped and counted', () => {
    const out = extractValueRows({ ...rec, balance: ['x'] });
    expect(out.rows).toEqual([]);
    expect(out.skipped).toBe('balanced scenario');
  });
});

describe('[VAL-004] mirrored games, clusters and determinism', () => {
  const plain = recordOf('lma-10', 's15');
  const mirrored = recordOf('lma-10', 's15', { mirror: true });

  it('[VAL-004] a mirrored game has mirror true and the same baseSeed as its plain twin', () => {
    const a = extractValueRows(plain.rec);
    const b = extractValueRows(mirrored.rec);
    expect(a.skipped).toBeNull();
    expect(b.skipped).toBeNull();
    expect(b.rows.length).toBeGreaterThan(0);
    for (const r of a.rows) {
      expect(r.mirror).toBe(false);
      expect(r.baseSeed).toBe('s15');
    }
    for (const r of b.rows) {
      expect(r.mirror).toBe(true);
      expect(r.baseSeed).toBe('s15');
      expect(r.seed).toBe('s15');
    }
  });

  it('[VAL-004] a seed recorded with the mirror suffix is the mirrored variant of the stripped baseSeed', () => {
    const named = recordOf('lma-10', 's15' + MIRROR);
    expect(named.rec.mirror).toBe(false);
    const out = extractValueRows(named.rec);
    expect(out.skipped).toBeNull();
    expect(out.rows.length).toBeGreaterThan(0);
    for (const r of out.rows) {
      expect(r.seed).toBe('s15' + MIRROR);
      expect(r.baseSeed).toBe('s15');
      expect(r.mirror).toBe(true);
    }
  });

  it('[VAL-004] the output counts games, rows and the clusters (scenario, baseSeed), and lists the features and the source', () => {
    const out = buildValueOutput([plain.rec, mirrored.rec], { dir: 'some/dir', files: ['games-0001.jsonl.gz'] });
    expect(out.featureNames).toEqual([...VALUE_FEATURE_NAMES]);
    expect(out.games).toBe(2);
    expect(out.clusters).toBe(1);
    expect(out.rows).toHaveLength(extractValueRows(plain.rec).rows.length + extractValueRows(mirrored.rec).rows.length);
    expect(out.source).toEqual({ dir: 'some/dir', files: ['games-0001.jsonl.gz'] });
    expect(out.excluded).toEqual({ noWinner: 0, finished: 0, skipped: {} });
  });

  it('[VAL-004] the same record twice gives byte-identical serialised output, rows in record order and turn ascending', () => {
    const run = (): string => JSON.stringify(buildValueOutput([plain.rec, mirrored.rec], { dir: 'd', files: [] }));
    expect(run()).toBe(run());
    const out = buildValueOutput([plain.rec, mirrored.rec], { dir: 'd', files: [] });
    // independent expected order: the records in the order given, each one's rows in turn order
    const expected = [plain.rec, mirrored.rec].flatMap((r) => extractValueRows(r).rows.map((row) => `${row.game}#${row.turn}`));
    expect(out.rows.map((r) => `${r.game}#${r.turn}`)).toEqual(expected);
    expect(expected[0]).toBe(`${plain.rec.key}#1`);
    const reversed = buildValueOutput([mirrored.rec, plain.rec], { dir: 'd', files: [] });
    expect(reversed.rows[0]!.game).toBe(mirrored.rec.key);
  });

  it('[VAL-004] LIMIT replays only the first N records', () => {
    const out = buildValueOutput([plain.rec, mirrored.rec], { dir: 'd', files: [] }, 1);
    expect(out.games).toBe(1);
    expect(new Set(out.rows.map((r) => r.game))).toEqual(new Set([plain.rec.key]));
  });
});

describe('[VAL-004] reading records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'value-extract-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('[VAL-004] rows come from records read in file order from a gzip JSONL directory', async () => {
    const a = recordOf('lma-10', 's15');
    const b = recordOf('lma-10', 's16');
    writeFileSync(join(dir, 'games-0002.jsonl.gz'), gzipSync(JSON.stringify(b.rec) + '\n'));
    writeFileSync(join(dir, 'games-0001.jsonl.gz'), gzipSync(JSON.stringify(a.rec) + '\n'));
    const files: string[] = [];
    const out = buildValueOutput(readRecordsListing(dir, files), { dir, files });
    expect(out.rows.map((r) => `${r.game}#${r.turn}`)).toEqual(
      [a.rec, b.rec].flatMap((r) => extractValueRows(r).rows.map((row) => `${row.game}#${row.turn}`)),
    );
    expect(out.source.files).toEqual(['games-0001.jsonl.gz', 'games-0002.jsonl.gz']);
    expect(out.games).toBe(2);
    expect(out.clusters).toBe(2);
  });

  it('[VAL-004] source.files lists only the files actually read when LIMIT stops early', () => {
    const files: string[] = [];
    const out = buildValueOutput(readRecordsListing(dir, files), { dir, files }, 1);
    expect(out.games).toBe(1);
    expect(out.source.files).toEqual(['games-0001.jsonl.gz']);
  });
});

describe('[VAL-004] per-scenario numbers', () => {
  const lma = recordOf('lma-10', 's15');
  const lmaMirror = recordOf('lma-10', 's15', { mirror: true });
  const sk = recordOf('sk-s7', 'gate-e2e');
  const skBad: GateRecord = { ...sk.rec, key: 'bad', checkpoints: [{ seq: sk.rec.checkpoints[0]!.seq, hash: 'deadbeef' }] };
  const lmaDraw = { ...lma.rec, key: 'draw', result: { winner: null, reason: 'draw' } } as GateRecord;
  const other: GateRecord = { ...sk.rec, key: 'other', scenarioId: 'sk-s17' };
  const randomSeat: GateRecord = { ...lma.rec, key: 'rnd', bots: { am: { id: 'random' }, ge: { id: 'heuristic2' } } };
  const recs = [lma.rec, skBad, lmaMirror.rec, other, sk.rec, lmaDraw, randomSeat];
  const out = buildValueOutput(recs, { dir: 'd', files: [] });
  const blank = { games: 0, rows: 0, clusters: 0, noWinner: 0, finished: 0, skipped: {} };

  it('[VAL-004] has the 14 search scenarios in SEARCH_SCENARIOS order, then the other scenarios seen', () => {
    expect(Object.keys(out.perScenario)).toEqual([...SEARCH_SCENARIOS, 'sk-s17']);
    expect(out.perScenario['sk-s8']).toEqual(blank);
  });

  it('[VAL-004] counts games, rows, clusters, noWinner, finished and skips per scenario', () => {
    const lmaRows = extractValueRows(lma.rec).rows.length + extractValueRows(lmaMirror.rec).rows.length;
    expect(out.perScenario['lma-10']).toEqual({
      games: 2,
      rows: lmaRows,
      clusters: 1,
      noWinner: 1,
      finished: 0,
      skipped: { 'pass or random seat': 1 },
    });
    expect(out.perScenario['sk-s7']).toEqual({
      games: 1,
      rows: extractValueRows(sk.rec).rows.length,
      clusters: 1,
      noWinner: 0,
      finished: extractValueRows(sk.rec).finished,
      skipped: { 'checkpoint mismatch': 1 },
    });
    expect(out.perScenario['sk-s17']).toEqual({ ...blank, skipped: { 'not a search scenario': 1 } });
  });

  it('[VAL-004] the sums over the scenarios equal the global numbers', () => {
    const per = Object.values(out.perScenario);
    const sum = (f: (x: (typeof per)[number]) => number): number => per.reduce((a, x) => a + f(x), 0);
    expect(sum((x) => x.games)).toBe(out.games);
    expect(sum((x) => x.rows)).toBe(out.rows.length);
    expect(sum((x) => x.clusters)).toBe(out.clusters);
    expect(sum((x) => x.noWinner)).toBe(out.excluded.noWinner);
    expect(sum((x) => x.finished)).toBe(out.excluded.finished);
    const skips: Record<string, number> = {};
    for (const x of per) for (const [k, n] of Object.entries(x.skipped)) skips[k] = (skips[k] ?? 0) + n;
    expect(skips).toEqual(out.excluded.skipped);
    expect(out.games).toBe(3);
    expect(out.excluded.noWinner).toBe(1);
  });
});

describe('[VAL-004] LIMIT validation', () => {
  it('[VAL-004] accepts a missing or empty value as 0 and a non-negative integer as itself', () => {
    expect(parseLimit(undefined)).toBe(0);
    expect(parseLimit('')).toBe(0);
    expect(parseLimit('0')).toBe(0);
    expect(parseLimit('25')).toBe(25);
  });

  it('[VAL-004] rejects a non-numeric, negative or fractional value with a clear message', () => {
    for (const bad of ['abc', '-1', '1.5', '10x', 'NaN']) {
      expect(() => parseLimit(bad)).toThrow(/LIMIT.*non-negative integer/);
    }
  });
});
