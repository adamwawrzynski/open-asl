/**
 * [FIX-001] `fixVehicleInTarget`: a vehicle alone in a Control target hex must not make that hex useless to the infantry.
 * Position: lma-4 (the Allies must Control buildings I3 and H7; H7 is the one-hex building uH7 where a Cromwell stands alone
 * from Turn 2 in the records of M1-vspass-failures.md), built from the am Turn 1 MPh state by moving pieces.
 */
import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { GameState, HexId } from '@asl/engine';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { goalsOf, sceneOf } from '../src/heuristic2/move';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { buildTurnPlan } from '../src/heuristic2/plan';
import { advanceUntil } from './harness';

const TARGET: HexId = 'uH7';

/**
 * The goal hexes (`goalsOf`) of the am infantry stacks outside the target, with a tank in `TARGET` (and a squad too when
 * `infantryInTarget`), for `fixVehicleInTarget` = `flag`.
 */
async function goalHexesOfInfantry(flag: 0 | 1, infantryInTarget: boolean): Promise<Set<HexId>> {
  const sc = scenarioById('lma-4')!;
  const { engine, state } = await advanceUntil({
    scenario: sc,
    seed: 'd0',
    until: (s) => s.phase === 'MPh' && s.attacker === 'am' && s.turn === 1,
  });
  const counters = statics(engine.env(state)).counters;
  const mine = Object.values(state.pieces)
    .filter((p) => p.side === 'am' && p.loc.kind === 'hex')
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const tank = mine.find((p) => counters[p.defId]?.kind === 'vehicle')!;
  const squad = mine.find((p) => counters[p.defId]?.kind === 'squad')!;
  const pieces: GameState['pieces'] = { ...state.pieces, [tank.id]: { ...tank, loc: { kind: 'hex', hex: TARGET } } };
  if (infantryInTarget) pieces[squad.id] = { ...squad, loc: { kind: 'hex', hex: TARGET } };
  const s: GameState = { ...state, pieces };
  const view = redactState(engine, s, 'am');
  const ctx: H2Context = {
    env: engine.env(view),
    view,
    side: 'am',
    legal: engine.legalActions(s, 'am'),
    rand: () => 0,
    p: { ...DEFAULT_PARAMS2, fixVehicleInTarget: flag },
    mem: newMemory(),
    init: { scenario: sc, side: 'am', engine, seed: 'd0' },
    hooks: {},
  };
  // No enemy is visible in the target (the Germans are hidden) and the tank (or the tank and a squad) stands in it.
  expect(sceneOf(ctx).enemyAt.has(TARGET)).toBe(false);
  const plan = buildTurnPlan(ctx);
  // On Turn 1 the infantry is still in RESERVE behind the tanks; the question is which hexes it would walk to once it is
  // MANEUVER (its goal leaf is the Control leaf either way), so the infantry stacks are put on MANEUVER here.
  const infantry = plan.assignments.filter((a) => a.stack.vehicle === null && a.stack.hex !== TARGET && a.goalId !== null);
  expect(infantry.length).toBeGreaterThan(0);
  const goals = new Set<HexId>();
  for (const a of infantry) for (const h of goalsOf(ctx, plan, { ...a, role: 'maneuver' }, sceneOf(ctx))) goals.add(h);
  return goals;
}

describe('[FIX-001] a vehicle in a Control target hex', () => {
  it('[FIX-001] tank alone, no visible enemy: the hex stays a goal hex of the infantry with the flag 1, and is dropped with 0', async () => {
    expect((await goalHexesOfInfantry(0, false)).has(TARGET)).toBe(false);
    expect((await goalHexesOfInfantry(1, false)).has(TARGET)).toBe(true);
  }, 120_000);

  it('[FIX-001] an own personnel unit stands in the hex next to the tank: it is held under both values', async () => {
    expect((await goalHexesOfInfantry(0, true)).has(TARGET)).toBe(false);
    expect((await goalHexesOfInfantry(1, true)).has(TARGET)).toBe(false);
  }, 120_000);
});
