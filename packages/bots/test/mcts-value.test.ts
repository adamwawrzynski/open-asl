import { describe, expect, it, vi } from 'vitest';
import { scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { Action, GameState, SideId } from '@asl/engine';
import { heuristic2Bot, loadValueModel, evaluateLearned, rngFor } from '../src';
import type { BotChoose, BotInit } from '../src';
import { evaluate } from '../src/search/eval';
import { simEngineFor, simulateRollout } from '../src/search/sim';
import type { RolloutSpec } from '../src/search/sim';
import { advanceUntil } from './harness';
import { modelJson } from './valueModelFixture';

const sk7 = scenarioById('sk-s7')!;
const sides = sk7.sides.map((s) => s.side);
const attacker = sk7.firstSide;
const defender = sides.find((s) => s !== attacker)!;

interface Position {
  init: BotInit;
  view: GameState;
  legal: Action[];
}

/** The first decision of an own Player Turn of `seat` from Player Turn `turn` on, in sk-s7, as the seat's view. */
async function position(seat: SideId, turn: number): Promise<Position> {
  const seed = 'mv-pos';
  const { engine, state } = await advanceUntil({
    scenario: sk7,
    seed,
    bots: { [attacker]: heuristic2Bot, [defender]: heuristic2Bot },
    until: (s) => s.attacker === seat && s.turn >= turn,
  });
  expect(engine.currentDecision(state)!.owner).toBe(seat);
  return { init: { scenario: sk7, side: seat, engine, seed }, view: redactState(engine, state, seat), legal: engine.legalActions(state, seat) };
}

const rolloutSpec = (p: Position, over: Partial<RolloutSpec> = {}): RolloutSpec => ({
  init: p.init,
  view: p.view,
  base: {},
  preset: {},
  opponentTurns: 1,
  searchIndex: 0,
  rolloutIndex: 0,
  ...over,
});

/** A loaded model whose bias makes the attacker's probability different from 0.5 (so its value is not 0). */
const biased = loadValueModel(modelJson({ bias: 1.5 }));

describe('rollout valuation function (VAL-006)', () => {
  it('[VAL-006] a rollout with a valueFn values its final position with it, for the seat', async () => {
    const p = await position(attacker, 2);
    const seen: { view: GameState; side: SideId }[] = [];
    const valueFn = vi.fn((view: GameState, side: SideId) => {
      seen.push({ view, side });
      return 0.37;
    });
    const r = await simulateRollout(rolloutSpec(p, { valueFn }), { sliceMs: 0 });
    expect(r.value).toBe(0.37);
    expect(valueFn).toHaveBeenCalledTimes(1);
    expect(seen[0]!.view).toBe(r.final);
    expect(seen[0]!.side).toBe(attacker);
    expect(valueFn.mock.calls[0]![2]).toBe(simEngineFor(p.init.engine));
  }, 60_000);

  it('[VAL-006] a valueFn of evaluateLearned gives the learned value of the final position, not evaluate', async () => {
    const p = await position(attacker, 2);
    const valueFn = (view: GameState, side: SideId, engine: Parameters<typeof evaluate>[2]): number => evaluateLearned(view, side, engine, biased);
    const learned = await simulateRollout(rolloutSpec(p, { valueFn }), { sliceMs: 0 });
    const plain = await simulateRollout(rolloutSpec(p), { sliceMs: 0 });
    const engine = simEngineFor(p.init.engine);
    expect(learned.value).toBe(evaluateLearned(learned.final, attacker, engine, biased));
    expect(learned.value).not.toBe(0);
    expect(plain.value).toBe(evaluate(plain.final, attacker, engine));
    expect(learned.value).not.toBe(plain.value);
    // The play is the same: the valuation is the only difference.
    expect(learned.final).toEqual(plain.final);
  }, 60_000);

  it('[VAL-006] without a valueFn the rollout values with evaluate, as in R3', async () => {
    const p = await position(defender, 2);
    const r = await simulateRollout(rolloutSpec(p), { sliceMs: 0 });
    expect(r.value).toBe(evaluate(r.final, defender, simEngineFor(p.init.engine)));
  }, 60_000);
});

// Silence unused helpers until the bot tests below use them.
void rngFor;
export type { BotChoose };
