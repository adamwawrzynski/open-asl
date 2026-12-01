import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import type { Action, GameState, SideId } from '@asl/engine';
import { BOT_CHOICES, findBot, heuristic2Bot, heuristic2LegacyBot, makeHeuristic2Bot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { DEFAULT_PARAMS2, mergeParams2 } from '../src/heuristic2/params';
import { buildTurnPlan } from '../src/heuristic2/plan';
import type { Goal } from '../src/heuristic2/vc';
import { attackerOf, playMatch } from './harness';

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

describe('Heuristic 2.0 (before the defender fix) next to 2.1 in the picker', () => {
  it('both are listed, 2.0 after 2.1 (the tuned snapshot sits between them), under their own names and versions', () => {
    const ids = BOT_CHOICES.map((b) => b.id);
    expect(ids.indexOf('heuristic2-v20')).toBeGreaterThan(ids.indexOf('heuristic2'));
    expect(ids.slice(ids.indexOf('heuristic2'), ids.indexOf('heuristic2-v20') + 1)).toEqual(['heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20']);
    expect(BOT_CHOICES.find((b) => b.id === 'heuristic2')).toEqual({ id: 'heuristic2', name: 'Heuristic 2.1 (maneuver-first, defender fix)' });
    expect(BOT_CHOICES.find((b) => b.id === 'heuristic2-v20')).toEqual({ id: 'heuristic2-v20', name: 'Heuristic 2.0 (before the defender fix)' });
    expect(findBot('heuristic2-v20')).toBe(heuristic2LegacyBot);
    expect(heuristic2LegacyBot.version).toBe('2.0');
    expect(heuristic2Bot.version).toBe('2.1');
  });

  it('describe(): the pre-fix parameters, a different hash; the fixed bot keeps the defaults', () => {
    const d = heuristic2LegacyBot.describe();
    expect(d.params).toEqual({ ...DEFAULT_PARAMS2, pDefKeepAchieved: 0, pDefFireEndBelow: 0.3 });
    expect(d.params['pDefKeepAchieved']).toBe(0);
    expect(d.params['pDefFireEndBelow']).toBe(0.3);
    expect(d.paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
    expect(heuristic2Bot.describe().params).toEqual(DEFAULT_PARAMS2);
    expect(heuristic2Bot.describe().params['pDefKeepAchieved']).toBe(1);
  });

  it('makeHeuristic2Bot keeps the id of its variants unless told otherwise', () => {
    const b = makeHeuristic2Bot({ wFire: 2 });
    expect(b.id).toBe('heuristic2');
    expect(b.version).toBe('2.1');
  });
});

/** Whether some leaf of the `verb` in the tree below `g` is achieved. */
const hasAchieved = (g: Goal, verb: Goal['verb']): boolean => (g.verb === verb && g.achieved) || g.children.some((c) => hasAchieved(c, verb));

describe('pDefKeepAchieved: the pre-fix defender drops the attacker goal once it is achieved', () => {
  it('sk-s17 d0 (H2 attacker): on the same state the fixed defender holds and the 2.0 one goes `clear`', async () => {
    const sc = scenarioById('sk-s17')!;
    const att = attackerOf(sc);
    const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    const legacy = mergeParams2({ pDefKeepAchieved: 0, pDefFireEndBelow: 0.3 });
    const ctxOf = (view: GameState, legal: Action[], p: H2Context['p']): H2Context => ({
      env: engine.env(view),
      view,
      side: def,
      legal,
      rand: () => 0.5,
      p,
      mem: newMemory(),
      init: { scenario: sc, side: def, engine, seed: 'd0' },
      hooks: {},
    });
    // Every (turn, attacker) once: the posture of the fixed defender and of the pre-fix one on the very same view.
    const seen = new Map<string, { achieved: boolean; fixed: string | null; legacy: string | null }>();
    const m = await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, def, heuristic2Bot, heuristic2Bot),
      onDecision: (ev) => {
        if (ev.side !== def) return;
        const key = `${ev.view.turn}|${ev.view.attacker}|${ev.view.phase}`;
        if (seen.has(key)) return;
        const fixed = buildTurnPlan(ctxOf(ev.view, ev.legal, DEFAULT_PARAMS2));
        const old = buildTurnPlan(ctxOf(ev.view, ev.legal, legacy));
        seen.set(key, { achieved: fixed.opponent.roots.some((r) => hasAchieved(r, 'presence')), fixed: fixed.posture, legacy: old.posture });
      },
    });
    expect(m.capped).toBe(false);
    const after = [...seen.values()].filter((v) => v.achieved);
    // The attacker's goal is achieved at some point of the game: the fixed defender keeps holding, the 2.0 one clears.
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((v) => v.fixed === 'hold')).toBe(true);
    expect(after.some((v) => v.legacy === 'clear')).toBe(true);
    // Before it, both read the same tree.
    for (const v of seen.values()) if (!v.achieved) expect(v.legacy).toBe(v.fixed);
  }, 600_000);
});

describe('heuristic2 (2.1) plays as before the pDefKeepAchieved parameter was added', () => {
  // Winner and step count of heuristic2 against itself, measured before the parameter existed (default 1 = the fixed behaviour).
  it.each([
    ['sk-s7', 'd0', 'ge', 263],
    ['sk-s17', 'd0', 'br', 377],
    ['lma-2', 'd0', 'ge', 294],
    ['lma-2', 'd1', 'ge', 314],
    ['lma-2', 'd2', 'ge', 308],
  ] as const)('%s %s: winner %s in %i steps', async (id, seed, winner, steps) => {
    const sc = scenarioById(id)!;
    const bots = Object.fromEntries(sc.sides.map((s) => [s.side, heuristic2Bot]));
    const m = await playMatch({ scenario: sc, seed, bots });
    expect({ winner: m.winner, steps: m.steps }).toEqual({ winner, steps });
  }, 600_000);

  it('the 2.0 bot plays a legal game as the defender on sk-s17', async () => {
    const sc = scenarioById('sk-s17')!;
    const def = sc.sides.map((s) => s.side).find((s) => s !== attackerOf(sc))!;
    const m = await playMatch({ scenario: sc, seed: 'd0', bots: seat(sc, def, heuristic2LegacyBot, heuristic2Bot), checkRedaction: true });
    expect(m.capped).toBe(false);
  }, 600_000);
});
