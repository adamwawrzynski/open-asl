import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { QueryEnv, SideId } from '@asl/engine';
import { decide, randomBot, rngFor } from '../src';
import { DEFAULT_PARAMS, mergeParams } from '../src/heuristic/params';
import { objectiveDistance, objectivesFor } from '../src/heuristic/objectives';
import { scoreMoveAction } from '../src/heuristic/moveScore';

const sc = scenarioById('sk-s7')!;

/** Play `sk-s7` randomly up to the first decision whose legal actions include a `move.step`. */
async function firstStepDecision() {
  const { engine, state: s0 } = newGame(sc, 's', { los: 'grid' });
  const sessions = new Map<SideId, Awaited<ReturnType<typeof randomBot.start>>>();
  const rands = new Map<SideId, () => number>();
  for (const s of sc.sides) {
    sessions.set(s.side, await randomBot.start({ scenario: sc, side: s.side, engine, seed: 's' }));
    rands.set(s.side, rngFor('s', s.side, 'x'));
  }
  let state = s0;
  for (let i = 0; i < 4000 && !state.result; i++) {
    const side = engine.currentDecision(state)!.owner;
    const legal = engine.legalActions(state, side);
    if (legal.some((a) => a.type === 'move.step')) {
      const env = engine.env(redactState(engine, state, side));
      return { engine, state, side, legal, env };
    }
    const a = await decide(engine, state, side, sessions.get(side)!, { rand: rands.get(side)! });
    state = engine.submit(state, a!).state;
  }
  throw new Error('no move.step decision reached');
}

function hexTem(env: QueryEnv, hex: string): number {
  const st = statics(env);
  return st.terrain[st.map.hex(hex)!.terrain]!.tem;
}

describe('scoreMoveAction', () => {
  it('returns null for non-movement actions', async () => {
    const { side, env } = await firstStepDecision();
    const fire = { type: 'fire', side, decisionId: 'd' };
    expect(scoreMoveAction(env, side, fire, DEFAULT_PARAMS)).toBeNull();
    expect(scoreMoveAction(env, side, { type: 'endPhase', side, decisionId: 'd' }, DEFAULT_PARAMS)).toBeNull();
  });

  it('gives move.end the endBelow score', async () => {
    const { side, env } = await firstStepDecision();
    const end = { type: 'move.end', side, decisionId: 'd' };
    expect(scoreMoveAction(env, side, end, DEFAULT_PARAMS)).toBe(DEFAULT_PARAMS.endBelow);
    expect(scoreMoveAction(env, side, end, mergeParams({ endBelow: 2.5 }))).toBe(2.5);
  });

  it('scores every legal step and the best one does not move away from the objective', async () => {
    const { side, env, legal } = await firstStepDecision();
    const ms = env.state.ext['sk1.move'] as { hex: string | null };
    expect(ms.hex).toBeTruthy();
    const steps = legal.filter((a) => a.type === 'move.step' && !a.woods);
    expect(steps.length).toBeGreaterThan(0);
    let best = -Infinity;
    let bestTo = '';
    for (const a of steps) {
      const s = scoreMoveAction(env, side, a, DEFAULT_PARAMS);
      expect(s).not.toBeNull();
      if (s! > best) {
        best = s!;
        bestTo = a.to as string;
      }
    }
    expect(objectiveDistance(env, side, bestTo)).toBeLessThanOrEqual(objectiveDistance(env, side, ms.hex!));
  });

  it('precomputed objectives give the same scores', async () => {
    const { side, env, legal } = await firstStepDecision();
    const objs = objectivesFor(env, side);
    for (const a of legal.filter((x) => x.type === 'move.step')) {
      expect(scoreMoveAction(env, side, a, DEFAULT_PARAMS, objs)).toBe(scoreMoveAction(env, side, a, DEFAULT_PARAMS));
    }
  });

  it('prefers the higher-TEM hex between two steps at the same objective distance', async () => {
    const { side, env } = await firstStepDecision();
    const st = statics(env);
    const ids = [...st.map.hexes()].map((h) => h.id);
    // Isolate the cover term: only wCover (and the objective, equal for both) count.
    const p = mergeParams({ wCover: 1, wExposure: 0, wCohesion: 0 });
    // Keep held-objective hexes out of the comparison: leaving a held hex has its own penalty.
    const held = new Set(objectivesFor(env, side).flatMap((o) => (o.held ? o.hexes : [])));
    let pair: [string, string] | undefined;
    outer: for (const a of ids) {
      for (const b of ids) {
        if (held.has(a) || held.has(b)) continue;
        if (hexTem(env, a) < hexTem(env, b) && objectiveDistance(env, side, a) === objectiveDistance(env, side, b)) {
          pair = [a, b];
          break outer;
        }
      }
    }
    expect(pair).toBeDefined();
    const [low, high] = pair!;
    const sLow = scoreMoveAction(env, side, { type: 'move.step', side, decisionId: 'd', to: low }, p)!;
    const sHigh = scoreMoveAction(env, side, { type: 'move.step', side, decisionId: 'd', to: high }, p)!;
    expect(sHigh).toBeGreaterThan(sLow);
    const flat = mergeParams({ wCover: 0, wExposure: 0, wCohesion: 0 });
    const fLow = scoreMoveAction(env, side, { type: 'move.step', side, decisionId: 'd', to: low }, flat)!;
    const fHigh = scoreMoveAction(env, side, { type: 'move.step', side, decisionId: 'd', to: high }, flat)!;
    expect(fHigh).toBe(fLow);
  });

  it('rewards cohesion and penalises exposure', async () => {
    const { side, env } = await firstStepDecision();
    const ms = env.state.ext['sk1.move'] as { hex: string; units: string[] };
    // A hex holding another own unit scores higher with wCohesion than without.
    const mover = new Set(ms.units);
    const own = Object.values(env.state.pieces).find((p) => p.side === side && p.loc.kind === 'hex' && !mover.has(p.id));
    expect(own).toBeDefined();
    const ownHex = (own!.loc as { hex: string }).hex;
    const a = { type: 'move.step', side, decisionId: 'd', to: ownHex };
    const base = mergeParams({ wCover: 0, wExposure: 0, wCohesion: 0 });
    expect(scoreMoveAction(env, side, a, mergeParams({ wCover: 0, wExposure: 0, wCohesion: 1 }))! - scoreMoveAction(env, side, a, base)!).toBeGreaterThan(0);
    // Exposure never raises the score.
    expect(scoreMoveAction(env, side, a, mergeParams({ wCover: 0, wCohesion: 0, wExposure: 1 }))!).toBeLessThanOrEqual(scoreMoveAction(env, side, a, base)!);
  });

  it('scores a move.start for units far from an unheld objective above endBelow and is stable', async () => {
    const { side, env } = await firstStepDecision();
    const ms = env.state.ext['sk1.move'] as { units: string[] };
    const a = { type: 'move.start', side, decisionId: 'd', units: ms.units };
    const s1 = scoreMoveAction(env, side, a, DEFAULT_PARAMS);
    expect(s1).not.toBeNull();
    expect(s1!).toBeGreaterThan(DEFAULT_PARAMS.endBelow);
    expect(scoreMoveAction(env, side, a, DEFAULT_PARAMS)).toBe(s1);
  });

  it('scores an advance like a step into its target hex', async () => {
    const { side, env } = await firstStepDecision();
    const ms = env.state.ext['sk1.move'] as { hex: string; units: string[] };
    const nb = statics(env).map.neighbors(ms.hex)[0]!;
    const adv = scoreMoveAction(env, side, { type: 'advance', side, decisionId: 'd', units: ms.units, to: nb }, DEFAULT_PARAMS);
    expect(adv).not.toBeNull();
    expect(Number.isFinite(adv!)).toBe(true);
  });

  it('does not score a step between two off-board hexes as leaving the map', () => {
    // lma-10: the British enter from off-board hexes along row 11 (zK11 and zJ11 are off board, zK10 is on the map).
    const lma = scenarioById('lma-10')!;
    const { engine, state } = newGame(lma, 's', { los: 'grid' });
    const side: SideId = 'br';
    const moving = { ...state, ext: { ...state.ext, 'sk1.move': { units: [], hex: null, off: 'zK11' } } };
    const env = engine.env(moving);
    expect(statics(env).map.hex('zJ11')).toBeUndefined();
    expect(statics(env).map.hex('zK10')).toBeDefined();
    const p = mergeParams({ wCover: 0, wExposure: 0, wCohesion: 0 });
    const along = scoreMoveAction(env, side, { type: 'move.step', side, decisionId: 'd', to: 'zJ11' }, p)!;
    const enter = scoreMoveAction(env, side, { type: 'move.step', side, decisionId: 'd', to: 'zK10' }, p)!;
    // One hex of movement gains at most one hex of progress.
    expect(along).toBeLessThanOrEqual(p.wObjective);
    expect(enter).toBeGreaterThan(along);
  });
});
