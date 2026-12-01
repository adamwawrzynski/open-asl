import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import { cubeDistance } from '@asl/engine';
import type { Action, Engine, GameState, HexId, SideId } from '@asl/engine';
import { hexDistance } from '../src/heuristic2/plan';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { VALUE_FEATURE_NAMES, scenarioAttacker, valueFeatures } from '../src/search/value';
import {
  ACTION_TYPES,
  CANDIDATE_FEATURE_NAMES,
  CONTEXT_FEATURE_NAMES,
  DECISION_KINDS,
  FEATURE_SCHEMA,
  PHASES,
  candidateFeatures,
  contextFeatures,
} from '../src/imitation';
import { hiddenPiecePosition, positions } from './imitationPositions';
import type { Position } from './imitationPositions';

const cIdx = (name: string): number => CANDIDATE_FEATURE_NAMES.indexOf(name);
const cf = (view: GameState, a: Record<string, unknown>, side: SideId, engine: Engine, extra: Record<string, unknown> = {}): number[] =>
  candidateFeatures(view, { side, decisionId: 'd0', ...a, ...extra } as Action, side, engine).numeric;
const at = (x: number[], name: string): number => x[cIdx(name)]!;

/** Recursively freezes a value (the purity test proves nothing is written). */
function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

describe('[IMD-002] vocabulary and schema', () => {
  it('[IMD-002] FEATURE_SCHEMA is 1 and the name lists have their documented sizes, without duplicates', () => {
    expect(FEATURE_SCHEMA).toBe(1);
    expect(new Set(CANDIDATE_FEATURE_NAMES).size).toBe(CANDIDATE_FEATURE_NAMES.length);
    expect(new Set(CONTEXT_FEATURE_NAMES).size).toBe(CONTEXT_FEATURE_NAMES.length);
    expect(new Set(ACTION_TYPES).size).toBe(ACTION_TYPES.length);
    expect(CONTEXT_FEATURE_NAMES.slice(0, VALUE_FEATURE_NAMES.length)).toEqual([...VALUE_FEATURE_NAMES]);
    expect(CONTEXT_FEATURE_NAMES[VALUE_FEATURE_NAMES.length]).toBe('sideIsScenarioAttacker');
    expect(PHASES).toEqual(['RPh', 'PFPh', 'MPh', 'DFPh', 'AFPh', 'RtPh', 'APh', 'CCPh', 'setup', 'other']);
    expect(CONTEXT_FEATURE_NAMES).toHaveLength(VALUE_FEATURE_NAMES.length + 1 + PHASES.length + DECISION_KINDS.length);
    expect(DECISION_KINDS.at(-1)).toBe('other');
  });

  it('[IMD-002] ACTION_TYPES and DECISION_KINDS equal a static walk of the rule registries of the 14 search scenarios (no game is played)', () => {
    const types = new Set<string>();
    const kinds = new Set<string>();
    for (const id of SEARCH_SCENARIOS) {
      const { engine } = newGame(scenarioById(id)!, 'walk', { los: 'grid' });
      for (const def of engine.ruleset.actions.values()) {
        types.add(def.type);
        for (const k of def.decisionKinds) kinds.add(k);
      }
      for (const k of engine.ruleset.autoResolvers.keys()) kinds.add(k);
    }
    expect(ACTION_TYPES[0]).toBe('other');
    expect(types.has('other')).toBe(false);
    expect(ACTION_TYPES.slice(1)).toEqual([...types].sort());
    expect(DECISION_KINDS.slice(0, -1)).toEqual([...kinds].sort());
  });
});

describe('[IMD-002] shape and finiteness', () => {
  for (const id of ['sk-s7', 'lma-6']) {
    it(`[IMD-002] fixed shape and finiteness: every legal action of 30 positions of ${id}`, async () => {
      const ps = await positions(id, 30);
      expect(ps).toHaveLength(30);
      let actions = 0;
      for (const p of ps) {
        const ctx = contextFeatures(p.view, p.side, p.engine);
        expect(ctx).toHaveLength(CONTEXT_FEATURE_NAMES.length);
        for (const v of ctx) expect(Number.isFinite(v)).toBe(true);
        for (const a of p.legal) {
          const f = candidateFeatures(p.view, a, p.side, p.engine);
          expect(f.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES.length);
          for (const v of f.numeric) expect(Number.isFinite(v)).toBe(true);
          expect(Number.isInteger(f.typeIndex)).toBe(true);
          expect(f.typeIndex).toBeGreaterThanOrEqual(0);
          expect(f.typeIndex).toBeLessThan(ACTION_TYPES.length);
          // the side sees every piece its own actions name
          expect(at(f.numeric, 'unknownPiece')).toBe(0);
          actions++;
        }
      }
      expect(actions).toBeGreaterThan(60);
    }, 120_000);
  }
});

describe('[IMD-002] type index', () => {
  it('[IMD-002] unknown type: an action type that is not in ACTION_TYPES has index 0 and no error is raised', async () => {
    const [p] = await positions('sk-s7', 1);
    const f = candidateFeatures(p!.view, { type: 'no.such.type', side: p!.side, decisionId: 'd0' } as Action, p!.side, p!.engine);
    expect(f.typeIndex).toBe(0);
    expect(f.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES.length);
  }, 60_000);

  it('[IMD-002] a registered type has its position in ACTION_TYPES', async () => {
    const [p] = await positions('sk-s7', 1);
    for (const t of ['endPhase', 'move.step', 'fire']) {
      const f = candidateFeatures(p!.view, { type: t, side: p!.side, decisionId: 'd0' } as Action, p!.side, p!.engine);
      expect(f.typeIndex).toBe(ACTION_TYPES.indexOf(t));
      expect(f.typeIndex).toBeGreaterThan(0);
    }
  }, 60_000);
});

describe('[IMD-002] context', () => {
  it('[IMD-002] acting side: the valueFeatures part is identical for both sides, the flag is 1 and 0, every other entry is equal', async () => {
    for (const [id, n] of [['sk-s7', 10], ['lma-6', 10]] as [string, number][]) {
      const ps = await positions(id, n);
      const p = ps[n - 1]!;
      const sides = scenarioById(id)!.sides.map((s) => s.side);
      const att = scenarioAttacker(scenarioById(id)!);
      const def = sides.find((s) => s !== att)!;
      const a = contextFeatures(p.view, att, p.engine);
      const d = contextFeatures(p.view, def, p.engine);
      const nv = VALUE_FEATURE_NAMES.length;
      expect(a.slice(0, nv)).toEqual(valueFeatures(p.view, att, p.engine));
      expect(a.slice(0, nv)).toEqual(d.slice(0, nv));
      const fi = CONTEXT_FEATURE_NAMES.indexOf('sideIsScenarioAttacker');
      expect(a[fi]).toBe(1);
      expect(d[fi]).toBe(0);
      a.forEach((v, i) => {
        if (i !== fi) expect(v).toBe(d[i]);
      });
    }
  }, 120_000);

  it('[IMD-002] the phase is a one-hot of the view phase (unknown phases and the setup phase included), the decision kind a one-hot of the last decision', async () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state } = newGame(sc, 'ctx', { los: 'grid' });
    const owner = engine.currentDecision(state)!.owner;
    const view = redactState(engine, state, owner);
    const oh = (x: number[], prefix: string): string[] =>
      CONTEXT_FEATURE_NAMES.filter((n, i) => n.startsWith(prefix) && x[i] === 1);
    const x = contextFeatures(view, owner, engine);
    expect(view.phase).toBe('setup');
    expect(oh(x, 'phase:')).toEqual(['phase:setup']);
    expect(oh(x, 'kind:')).toEqual(['kind:' + view.decisions.at(-1)!.kind]);
    expect(oh(contextFeatures({ ...view, phase: 'MPh' }, owner, engine), 'phase:')).toEqual(['phase:MPh']);
    expect(oh(contextFeatures({ ...view, phase: 'XPh' }, owner, engine), 'phase:')).toEqual(['phase:other']);
    const noDecision = { ...view, decisions: [] };
    expect(oh(contextFeatures(noDecision, owner, engine), 'kind:')).toEqual(['kind:other']);
    const strange = { ...view, decisions: [{ ...view.decisions.at(-1)!, kind: 'strangeKind' }] };
    expect(oh(contextFeatures(strange, owner, engine), 'kind:')).toEqual(['kind:other']);
  });
});

/** A piece of `side` on the map in the position, with a neighbour hex one step closer to the nearest target hex of the side and one one step farther. */
function stepCase(ps: Position[]): { p: Position; unit: string; closer: HexId; farther: HexId; from: HexId } {
  for (const p of ps) {
    const env = p.engine.env(p.view);
    const { map, scenario } = statics(env);
    const targets = new Set<HexId>();
    for (const vc of scenario.victory) if ('side' in vc && vc.side === p.side && 'hexes' in vc && vc.hexes) vc.hexes.forEach((h) => targets.add(h));
    if (targets.size === 0) continue;
    const near = (h: HexId): number => Math.min(...[...targets].map((t) => hexDistance(env, h, t)));
    for (const piece of Object.values(p.view.pieces)) {
      if (piece.side !== p.side || piece.loc.kind !== 'hex') continue;
      const from = piece.loc.hex;
      const d0 = near(from);
      if (!Number.isFinite(d0) || d0 < 2) continue;
      const ns = map.neighbors(from).filter((h) => map.hex(h));
      const closer = ns.find((h) => near(h) === d0 - 1);
      const farther = ns.find((h) => near(h) === d0 + 1);
      if (closer && farther) return { p, unit: piece.id, closer, farther, from };
    }
  }
  throw new Error('no position with a unit that can step closer and farther');
}

describe('[IMD-002] candidate numbers', () => {
  it('[IMD-002] progress towards the objective: +1 for a step one hex closer to the nearest target hex, -1 for a step away, 0 for no move', async () => {
    const ps = [...(await positions('sk-s7', 30)), ...(await positions('lma-6', 30))];
    const { p, unit, closer, farther, from } = stepCase(ps);
    const step = (to: string): number[] => cf(p.view, { type: 'rout.step', unit, to }, p.side, p.engine);
    expect(at(step(closer), 'progress')).toBe(1);
    expect(at(step(farther), 'progress')).toBe(-1);
    expect(at(step(from), 'progress')).toBe(0);
    // the distances behind it: the acting unit before the action and the end hex after it
    expect(at(step(closer), 'targetObjDist')).toBe(at(step(closer), 'unitObjDist') - 1);
    expect(at(step(farther), 'targetObjDist')).toBe(at(step(farther), 'unitObjDist') + 1);
    expect(at(step(closer), 'unitObjDist')).toBeGreaterThan(0);
    // an action that does not move has no progress, whatever it targets
    expect(at(cf(p.view, { type: 'fire', decl: { units: [unit], sw: [], target: closer } }, p.side, p.engine), 'progress')).toBe(0);
  }, 180_000);

  it('[IMD-002] progress of a move.step (the acting units come from the moving stack): +1 one hex closer, -1 one hex away, computed from cube distances of the hex ids', async () => {
    const ps = await positions('sk-s7', 1000, { stepCap: 600 });
    let closer = 0;
    let farther = 0;
    let checked = 0;
    for (const p of ps) {
      const ms = p.view.ext['sk1.move'] as { units: string[] } | undefined;
      if (!ms || ms.units.length === 0) continue;
      const env = p.engine.env(p.view);
      const { map, scenario } = statics(env);
      // the hexes named by the side's victory conditions, composite (`all` / `any`) ones included, read straight from the scenario data
      const targets = new Set<HexId>();
      const collect = (vc: { side?: string; hexes?: HexId[]; of?: unknown[] }): void => {
        if (vc.side === p.side && vc.hexes) vc.hexes.forEach((h) => targets.add(h));
        vc.of?.forEach((c) => collect(c as Parameters<typeof collect>[0]));
      };
      scenario.victory.forEach((vc) => collect(vc as Parameters<typeof collect>[0]));
      if (targets.size === 0) continue;
      // independent of the implementation: cube distances of the map's own hexes
      const near = (h: HexId): number => Math.min(...[...targets].map((t) => cubeDistance(map.hex(h)!.cube, map.hex(t)!.cube)));
      const stackHexes = ms.units.map((u) => (p.view.pieces[u]!.loc as { hex: HexId }).hex);
      const before = stackHexes.reduce((sum, h) => sum + near(h), 0) / stackHexes.length;
      for (const a of p.legal) {
        if (a.type !== 'move.step' || typeof a['to'] !== 'string' || !map.hex(a['to'])) continue;
        const f = candidateFeatures(p.view, a, p.side, p.engine).numeric;
        const expected = before - near(a['to']);
        expect(at(f, 'progress')).toBeCloseTo(expected, 9);
        expect(at(f, 'unitObjDist')).toBeCloseTo(before, 9);
        checked++;
        if (expected === 1) closer++;
        if (expected === -1) farther++;
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(closer).toBeGreaterThan(0);
    expect(farther).toBeGreaterThan(0);
  }, 180_000);

  it('[IMD-002] counts, endPhase flag and firepower of the named pieces come from the view and the counter definitions', async () => {
    const ps = await positions('sk-s7', 30);
    const p = ps.find((q) => q.legal.some((a) => a.type === 'fire'))!;
    const env = p.engine.env(p.view);
    const { counters } = statics(env);
    const own = Object.values(p.view.pieces).filter((q) => q.side === p.side && q.loc.kind === 'hex' && (counters[q.defId]?.kind === 'squad' || counters[q.defId]?.kind === 'hs'));
    expect(own.length).toBeGreaterThanOrEqual(2);
    const [u1, u2] = [own[0]!, own[1]!];
    const f = cf(p.view, { type: 'fire', decl: { units: [u1.id, u2.id], sw: [], target: 'zZ99' } }, p.side, p.engine);
    expect(at(f, 'nUnits')).toBe(2);
    expect(at(f, 'nSupportWeapons')).toBe(0);
    const fp = (id: string): number => {
      const d = counters[p.view.pieces[id]!.defId]!;
      return 'fp' in d ? d.fp : 0;
    };
    expect(at(f, 'firepower')).toBe(fp(u1.id) + fp(u2.id));
    expect(at(f, 'firepower')).toBeGreaterThan(0);
    expect(at(f, 'isEndPhase')).toBe(0);
    const swHolders = Object.values(p.view.pieces).filter((q) => q.loc.kind === 'held' && counters[q.defId]?.kind === 'sw');
    if (swHolders.length > 0) {
      const sw = swHolders[0]!;
      const g = cf(p.view, { type: 'fire', decl: { units: [], sw: [sw.id], target: 'zZ99' } }, p.side, p.engine);
      expect(at(g, 'nUnits')).toBe(0);
      expect(at(g, 'nSupportWeapons')).toBe(1);
      expect(at(g, 'firepower')).toBe(fp(sw.id));
    }
    expect(at(cf(p.view, { type: 'endPhase' }, p.side, p.engine), 'isEndPhase')).toBe(1);
    expect(at(cf(p.view, { type: 'defPass' }, p.side, p.engine), 'isEndPhase')).toBe(0);
  }, 120_000);

  it('[IMD-002] target hex: the distance to the nearest target hex, the enemy pieces on the hex and the range from the acting unit', async () => {
    const ps = await positions('sk-s7', 30);
    // a position with an enemy piece on the map and an own piece on the map
    let found = false;
    for (const p of ps) {
      const env = p.engine.env(p.view);
      const { map } = statics(env);
      const enemy = Object.values(p.view.pieces).find((q) => q.side !== p.side && q.loc.kind === 'hex' && map.hex(q.loc.hex));
      const mine = Object.values(p.view.pieces).find((q) => q.side === p.side && q.loc.kind === 'hex' && map.hex(q.loc.hex));
      if (!enemy || !mine || enemy.loc.kind !== 'hex' || mine.loc.kind !== 'hex') continue;
      const hex = enemy.loc.hex;
      const onHex = Object.values(p.view.pieces).filter((q) => q.side !== p.side && q.loc.kind === 'hex' && q.loc.hex === hex && statics(env).counters[q.defId]?.kind !== 'sw').length;
      const f = cf(p.view, { type: 'fire', decl: { units: [mine.id], sw: [], target: hex } }, p.side, p.engine);
      expect(at(f, 'hasTargetHex')).toBe(1);
      expect(at(f, 'enemyOnTarget')).toBe(onHex);
      expect(at(f, 'range')).toBe(hexDistance(env, mine.loc.hex, hex));
      const none = cf(p.view, { type: 'endPhase' }, p.side, p.engine);
      expect(at(none, 'hasTargetHex')).toBe(0);
      expect(at(none, 'targetObjDist')).toBe(0);
      expect(at(none, 'enemyOnTarget')).toBe(0);
      expect(at(none, 'range')).toBe(0);
      found = true;
      break;
    }
    expect(found).toBe(true);
  }, 120_000);

  it('[IMD-002] a side with no target hex has distance, unit distance and progress 0', async () => {
    const [p] = (await positions('sk-s7', 1)) as [Position];
    const env = p.engine.env(p.view);
    const noGoal = { ...p.view };
    const bare = {
      env: (v: GameState) => {
        const e = p.engine.env(v);
        return { ...e, statics: { ...statics(e), scenario: { ...statics(e).scenario, victory: [] } } };
      },
    } as unknown as Engine;
    const unit = Object.values(noGoal.pieces).find((q) => q.side === p.side && q.loc.kind === 'hex')!;
    void env;
    const f = cf(noGoal, { type: 'rout.step', unit: unit.id, to: (unit.loc as { hex: string }).hex }, p.side, bare);
    expect(at(f, 'targetObjDist')).toBe(0);
    expect(at(f, 'unitObjDist')).toBe(0);
    expect(at(f, 'progress')).toBe(0);
  }, 60_000);
});

describe('[IMD-002] hidden piece', () => {
  it('[IMD-002] an action naming a piece that is absent from the view gives 0 for its piece-dependent features and unknownPiece 1', async () => {
    const [p] = await positions('sk-s7', 1);
    const ghost = 'ge.9.9.ge.999.1';
    expect(p!.view.pieces[ghost]).toBeUndefined();
    const f = cf(p!.view, { type: 'move.start', units: [ghost] }, p!.side, p!.engine);
    for (const n of ['nUnits', 'nSupportWeapons', 'unitObjDist', 'progress', 'firepower', 'range']) expect(at(f, n)).toBe(0);
    expect(at(f, 'unknownPiece')).toBe(1);
    const g = cf(p!.view, { type: 'fire', decl: { units: [ghost], sw: [ghost + '.sw1'], target: 'zZ99' } }, p!.side, p!.engine);
    for (const n of ['nUnits', 'nSupportWeapons', 'unitObjDist', 'progress', 'firepower', 'range']) expect(at(g, n)).toBe(0);
    expect(at(g, 'unknownPiece')).toBe(1);
  }, 60_000);

  it('[IMD-002] a piece the redacted view really hides (lma-4, enemy side) is unknown, a piece the view shows is not', () => {
    const { engine, owner, view, hidden } = hiddenPiecePosition();
    expect(view.pieces[hidden]).toBeUndefined();
    const f = cf(view, { type: 'cc.declare', attacks: [{ attackers: [], targets: [hidden] }] }, owner, engine);
    expect(at(f, 'unknownPiece')).toBe(1);
    const own = Object.values(view.pieces).find((q) => q.side === owner)!;
    const g = cf(view, { type: 'move.start', units: [own.id] }, owner, engine);
    expect(at(g, 'unknownPiece')).toBe(0);
  });
});

describe('[IMD-002] purity', () => {
  it('[IMD-002] the same view and action twice, with other calls between, give identical results and the (deep-frozen) view is unchanged', async () => {
    const ps = await positions('sk-s7', 4);
    const [p, q] = [ps[1]!, ps[3]!];
    const before = JSON.stringify(p.view);
    deepFreeze(p.view);
    deepFreeze(q.view);
    const a = p.legal[0]!;
    const c1 = candidateFeatures(p.view, a, p.side, p.engine);
    const x1 = contextFeatures(p.view, p.side, p.engine);
    // other calls in between: another position, another side, another action
    contextFeatures(q.view, q.side, q.engine);
    for (const b of q.legal) candidateFeatures(q.view, b, q.side, q.engine);
    candidateFeatures(p.view, p.legal.at(-1)!, p.side, p.engine);
    const c2 = candidateFeatures(p.view, a, p.side, p.engine);
    const x2 = contextFeatures(p.view, p.side, p.engine);
    expect(c2).toEqual(c1);
    expect(x2).toEqual(x1);
    expect(JSON.stringify(p.view)).toBe(before);
    expect(Object.isFrozen(p.view)).toBe(true);
    // the result is a fresh array each time: changing it never changes the next call
    c1.numeric[0] = 12345;
    x1[0] = 12345;
    expect(candidateFeatures(p.view, a, p.side, p.engine)).toEqual(c2);
    expect(contextFeatures(p.view, p.side, p.engine)).toEqual(x2);
  }, 60_000);
});
