/**
 * Shared in-process match harness for bot tests and the eval runner. It is the only way to play a game through
 * `decide`: it starts one session per side and creates ONE RNG per (game, side), reused for every decision (a fresh
 * RNG per decision repeats the same first values). Every action a bot picks must pass `engine.validate`.
 */
import { isDeepStrictEqual } from 'node:util';
import { newGame } from '@asl/content';
import { redactState } from '@asl/rules';
import type { ScenarioDef } from '@asl/rules';
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { decide, isEndAction, passBot, rngFor } from '../src';
import type { BotChoose, BotRuntime, BotSession } from '../src';

export const DEFAULT_STEP_CAP = 6000;

/** The side whose victory conditions drive the scenario (the first victory condition's side), else the first side to move. */
export function attackerOf(sc: ScenarioDef): SideId {
  for (const v of sc.victory) {
    if ('side' in v && typeof v.side === 'string') return v.side;
  }
  return sc.firstSide;
}

/** One decision as the harness saw it, handed to `onDecision` after the bot chose. */
export interface DecisionEvent {
  side: SideId;
  /** The redacted view the bot was given. */
  view: GameState;
  /** The real state the action was chosen in. */
  real: GameState;
  /** The legal actions of `side` in `real`. */
  legal: Action[];
  action: Action;
  /** Index of this decision in the game (0-based). */
  step: number;
}

/**
 * Per-side counters. A zero-step move is a `move.start` / `vmove.start` whose move ends with no `move.step` by that
 * side. A pair is `(turn, phase)` of the view; `maxNonEndPerPair` is the most non-end actions the side played in one.
 */
export interface SideStats {
  actions: number;
  nonEndActions: number;
  maxNonEndPerPair: number;
  moveStarts: number;
  zeroStepMoves: number;
  vmoveStarts: number;
  zeroStepVmoves: number;
  /** `fire` / `fire.ordnance` actions played in the Prep Fire Phase. */
  pfphFires: number;
  /** The longest run of consecutive `vmove.turret` actions. */
  turretRunMax: number;
  /** `vmove.wreck` actions. */
  wrecks: number;
}

export interface MatchRecord {
  scenarioId: string;
  seed: string;
  los: 'grid' | 'pixel';
  /** Bot id per side. */
  bots: Record<SideId, string>;
  attacker: SideId;
  winner: SideId | null;
  reason: string | null;
  /** The step cap was reached before the game had a result. */
  capped: boolean;
  steps: number;
  finalTurn: number;
  sides: Record<SideId, SideStats>;
  actions: Action[];
}

export type MatchSummary = Omit<MatchRecord, 'actions'>;

export interface MatchOpts {
  scenario: ScenarioDef;
  seed: string;
  bots: Record<SideId, BotRuntime>;
  /** Default 6000. */
  stepCap?: number;
  /** Default `grid`. */
  los?: 'grid' | 'pixel';
  /** Makes the RNG of a side; called once per (game, side). Default `rngFor`. */
  rngFactory?: (seed: string, side: SideId, botId: string) => () => number;
  onDecision?: (ev: DecisionEvent) => void;
  /** Assert that every `req.view` deep-equals `redactState(engine, real, side)`. */
  checkRedaction?: boolean;
}

const emptyStats = (): SideStats => ({
  actions: 0,
  nonEndActions: 0,
  maxNonEndPerPair: 0,
  moveStarts: 0,
  zeroStepMoves: 0,
  vmoveStarts: 0,
  zeroStepVmoves: 0,
  pfphFires: 0,
  turretRunMax: 0,
  wrecks: 0,
});

/** Accumulates `SideStats` of one side from its decisions, in order. */
class SideTally {
  readonly stats = emptyStats();
  private readonly pairs = new Map<string, number>();
  /** The move in progress: its kind and whether it has made a `move.step` yet. */
  private open: { vehicle: boolean; stepped: boolean } | null = null;
  private turretRun = 0;

  record(a: Action, view: GameState): void {
    const st = this.stats;
    st.actions++;
    // NOTE: R1's `isEndAction` lacks `vmove.end`, so a `vmove.end` counts here as a non-end action, whereas Heuristic 2's
    // loop cap (`isH2End` in src/heuristic2/context.ts) treats it as an end. With vehicles `maxNonEndPerPair` may thus
    // exceed `maxActionsPerPhase` by the `vmove.end`s; do not "fix" R1's END_TYPES for this.
    if (!isEndAction(a)) {
      st.nonEndActions++;
      const key = `${view.turn}|${view.phase}`;
      const n = (this.pairs.get(key) ?? 0) + 1;
      this.pairs.set(key, n);
      st.maxNonEndPerPair = Math.max(st.maxNonEndPerPair, n);
    }
    if (view.phase === 'PFPh' && (a.type === 'fire' || a.type === 'fire.ordnance')) st.pfphFires++;
    if (a.type === 'vmove.turret') st.turretRunMax = Math.max(st.turretRunMax, ++this.turretRun);
    else this.turretRun = 0;
    if (a.type === 'vmove.wreck') st.wrecks++;
    switch (a.type) {
      case 'move.start':
      case 'vmove.start':
        this.close();
        if (a.type === 'move.start') st.moveStarts++;
        else st.vmoveStarts++;
        this.open = { vehicle: a.type === 'vmove.start', stepped: false };
        break;
      case 'move.step':
        if (this.open) this.open.stepped = true;
        break;
      case 'move.end':
      case 'vmove.end':
      case 'vmove.stop':
      case 'move.cancel':
        this.close();
        break;
    }
  }

  /** Closes the move in progress (counting it as zero-step when it never stepped). */
  close(): void {
    if (this.open && !this.open.stepped) {
      if (this.open.vehicle) this.stats.zeroStepVmoves++;
      else this.stats.zeroStepMoves++;
    }
    this.open = null;
  }
}

interface RunOpts extends MatchOpts {
  /** Stop before the next decision once this holds for the real state. */
  until?: (s: GameState) => boolean;
}

interface RunResult {
  engine: Engine;
  state: GameState;
  steps: number;
  actions: Action[];
  tallies: Map<SideId, SideTally>;
  los: 'grid' | 'pixel';
}

async function run(o: RunOpts): Promise<RunResult> {
  const sc = o.scenario;
  const los = o.los ?? 'grid';
  const stepCap = o.stepCap ?? DEFAULT_STEP_CAP;
  const rngFactory = o.rngFactory ?? rngFor;
  const { engine, state: s0 } = newGame(sc, o.seed, { los });
  const sessions = new Map<SideId, BotSession>();
  const rands = new Map<SideId, () => number>();
  const tallies = new Map<SideId, SideTally>();
  try {
    // One RNG per (game, side), created here once and reused for every decision of the side.
    for (const s of sc.sides) {
      const bot = o.bots[s.side];
      if (!bot) throw new Error(`playMatch: no bot for side ${s.side}`);
      sessions.set(s.side, await bot.start({ scenario: sc, side: s.side, engine, seed: o.seed }));
      rands.set(s.side, rngFactory(o.seed, s.side, bot.id));
      tallies.set(s.side, new SideTally());
    }
    let state = s0;
    const actions: Action[] = [];
    let steps = 0;
    while (!state.result && steps < stepCap && !(o.until && o.until(state))) {
      const side = engine.currentDecision(state)!.owner;
      const real = state;
      const inner = sessions.get(side)!;
      let seen: { view: GameState; legal: Action[] } | null = null;
      const spy: BotSession = {
        choose: (req: BotChoose) => {
          seen = { view: req.view, legal: req.legal };
          if (o.checkRedaction && !isDeepStrictEqual(req.view, redactState(engine, real, side))) {
            throw new Error(`${sc.id} step ${steps}: the view of ${side} differs from redactState(real state)`);
          }
          return inner.choose(req);
        },
        dispose: () => {},
      };
      const a = await decide(engine, state, side, spy, { rand: rands.get(side)! });
      if (!a) throw new Error(`${sc.id} step ${steps}: ${side} has no action`);
      const err = engine.validate(state, a);
      if (err !== null) throw new Error(`${sc.id} step ${steps}: ${a.type} by ${side} is illegal: ${err}`);
      const { view, legal } = seen as unknown as { view: GameState; legal: Action[] };
      tallies.get(side)!.record(a, view);
      o.onDecision?.({ side, view, real, legal, action: a, step: steps });
      actions.push(a);
      state = engine.submit(state, a).state;
      steps++;
    }
    for (const t of tallies.values()) t.close();
    return { engine, state, steps, actions, tallies, los };
  } finally {
    for (const s of sessions.values()) s.dispose();
  }
}

/** Plays one game to a result (or the step cap). Throws when a bot picks an action that fails `engine.validate`. */
export async function playMatch(opts: MatchOpts): Promise<MatchRecord> {
  const r = await run(opts);
  const sc = opts.scenario;
  const bots: Record<SideId, string> = {};
  const sides: Record<SideId, SideStats> = {};
  for (const s of sc.sides) {
    bots[s.side] = opts.bots[s.side]!.id;
    sides[s.side] = r.tallies.get(s.side)!.stats;
  }
  return {
    scenarioId: sc.id,
    seed: opts.seed,
    los: r.los,
    bots,
    attacker: attackerOf(sc),
    winner: r.state.result?.winner ?? null,
    reason: r.state.result?.reason ?? null,
    capped: !r.state.result,
    steps: r.steps,
    finalTurn: r.state.turn,
    sides,
    actions: r.actions,
  };
}

/**
 * Plays (by default `pass` for both sides) until `until(state)` holds for the real state before a decision; for
 * building test positions. Throws when the game ends or the step cap is reached first.
 */
export async function advanceUntil(opts: {
  scenario: ScenarioDef;
  seed: string;
  until: (s: GameState) => boolean;
  bots?: Record<SideId, BotRuntime>;
  stepCap?: number;
}): Promise<{ engine: Engine; state: GameState }> {
  const bots = opts.bots ?? Object.fromEntries(opts.scenario.sides.map((s) => [s.side, passBot]));
  const r = await run({ scenario: opts.scenario, seed: opts.seed, bots, stepCap: opts.stepCap, until: opts.until });
  if (!opts.until(r.state)) {
    throw new Error(`advanceUntil: ${opts.scenario.id} ${r.state.result ? 'ended' : 'hit the step cap'} at step ${r.steps} (turn ${r.state.turn}, ${r.state.phase}) before the condition held`);
  }
  return { engine: r.engine, state: r.state };
}

/** Lower bound of the Wilson score interval for `k` successes in `n` trials (95% by default); 0 when `n` is 0. */
export function wilsonLower(k: number, n: number, z = 1.96): number {
  if (n === 0) return 0;
  const p = k / n;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
}
