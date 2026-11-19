import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, revealedLength, secretLengthParams } from '@asl/rules';
import type { SideId } from '@asl/engine';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { playerTurnExists, stopThreshold, turnBudget, vetoPenalty } from '../src/heuristic2/turns';
import type { TurnBudget } from '../src/heuristic2/turns';
import { buildGoalTree } from '../src/heuristic2/vc';
import type { Goal, GoalTree } from '../src/heuristic2/vc';
import { passBot } from '../src';
import { advanceUntil, playMatch } from './harness';

describe('playerTurnExists', () => {
  const half = { turns: 6, halfFinalTurn: true, firstSide: 'ge' };
  it('mirrors the engine: no turn past the end, and no second Player Turn of a half final turn', () => {
    expect(playerTurnExists(6, 'ge', half)).toBe(true);
    expect(playerTurnExists(6, 'am', half)).toBe(false);
    expect(playerTurnExists(7, 'ge', half)).toBe(false);
    expect(playerTurnExists(6, 'am', { turns: 6, halfFinalTurn: false, firstSide: 'ge' })).toBe(true);
    expect(playerTurnExists(1, 'am', half)).toBe(true);
  });
});

describe('turnBudget', () => {
  it.each(['sk-s7', 'demo-crossroads'])('matches the engine on %s (pass vs pass, both sides)', async (id) => {
    const sc = scenarioById(id)!;
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    for (const side of sc.sides.map((s) => s.side)) {
      const seen: { turn: number; budget: TurnBudget }[] = [];
      const m = await playMatch({
        scenario: sc,
        seed: 'd0',
        bots: Object.fromEntries(sc.sides.map((s) => [s.side, passBot])),
        onDecision: (ev) => {
          const v = ev.view;
          if (ev.side !== side || v.attacker !== side || v.phase !== 'RPh' || seen.some((x) => x.turn === v.turn)) return;
          seen.push({ turn: v.turn, budget: turnBudget(engine.env(v), side, DEFAULT_PARAMS2) });
        },
      });
      expect(m.capped).toBe(false);
      expect(seen.length).toBeGreaterThan(0);
      seen.forEach((x, i) => {
        expect(x.budget.ownMphLeft, `${id} ${side} turn ${x.turn}`).toBe(seen.length - i);
        expect(x.budget.lastOwnTurn).toBe(i === seen.length - 1);
        expect(x.budget.turn).toBe(x.turn);
        expect(x.budget.secretLength).toBe(false);
      });
    }
  }, 120_000);

  it('counts the current Player Turn only while its MPh is ahead, and the opponent-first turn by seat', async () => {
    const sc = scenarioById('sk-s7')!;
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    const first = sc.firstSide;
    const second = sc.sides.map((s) => s.side).find((s) => s !== first)!;
    const at = async (phase: string, attacker: SideId) => {
      const r = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn === 2 && s.phase === phase && s.attacker === attacker });
      return r.state;
    };
    const mph = await at('MPh', first);
    const dfph = await at('DFPh', first);
    const secondRph = await at('RPh', second);
    const n = (s: typeof mph, side: SideId) => turnBudget(engine.env(s), side, DEFAULT_PARAMS2).ownMphLeft;
    const total = sc.turns - 1; // own turns of the first side from turn 2 on (it plays every turn)
    expect(n(mph, first)).toBe(total);
    expect(n(dfph, first)).toBe(total - 1);
    expect(n(secondRph, first)).toBe(total - 1);
    expect(n(secondRph, second)).toBe(n(mph, second));
    expect(n(mph, second)).toBe(sc.halfFinalTurn ? total - 1 : total);
  }, 120_000);

  it('sk-s36: the length is hidden from ge (turns - 1) and known to ru', async () => {
    const sc = scenarioById('sk-s36')!;
    const { engine, state } = await advanceUntil({
      scenario: sc,
      seed: 'd0',
      until: (s) => {
        const st = s.ext['ssr.length'] as { option?: number; revealed: boolean } | undefined;
        return !!st && st.option !== undefined && !st.revealed;
      },
    });
    const geEnv = engine.env(redactState(engine, state, 'ge'));
    const ruEnv = engine.env(redactState(engine, state, 'ru'));
    expect(secretLengthParams(geEnv)).not.toBeNull();
    expect(revealedLength(geEnv)).toBeNull();
    const ge = turnBudget(geEnv, 'ge', DEFAULT_PARAMS2);
    const ge0 = turnBudget(geEnv, 'ge', { ...DEFAULT_PARAMS2, pSecretLengthMargin: 0 });
    expect(ge.secretLength).toBe(true);
    expect(ge.ownMphLeft).toBe(ge0.ownMphLeft - 1);
    const ru = turnBudget(ruEnv, 'ru', DEFAULT_PARAMS2);
    expect(ru.secretLength).toBe(false);
    // ru recorded its choice and plans on it, with no margin.
    expect(ru.ownMphLeft).toBe(turnBudget(ruEnv, 'ru', { ...DEFAULT_PARAMS2, pSecretLengthMargin: 5 }).ownMphLeft);
  }, 120_000);

  it('uses the scenario length when no length is secret', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const { engine, state } = newGame(sc, 'd0', { los: 'grid' });
    const b = turnBudget(engine.env(state), sc.firstSide, DEFAULT_PARAMS2);
    expect(b.secretLength).toBe(false);
    expect(b.turn).toBe(1);
    expect(b.ownMphLeft).toBe(sc.turns);
  });
});

describe('vetoPenalty', () => {
  it('is 0 at the start of sk-s7 (no losses)', async () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.attacker === 'am' && s.phase === 'RPh' });
    const tree = buildGoalTree(engine.env(redactState(engine, state, 'am')), 'am');
    expect(tree.vetoes).toHaveLength(1);
    expect(vetoPenalty(tree, DEFAULT_PARAMS2)).toBeCloseTo(0.5 * (1 - 1));
  });

  const veto = (vcKind: string, margin: number): Goal => ({
    id: vcKind,
    vcKind,
    verb: 'veto',
    side: 'am',
    achieved: true,
    immediate: false,
    current: 0,
    required: null,
    progress: 1,
    targets: [],
    children: [],
    veto: { current: 0, limit: 1, margin },
  });
  const treeWith = (...vetoes: Goal[]): GoalTree => ({ side: 'am', offensive: true, roots: [], vetoes });

  it('weights a cvpBelow veto by wVetoRisk and a loss ratio by wLossRatio', () => {
    expect(vetoPenalty(treeWith(veto('cvpBelow', 0.25)), DEFAULT_PARAMS2)).toBeCloseTo(0.375);
    expect(vetoPenalty(treeWith(veto('fewerLosses', 0.25), veto('fewerMmcLost', 0.5)), { ...DEFAULT_PARAMS2, wLossRatio: 1 })).toBeCloseTo(0.75 + 0.5);
    expect(vetoPenalty(treeWith(), DEFAULT_PARAMS2)).toBe(0);
  });
});

describe('stopThreshold', () => {
  const budget = (ownMphLeft: number): TurnBudget => ({ turn: 1, ownMphLeft, lastOwnTurn: ownMphLeft <= 1, secretLength: false });
  it('is infinite when the last turns have come', () => {
    expect(stopThreshold(budget(1), 0, 0, DEFAULT_PARAMS2)).toBe(Infinity);
    expect(stopThreshold(budget(1.5), 0, 0, DEFAULT_PARAMS2)).toBe(Infinity);
  });
  it('rises as slack shrinks and falls with the veto penalty', () => {
    expect(stopThreshold(budget(4), 4, 0, DEFAULT_PARAMS2)).toBeCloseTo(2);
    expect(stopThreshold(budget(4), 0, 0, DEFAULT_PARAMS2)).toBeCloseTo(6);
    expect(stopThreshold(budget(4), 0, 1, DEFAULT_PARAMS2)).toBeCloseTo(3);
  });
});
