import { describe, expect, it } from 'vitest';
import { ALL_SCENARIOS, newGame } from '@asl/content';
import { scenarioRuleset, type ScenarioDef } from '@asl/rules';
import type { Engine } from '@asl/engine';
import { COMPUTER_AVAILABLE, computerSides } from '@asl/platform';
import { BOTS, decide, resolveBot, type BotSession } from '@asl/bots';
import { captionFor } from '../src/ai/bots';
import { resolveBot as resolveBotViaApp } from '../src/ai/bots';

/** A small deterministic random source, so a failure reproduces. */
function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the computer opponent', () => {
  it('is on, and may sit at either side of a scenario it is not limited on', () => {
    expect(COMPUTER_AVAILABLE).toBe(true);
    const s7 = ALL_SCENARIOS.find((s) => s.id === 'sk-s7')!;
    expect(computerSides(s7).sort()).toEqual(s7.sides.map((x) => x.side).sort());
  });

  it('falls back to the random bot for an id it does not know', () => {
    expect(resolveBot('no-such-bot')).toBe(BOTS['random']);
    expect(resolveBot('tactician')).toBe(BOTS['random']);
    expect(resolveBotViaApp).toBe(resolveBot);
  });

  const startRandom = async (sc: ScenarioDef, engine: Engine, side: string): Promise<BotSession> =>
    resolveBot('random').start({ scenario: sc, side, engine, seed: 'test' });

  it('answers only its own decisions', async () => {
    const sc = ALL_SCENARIOS.find((s) => s.id === 'sk-s7')!;
    const { engine, state } = newGame(sc, 'bot-turn');
    const owner = engine.currentDecision(state)!.owner;
    const other = sc.sides.find((s) => s.side !== owner)!.side;
    expect(await decide(engine, state, other, await startRandom(sc, engine, other))).toBeNull();
    const a = (await decide(engine, state, owner, await startRandom(sc, engine, owner), { rand: mulberry(1) }))!;
    expect(a.side).toBe(owner);
    expect(engine.validate(state, a)).toBeNull();
  });

  // Every Starter Kit scenario the lobby offers: a human who ends every phase against the bot must reach the end of the game,
  // and every action the bot picks must be accepted by the engine.
  const starterKit = ALL_SCENARIOS.filter((s) => s.status !== 'coming-soon' && scenarioRuleset(s) === 'starter-kit');
  it.each(starterKit.map((s) => [s.id, s] as const))('plays %s to the end against a human who only ends phases', async (_id, sc) => {
    const { engine, state: s0 } = newGame(sc, 'vs-bot', { los: 'grid' });
    const botSide = sc.sides[1]!.side;
    const session = await startRandom(sc, engine, botSide);
    const rand = mulberry(7);
    let state = s0;
    let botMoves = 0;
    for (let steps = 0; !state.result && steps < 8000; steps++) {
      const d = engine.currentDecision(state)!;
      let action;
      if (d.owner === botSide) {
        action = (await decide(engine, state, botSide, session, { rand }))!;
        botMoves++;
      } else {
        const legal = engine.legalActions(state, d.owner);
        action = legal.find((a) => a.type === 'endPhase') ?? legal[0]!;
      }
      state = engine.submit(state, action).state;
    }
    expect(state.result, 'the game ended').not.toBeNull();
    expect(botMoves).toBeGreaterThan(0);
  }, 60_000);

  it('describes what it did', () => {
    expect(captionFor({ type: 'endPhase', side: 'a', decisionId: 'd1' })).toBe('ended the phase');
    expect(captionFor({ type: 'something.new', side: 'a', decisionId: 'd1' })).toBe('something.new');
  });
});
