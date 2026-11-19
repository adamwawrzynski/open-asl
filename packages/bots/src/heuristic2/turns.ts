/**
 * Turn budget of Heuristic 2: how many own Movement Phases are still ahead (the secret game length counted
 * pessimistically), and the soft-veto penalty and the threat threshold the movement uses.
 */
import type { QueryEnv, SideId } from '@asl/engine';
import { gameTurns, revealedLength, secretLengthParams, secretLengthState, statics } from '@asl/rules';
import type { GoalTree } from './vc';
import type { Heuristic2Params } from './params';

/** Whether the Player Turn of `attacker` in game turn `turn` is played (mirrors `common/turn.ts`). */
export function playerTurnExists(turn: number, attacker: SideId, g: { turns: number; halfFinalTurn: boolean; firstSide: SideId }): boolean {
  return turn <= g.turns && !(g.halfFinalTurn && turn === g.turns && attacker !== g.firstSide);
}

export interface TurnBudget {
  turn: number;
  /** Own Player Turns from now whose MPh is still ahead, the current one included while its MPh has not ended. */
  ownMphLeft: number;
  lastOwnTurn: boolean;
  /** The game length is hidden from this side. */
  secretLength: boolean;
}

/** The phases of a Player Turn after its Movement Phase. */
const AFTER_MPH: ReadonlySet<string> = new Set(['DFPh', 'AFPh', 'RtPh', 'APh', 'CCPh']);

/**
 * The budget of `side` on the view of `env`. The length is `gameTurns(env)`; when the scenario has a secret length
 * that this side does not know (not revealed, and not recorded by this side), it is `turns - pSecretLengthMargin`.
 */
export function turnBudget(env: QueryEnv, side: SideId, p: Heuristic2Params): TurnBudget {
  const sc = statics(env).scenario;
  const st = env.state;
  let { turns, halfFinalTurn } = gameTurns(env);
  let secretLength = false;
  const sl = secretLengthParams(env);
  if (sl && !revealedLength(env)) {
    const rec = secretLengthState(env);
    const own = rec && sl.options[rec.option];
    if (own) {
      // The side that recorded the length knows it.
      ({ turns, halfFinalTurn } = own);
    } else {
      secretLength = true;
      turns -= p.pSecretLengthMargin;
    }
  }
  const g = { turns, halfFinalTurn, firstSide: sc.firstSide };
  let ownMphLeft = 0;
  for (let t = st.turn; t <= Math.ceil(turns); t++) {
    if (!playerTurnExists(t, side, g)) continue;
    if (t === st.turn) {
      // Our Player Turn of this game turn: under way (MPh not over) when we are the attacker, else still ahead
      // only if the opponent moves first.
      const mine = st.attacker === side;
      const ahead = mine ? !AFTER_MPH.has(st.phase) : side !== sc.firstSide;
      if (!ahead) continue;
    }
    ownMphLeft++;
  }
  return { turn: st.turn, ownMphLeft, lastOwnTurn: ownMphLeft <= 1, secretLength };
}

/** Penalty of the soft vetoes: Σ w × (1 - margin), `wVetoRisk` for `cvpBelow`, `wLossRatio` for the loss ratios. */
export function vetoPenalty(tree: GoalTree, p: Heuristic2Params): number {
  let sum = 0;
  for (const g of tree.vetoes) {
    if (!g.veto) continue;
    const w = g.vcKind === 'cvpBelow' ? p.wVetoRisk : p.wLossRatio;
    sum += w * (1 - g.veto.margin);
  }
  return sum;
}

/**
 * The threat above which a move is stopped: infinite when the last turns have come (all in), else `pStopThreat`
 * raised by the turn pressure (the less slack, the higher) and lowered by the veto penalty.
 */
export function stopThreshold(budget: TurnBudget, slack: number, penalty: number, p: Heuristic2Params): number {
  if (budget.ownMphLeft <= p.pAllInTurns) return Infinity;
  const urgency = 1 + p.wUrgency * Math.max(0, 1 - slack / Math.max(1, budget.ownMphLeft));
  return (p.pStopThreat * urgency) / (1 + penalty);
}
