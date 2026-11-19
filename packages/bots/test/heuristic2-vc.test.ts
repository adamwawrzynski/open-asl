import { describe, expect, it } from 'vitest';
import { PLAYABLE_SCENARIOS, newGame, scenarioById, scenariosOfRuleset } from '@asl/content';
import { observeVictory, redactState, statics, UNKNOWN_DEF_ID } from '@asl/rules';
import type { ScenarioDef, VictoryCondition } from '@asl/rules';
import type { SideId } from '@asl/engine';
import { HANDLED_VC_KINDS, VERB_OF_KIND, buildGoalTree, selectActive } from '../src/heuristic2/vc';
import type { Goal, GoalTree } from '../src/heuristic2/vc';
import { advanceUntil } from './harness';

/** The view of `side` with every piece of the other side turned into a "?" stand-in (an all-concealed defence). */
async function concealedTree(id: string, side: SideId) {
  const sc = scenarioById(id)!;
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.attacker === side && (s.phase === 'RPh' || s.phase === 'PFPh') });
  const view = structuredClone(redactState(engine, state, side));
  for (const p of Object.values(view.pieces)) if (p.side !== side && p.loc.kind === 'hex') p.defId = UNKNOWN_DEF_ID;
  const env = engine.env(view);
  return { env, tree: buildGoalTree(env, side) };
}

/** The goal tree of `side` on its redacted view at its first RPh/PFPh (pass bots up to there). */
async function treeAt(id: string, side: SideId, scenario: ScenarioDef = scenarioById(id)!) {
  const { engine, state } = await advanceUntil({
    scenario,
    seed: 'd0',
    until: (s) => s.attacker === side && (s.phase === 'RPh' || s.phase === 'PFPh'),
  });
  const env = engine.env(redactState(engine, state, side));
  return { sc: scenario, env, tree: buildGoalTree(env, side) };
}

const verbs = (gs: Goal[]) => gs.map((g) => g.verb);

/** A synthetic goal for `selectActive`. */
function goal(id: string, verb: Goal['verb'], children: Goal[] = [], achieved = false): Goal {
  return { id, vcKind: verb, verb, side: 'x', achieved, immediate: false, current: 0, required: null, progress: 0, targets: [], children };
}
const treeOf = (...roots: Goal[]): GoalTree => ({ side: 'x', offensive: roots.length > 0, roots, vetoes: [] });
const costs = (m: Record<string, number>) => (g: Goal) => m[g.id] ?? Infinity;

function kindsOf(vcs: VictoryCondition[], out = new Set<string>()): Set<string> {
  for (const v of vcs) {
    out.add(v.kind);
    if (v.kind === 'all' || v.kind === 'any') kindsOf(v.of, out);
  }
  return out;
}

describe('goal tree: sk-s7', () => {
  it('am: all(veto, any(control, clear)) with the card thresholds', async () => {
    const { sc, tree } = await treeAt('sk-s7', 'am');
    const card = sc.victory.find((v) => v.side === 'am')!;
    if (card.kind !== 'all') throw new Error('sk-s7 card changed');
    const cvp = card.of.find((c) => c.kind === 'cvpBelow');
    const any = card.of.find((c) => c.kind === 'any');
    const ctl = any && any.kind === 'any' ? any.of.find((c) => c.kind === 'controlHexes') : undefined;
    if (cvp?.kind !== 'cvpBelow' || ctl?.kind !== 'controlHexes') throw new Error('sk-s7 card changed');
    expect(tree.offensive).toBe(true);
    expect(tree.roots).toHaveLength(1);
    const root = tree.roots[0]!;
    expect(root.verb).toBe('all');
    expect(verbs(root.children)).toEqual(['veto', 'any']);
    expect(verbs(root.children[1]!.children)).toEqual(['control', 'clear']);
    expect(root.children[1]!.children[0]!.required).toBe(ctl.atLeast);
    expect(root.children[1]!.children[0]!.required).toBe(15);
    expect(tree.vetoes).toHaveLength(1);
    expect(tree.vetoes[0]!.vcKind).toBe('cvpBelow');
    expect(tree.vetoes[0]!.veto!.limit).toBe(cvp.cvp);
    expect(tree.vetoes[0]!.veto!.margin).toBe(1);
  });

  it('ge: no conditions of its own', async () => {
    const { tree } = await treeAt('sk-s7', 'ge');
    expect(tree.offensive).toBe(false);
    expect(tree.roots).toEqual([]);
    expect(tree.vetoes).toEqual([]);
  });

  it('clear goals have one target per hex of a visible holder', async () => {
    const { tree } = await treeAt('sk-s7', 'am');
    const clear = tree.roots[0]!.children[1]!.children[1]!;
    expect(clear.targets.length).toBeGreaterThan(0);
    for (const t of clear.targets) expect(t.hexes).toHaveLength(1);
    expect(new Set(clear.targets.map((t) => t.hexes[0])).size).toBe(clear.targets.length);
  });
});

describe('goal tree: one case per remaining kind', () => {
  it('sk-s8 am: exitForce with exit hexes on the exit rule', async () => {
    const { sc, env, tree } = await treeAt('sk-s8', 'am');
    const { map } = statics(env);
    const root = tree.roots[0]!;
    expect(root.verb).toBe('exit');
    expect(root.exit!.hexes.length).toBeGreaterThan(0);
    const allowed = new Set<string>();
    for (const e of (sc.exits ?? []).filter((x) => x.side === 'am')) {
      for (const h of e.hexes ?? []) allowed.add(map.hex(h)?.id ?? h);
      if (e.edge && !e.hexes?.length) for (const h of map.edge(e.edge)) allowed.add(h);
    }
    for (const h of root.exit!.hexes) {
      expect(map.hex(h)).toBeDefined();
      expect(allowed.has(h)).toBe(true);
    }
  });

  it('sk-s17 br: presence', async () => {
    expect((await treeAt('sk-s17', 'br')).tree.roots[0]!.verb).toBe('presence');
  });

  it('sk-s18 ge: control with one target per building', async () => {
    const { sc, tree } = await treeAt('sk-s18', 'ge');
    const card = sc.victory.find((v) => v.side === 'ge')!;
    if (card.kind !== 'controlBuildings') throw new Error('sk-s18 card changed');
    const root = tree.roots[0]!;
    expect(root.verb).toBe('control');
    expect(root.targets).toHaveLength(card.buildings.length);
  });

  it('sk-s30 am: immediate exit needing 6 VP of armour', async () => {
    const { env, tree } = await treeAt('sk-s30', 'am');
    const root = tree.roots[0]!;
    expect(root.verb).toBe('exit');
    expect(root.immediate).toBe(true);
    expect(root.exit!.afvVpRequired).toBe(6);
    expect(root.exit!.afvVpCurrent).toBe(0);
    expect(root.exit!.hexes.every((h) => !!statics(env).map.hex(h))).toBe(true);
  });

  it('sk-s31 it: top-level OR of control (immediate) and losFp', async () => {
    const { tree } = await treeAt('sk-s31', 'it');
    expect(verbs(tree.roots)).toEqual(['control', 'losFp']);
    expect(tree.roots[0]!.immediate).toBe(true);
  });

  it('sk-s32 ge: guns or vpTally', async () => {
    expect(verbs((await treeAt('sk-s32', 'ge')).tree.roots)).toEqual(['guns', 'vpTally']);
  });

  it('lma-5 am: all(together, veto)', async () => {
    const { tree } = await treeAt('lma-5', 'am');
    expect(tree.roots[0]!.verb).toBe('all');
    expect(verbs(tree.roots[0]!.children)).toEqual(['together', 'veto']);
    expect(tree.vetoes[0]!.vcKind).toBe('fewerMmcLost');
  });

  it('lma-6 br: clear', async () => {
    expect((await treeAt('lma-6', 'br')).tree.roots[0]!.verb).toBe('clear');
  });

  it('lma-7 br: all(clear, clear, veto)', async () => {
    const { tree } = await treeAt('lma-7', 'br');
    expect(tree.roots[0]!.verb).toBe('all');
    expect(verbs(tree.roots[0]!.children)).toEqual(['clear', 'clear', 'veto']);
    expect(tree.vetoes[0]!.vcKind).toBe('fewerLosses');
  });

  it('demo-armor am: afv without targets', async () => {
    const root = (await treeAt('demo-armor', 'am')).tree.roots[0]!;
    expect(root.verb).toBe('afv');
    expect(root.targets).toHaveLength(0);
  });

  it('demo-crossroads am: control', async () => {
    expect((await treeAt('demo-crossroads', 'am')).tree.roots[0]!.verb).toBe('control');
  });

  it('progress of an all is the minimum and of an any the maximum of its children', async () => {
    const { tree } = await treeAt('sk-s7', 'am');
    const root = tree.roots[0]!;
    const any = root.children[1]!;
    expect(any.progress).toBe(Math.max(...any.children.map((c) => c.progress)));
    expect(root.progress).toBe(Math.min(...root.children.filter((c) => c.verb !== 'veto').map((c) => c.progress)));
    for (const g of [root, ...root.children, ...any.children]) {
      expect(g.progress).toBeGreaterThanOrEqual(0);
      expect(g.progress).toBeLessThanOrEqual(1);
    }
  });
});

describe('kind coverage', () => {
  it('the starter-kit scenarios use exactly the handled kinds, none of them a fallback', () => {
    const scs = scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS);
    expect(scs).toHaveLength(27);
    const kinds = new Set<string>();
    for (const sc of scs) kindsOf(sc.victory, kinds);
    expect(HANDLED_VC_KINDS).toHaveLength(17);
    expect(kinds).toEqual(new Set(HANDLED_VC_KINDS));
    for (const k of HANDLED_VC_KINDS) {
      expect(VERB_OF_KIND[k]).toBeDefined();
      expect(VERB_OF_KIND[k]).not.toBe('fallback');
    }
  });

  it('every starter-kit scenario builds a tree for both sides: no fallback, every progress in [0, 1]', () => {
    const walk = (g: Goal, where: string) => {
      expect(g.progress, where).toBeGreaterThanOrEqual(0);
      expect(g.progress, where).toBeLessThanOrEqual(1);
      expect(Number.isFinite(g.current), where).toBe(true);
      expect(g.verb, where).not.toBe('fallback');
      g.children.forEach((c) => walk(c, `${where}/${c.id}`));
    };
    for (const sc of scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS)) {
      const { engine, state } = newGame(sc, 'd0', { los: 'grid' });
      for (const s of sc.sides) {
        const tree = buildGoalTree(engine.env(redactState(engine, state, s.side)), s.side);
        tree.roots.forEach((r) => walk(r, `${sc.id} ${s.side} ${r.id}`));
      }
    }
  });

  it.each([
    ['eliminateCvp', 'killCvp', { kind: 'eliminateCvp', side: 'am', cvp: 12 }],
    ['mobileAfv', 'afv', { kind: 'mobileAfv', side: 'am', atLeast: 1 }],
    ['occupyGunHexes', 'control', { kind: 'occupyGunHexes', side: 'am', of: 'ge' }],
    ['squadEquivalentsIn', 'presence', { kind: 'squadEquivalentsIn', side: 'am', hexes: ['yD5', 'yD6'], atLeast: 3 }],
  ] as const)('maps the kind %s (not in the arena set) to %s', async (kind, verb, vc) => {
    const base = scenarioById('sk-s7')!;
    const sc: ScenarioDef = { ...base, victory: [vc as unknown as VictoryCondition] };
    const { tree } = await treeAt('sk-s7', 'am', sc);
    const root = tree.roots[0]!;
    expect(root.vcKind).toBe(kind);
    expect(root.verb).toBe(verb);
    expect(root.progress).toBeGreaterThanOrEqual(0);
    expect(root.progress).toBeLessThanOrEqual(1);
  });
});

describe('hidden and over-broad targets', () => {
  it('an area defended only by "?" stand-ins stays an open clear goal (noGoodOrderEnemyIn)', async () => {
    const { env, tree } = await concealedTree('sk-s7', 'am');
    // The rules never count a stand-in as a holder: on this view they read the area as clear.
    const rulesAny = observeVictory(env)[0]!.children[1]!;
    expect(rulesAny.children[1]!.achieved).toBe(true);
    const root = tree.roots[0]!;
    const clear = root.children[1]!.children[1]!;
    expect(clear.achieved).toBe(false);
    expect(clear.progress).toBeLessThan(1);
    expect(clear.targets.length).toBeGreaterThan(0);
    expect(root.children[1]!.achieved).toBe(false);
    expect(root.achieved).toBe(false);
    const r = selectActive(tree, (g) => (g.verb === 'control' ? 10 : 4), new Set(), 0.2);
    expect(r.leaves.map((g) => g.id)).toEqual(['0.1.1']);
  });

  it('areas held only by "?" stand-ins are not clear (clearAreas)', async () => {
    const { tree } = await concealedTree('lma-7', 'br');
    const clears = tree.roots[0]!.children.filter((c) => c.verb === 'clear');
    expect(clears).toHaveLength(2);
    for (const c of clears) {
      expect(c.achieved).toBe(false);
      expect(c.progress).toBeLessThan(1);
      expect(c.targets.length).toBeGreaterThan(0);
    }
  });

  it('lma-5 forcesInBuilding has exactly one target, the building with the most groups', async () => {
    const { env, tree } = await treeAt('lma-5', 'am');
    const together = tree.roots[0]!.children[0]!;
    expect(together.verb).toBe('together');
    expect(together.targets).toHaveLength(1);
    const all = observeVictory(env)[0]!.children[0]!.targets;
    expect(all.length).toBeGreaterThan(1);
    expect(together.targets[0]!.value).toBe(Math.max(...all.map((t) => t.value)));
  });

  it('a guns goal with no known qualifying Gun has no requirement and no progress (sk-s32 ge)', async () => {
    const { tree } = await treeAt('sk-s32', 'ge');
    const guns = tree.roots[0]!;
    expect(guns.verb).toBe('guns');
    expect(guns.targets).toHaveLength(0);
    expect(guns.required).toBeNull();
    expect(guns.progress).toBe(0);
  });
});

describe('soft vetoes', () => {
  it('a violated veto does not cap the progress of its all', async () => {
    const base = scenarioById('sk-s7')!;
    const hexes = (base.victory.find((v) => v.kind === 'all') as Extract<VictoryCondition, { kind: 'all' }>).of.flatMap((c) => (c.kind === 'any' ? c.of : [])).find((c) => c.kind === 'controlHexes') as Extract<VictoryCondition, { kind: 'controlHexes' }>;
    const sc: ScenarioDef = { ...base, victory: [{ kind: 'all', side: 'am', of: [{ kind: 'cvpBelow', side: 'am', cvp: 0 }, hexes] }] };
    const { tree } = await treeAt('sk-s7', 'am', sc);
    const root = tree.roots[0]!;
    expect(tree.vetoes[0]!.achieved).toBe(false);
    expect(tree.vetoes[0]!.veto!.margin).toBe(0);
    expect(root.progress).toBe(root.children[1]!.progress);
    expect(root.achieved).toBe(false);
  });

  it('a loss ratio at 0:0 has full margin', async () => {
    const { tree } = await treeAt('lma-7', 'br');
    expect(tree.vetoes[0]!.veto).toEqual({ current: 0, limit: 0, margin: 1 });
  });
});

describe('custom falls back', () => {
  it('a custom condition becomes a fallback root without throwing', async () => {
    const base = scenarioById('sk-s7')!;
    const sc: ScenarioDef = { ...base, victory: [{ kind: 'custom', side: 'am', module: 'nothing' }] };
    const { tree } = await treeAt('sk-s7', 'am', sc);
    expect(tree.offensive).toBe(true);
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]!.verb).toBe('fallback');
    expect(tree.roots[0]!.vcKind).toBe('custom');
    expect(tree.vetoes).toEqual([]);
  });

  it('a custom child keeps the rest of an all/any tree', async () => {
    const base = scenarioById('sk-s7')!;
    const sc: ScenarioDef = {
      ...base,
      victory: [{ kind: 'all', side: 'am', of: [{ kind: 'custom', side: 'am', module: 'nothing' }, { kind: 'cvpBelow', side: 'am', cvp: 9 }] }],
    };
    const { tree } = await treeAt('sk-s7', 'am', sc);
    expect(verbs(tree.roots[0]!.children)).toEqual(['fallback', 'veto']);
    expect(tree.vetoes).toHaveLength(1);
  });
});

describe('selectActive', () => {
  const any = () => treeOf(goal('r', 'any', [goal('A', 'control'), goal('B', 'control')]));
  const choose = (t: GoalTree, c: Record<string, number>, prev: string[] = [], margin = 0.2) => selectActive(t, costs(c), new Set(prev), margin);

  it('takes the cheapest child', () => {
    const t = treeOf(goal('A', 'control'), goal('B', 'control'));
    expect(choose(t, { A: 5, B: 3 }).chosen).toContain('B');
    expect(choose(t, { A: 5, B: 3 }).leaves.map((g) => g.id)).toEqual(['B']);
  });

  it('keeps the previous child unless the best is better by the margin', () => {
    const t = treeOf(goal('A', 'control'), goal('B', 'control'));
    expect(choose(t, { A: 3.5, B: 3 }, ['A']).chosen).toEqual(['A']);
    expect(choose(t, { A: 5, B: 3 }, ['A']).chosen).toEqual(['B']);
    expect(choose(t, { A: Infinity, B: 3 }, ['A']).chosen).toEqual(['B']);
  });

  it('takes the first child when every cost is infinite', () => {
    const t = treeOf(goal('A', 'control'), goal('B', 'control'));
    expect(choose(t, {}).chosen).toEqual(['A']);
  });

  it('applies to an any below the root and records the chosen ids', () => {
    const r = choose(any(), { r: 1, A: 5, B: 3 });
    expect(r.chosen).toEqual(['r', 'B']);
    expect(r.leaves.map((g) => g.id)).toEqual(['B']);
    expect(choose(any(), { r: 1, A: 3.5, B: 3 }, ['r', 'A']).chosen).toEqual(['r', 'A']);
  });

  it('an all keeps every non-veto child; leaves are open, non-composite, non-veto goals', () => {
    const t = treeOf(goal('r', 'all', [goal('v', 'veto'), goal('c', 'control'), goal('d', 'clear', [], true)]));
    const r = choose(t, {});
    expect(r.leaves.map((g) => g.id)).toEqual(['c']);
    expect(r.chosen).toEqual(['r']);
  });

  it('an empty tree chooses nothing', () => {
    expect(choose(treeOf(), {})).toEqual({ chosen: [], leaves: [] });
  });

  it('works on a real tree (sk-s7 am): the any picks one branch and the veto is no leaf', async () => {
    const { tree } = await treeAt('sk-s7', 'am');
    const r = selectActive(tree, (g) => (g.verb === 'control' ? 10 : 4), new Set(), 0.2);
    expect(r.leaves.map((g) => g.verb)).toEqual(['clear']);
    expect(r.chosen).toEqual(['0', '0.1.1']);
  });
});
