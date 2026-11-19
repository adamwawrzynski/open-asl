import { describe, expect, it } from 'vitest';
import { PLAYABLE_SCENARIOS, newGame, scenarioById, scenariosOfRuleset } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { ScenarioDef, VictoryCondition } from '@asl/rules';
import type { SideId } from '@asl/engine';
import { HANDLED_VC_KINDS, VERB_OF_KIND, buildGoalTree, selectActive } from '../src/heuristic2/vc';
import type { Goal, GoalTree } from '../src/heuristic2/vc';
import { advanceUntil } from './harness';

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
  return { id, vcKind: verb, verb, side: 'x', achieved, immediate: false, current: 0, required: null, progress: 0, targets: [], children, };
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
    expect(root.progress).toBe(Math.min(...root.children.map((c) => c.progress)));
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

  it('every starter-kit scenario builds a tree for both sides without throwing', () => {
    for (const sc of scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS)) {
      const { engine, state } = newGame(sc, 'd0', { los: 'grid' });
      for (const s of sc.sides) {
        const tree = buildGoalTree(engine.env(redactState(engine, state, s.side)), s.side);
        for (const r of tree.roots) expect(r.verb).not.toBe('fallback');
      }
    }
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
