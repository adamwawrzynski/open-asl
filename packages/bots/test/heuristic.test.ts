import { describe, expect, it } from 'vitest';
import { PLAYABLE_SCENARIOS, newGame, scenarioById, scenariosOfRuleset } from '@asl/content';
import { redactState } from '@asl/rules';
import type { ScenarioDef } from '@asl/rules';
import type { Action, GameResult, GameState, SideId } from '@asl/engine';
import { BOT_CHOICES, decide, findBot, heuristicBot, isEndAction, makeHeuristicBot, randomBot, rngFor } from '../src';
import type { BotChoose, BotRuntime, BotSession } from '../src';

const STEP_CAP = 6000;
/** A capped game counts as the opponent's loop when none of its last this-many actions was the heuristic's. */
const OPPONENT_LOOP_TAIL = 2000;
const SK_SCENARIOS = scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS);

interface Played {
  actions: Action[];
  steps: number;
  result: GameResult | null;
  /** Every action the side played by `watch` chose, with the state it was chosen in and whether an end action was legal. */
  watched: { action: Action; turn: number; phase: string; endLegal: boolean }[];
}

/** The side whose victory conditions drive the scenario (the attacker); the first side to move when none names one. */
function attackerOf(sc: ScenarioDef): SideId {
  for (const v of sc.victory) {
    if ('side' in v && typeof v.side === 'string') return v.side;
  }
  return sc.firstSide;
}

/**
 * Play one game through `decide` (the bot sees the redacted view; `legal` comes from the real state). Every chosen
 * action must pass `engine.validate`. `views` (when given) receives every view handed to a session of `watch`.
 */
async function play(sc: ScenarioDef, seed: string, bots: Record<SideId, BotRuntime>, watch?: SideId, views?: (side: SideId, view: GameState, real: GameState) => void): Promise<Played> {
  const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
  const sessions = new Map<SideId, BotSession>();
  for (const s of sc.sides) {
    const bot = bots[s.side]!;
    const inner = await bot.start({ scenario: sc, side: s.side, engine, seed });
    sessions.set(s.side, inner);
  }
  let state = s0;
  const actions: Action[] = [];
  const watched: Played['watched'] = [];
  let steps = 0;
  while (!state.result && steps < STEP_CAP) {
    const side = engine.currentDecision(state)!.owner;
    const session = sessions.get(side)!;
    const real = state;
    const spy: BotSession = views
      ? { choose: (req: BotChoose) => (views(side, req.view, real), session.choose(req)), dispose: () => session.dispose() }
      : session;
    const legal = engine.legalActions(state, side);
    const a = await decide(engine, state, side, spy, { rand: rngFor(seed, side, bots[side]!.id) });
    expect(a).not.toBeNull();
    const err = engine.validate(state, a!);
    if (err !== null) throw new Error(`${sc.id} step ${steps}: ${a!.type} by ${side} is illegal: ${err}`);
    if (side === watch) watched.push({ action: a!, turn: state.turn, phase: state.phase, endLegal: legal.some(isEndAction) });
    actions.push(a!);
    state = engine.submit(state, a!).state;
    steps++;
  }
  for (const s of sessions.values()) s.dispose();
  return { actions, steps, result: state.result, watched };
}

describe('heuristic bot: registry and description', () => {
  it('is registered and offered as a choice', () => {
    expect(findBot('heuristic')).toBe(heuristicBot);
    expect(BOT_CHOICES.map((b) => b.id)).toContain('heuristic');
    expect(heuristicBot.id).toBe('heuristic');
    expect(heuristicBot.name).toBe('Heuristic R1');
    expect(heuristicBot.version).toBe('1.0');
    const sc = scenarioById('sk-s7')!;
    expect(heuristicBot.supports(sc, sc.sides[0]!.side)).toBe(true);
  });

  it('describes its full parameters and their hash', () => {
    const d = heuristicBot.describe();
    expect(d.params).toMatchObject({ wObjective: 1, wFire: 0.6, endBelow: 0, maxActionsPerPhase: 150 });
    expect(typeof d.paramsHash).toBe('string');
  });

  it('(e) a parameter variant has the same id and version but a different paramsHash', () => {
    const variant = makeHeuristicBot({ wFire: 2 });
    expect(variant.id).toBe('heuristic');
    expect(variant.version).toBe(heuristicBot.version);
    expect(variant.describe().params).toMatchObject({ wFire: 2 });
    expect(variant.describe().paramsHash).not.toBe(heuristicBot.describe().paramsHash);
    expect(makeHeuristicBot().describe().paramsHash).toBe(heuristicBot.describe().paramsHash);
  });
});

describe('heuristic bot: decisions', () => {
  it('takes the first legal action during setup', async () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const side = engine.currentDecision(state)!.owner;
    const session = await heuristicBot.start({ scenario: sc, side, engine, seed: 's' });
    const view = redactState(engine, state, side);
    const setup: Action[] = [
      { type: 'setup.place', side, decisionId: 'd', unit: 'u1', hex: 'A1' },
      { type: 'setup.place', side, decisionId: 'd', unit: 'u1', hex: 'A2' },
    ];
    const picked = await session.choose({ view: { ...view, phase: 'setup' }, legal: setup, rand: () => 0.99, signal: new AbortController().signal });
    expect(picked).toBe(setup[0]);
  });

  it('prefers rallying to ending the phase when nothing is scored', async () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const side = engine.currentDecision(state)!.owner;
    const session = await heuristicBot.start({ scenario: sc, side, engine, seed: 's' });
    const view = redactState(engine, state, side);
    const end: Action = { type: 'endPhase', side, decisionId: 'd' };
    const dm: Action = { type: 'rally.dmRemove', side, decisionId: 'd', unit: 'u' };
    const self: Action = { type: 'rally.selfRally', side, decisionId: 'd', unit: 'u' };
    const req = { view: { ...view, phase: 'RPh' }, rand: () => 0, signal: new AbortController().signal };
    expect(await session.choose({ ...req, legal: [end, dm, self] })).toBe(self);
    expect(await session.choose({ ...req, legal: [end, dm] })).toBe(dm);
    const other: Action = { type: 'conceal.drop', side, decisionId: 'd' };
    expect(await session.choose({ ...req, legal: [end, other] })).toBe(end);
  });

  it('ends the move, not the phase, when a move is in progress', async () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const side = engine.currentDecision(state)!.owner;
    const session = await heuristicBot.start({ scenario: sc, side, engine, seed: 's' });
    const view = redactState(engine, state, side);
    const endPhase: Action = { type: 'endPhase', side, decisionId: 'd' };
    const moveEnd: Action = { type: 'move.end', side, decisionId: 'd' };
    const req = { view: { ...view, phase: 'MPh' }, rand: () => 0, signal: new AbortController().signal };
    expect(await session.choose({ ...req, legal: [endPhase, moveEnd] })).toBe(moveEnd);
  });
});

describe('heuristic bot: entering units', () => {
  it('brings every off-board stack it starts onto the map instead of ending the move off board', async () => {
    // lma-10: the British enter from off-board hexes; units left off board are eliminated.
    const sc = scenarioById('lma-10')!;
    const bots: Record<SideId, BotRuntime> = { br: heuristicBot, ge: randomBot };
    const { engine, state: s0 } = newGame(sc, 'h1', { los: 'grid' });
    const sessions = new Map<SideId, BotSession>();
    for (const s of sc.sides) sessions.set(s.side, await bots[s.side]!.start({ scenario: sc, side: s.side, engine, seed: 'h1' }));
    let state = s0;
    let endedOff = 0;
    let entered = 0;
    for (let i = 0; i < 400 && !state.result && state.turn === 1; i++) {
      const side = engine.currentDecision(state)!.owner;
      const a = (await decide(engine, state, side, sessions.get(side)!, { rand: rngFor('h1', side, bots[side]!.id) }))!;
      const ms = state.ext['sk1.move'] as { hex: string | null; off?: string } | undefined;
      if (side === 'br' && a.type === 'move.end' && ms && ms.hex === null) endedOff++;
      if (side === 'br' && a.type === 'move.step' && ms && ms.hex === null) entered++;
      state = engine.submit(state, a).state;
    }
    expect(entered).toBeGreaterThan(0);
    expect(endedOff).toBe(0);
  }, 120_000);
});

/**
 * Test-only random opponent that never turns a turret twice in a row: the plain random bot can spend the whole step cap
 * on `vmove.turret` (free and always legal) in one Movement Phase, as in sk-s34 and sk-s36.
 */
const randomNoTurretLoop: BotRuntime = {
  ...randomBot,
  id: 'random-no-turret-loop',
  start: async (init) => {
    const inner = await randomBot.start(init);
    let last = '';
    return {
      choose: async (req) => {
        const legal = last === 'vmove.turret' && req.legal.some((a) => a.type !== 'vmove.turret') ? req.legal.filter((a) => a.type !== 'vmove.turret') : req.legal;
        const a = await inner.choose({ ...req, legal });
        last = a.type;
        return a;
      },
      dispose: () => inner.dispose(),
    };
  },
};

describe('heuristic bot: objectives drive movement', () => {
  it('sk-s7: the American attacker starts at least one move in Turn 1', async () => {
    const sc = scenarioById('sk-s7')!;
    const g = await play(sc, 'x1', { am: heuristicBot, ge: randomBot }, 'am');
    const starts = g.watched.filter((w) => w.turn === 1 && w.action.type === 'move.start').length;
    expect(starts).toBeGreaterThan(0);
  }, 300_000);
});

describe('heuristic bot: vehicle scenarios against a random opponent without the turret loop', () => {
  it.each(['sk-s34', 'sk-s36'])(
    '%s: heuristic attacker vs random (no repeated vmove.turret) plays to a result',
    async (id) => {
      const sc = scenarioById(id)!;
      const att = attackerOf(sc);
      const bots: Record<SideId, BotRuntime> = {};
      for (const s of sc.sides) bots[s.side] = s.side === att ? heuristicBot : randomNoTurretLoop;
      const g = await play(sc, 'h1', bots);
      console.log(`[a2] ${sc.id}: heuristic=${att} steps=${g.steps} winner=${g.result?.winner ?? 'none'} reason=${g.result?.reason ?? '-'}`);
      expect(g.steps).toBeLessThan(STEP_CAP);
      expect(g.result).toBeTruthy();
    },
    300_000,
  );
});

describe('heuristic bot: full games', () => {
  // (a) + (b): every Starter Kit scenario (lma-4 and sk-s34 hide information) plays to a result.
  it.each(SK_SCENARIOS.map((s) => [s.id, s] as const))(
    '(a) %s: heuristic vs random plays to a result with legal actions only',
    async (_id, sc) => {
      const att = attackerOf(sc);
      const bots: Record<SideId, BotRuntime> = {};
      for (const s of sc.sides) bots[s.side] = s.side === att ? heuristicBot : randomBot;
      const g = await play(sc, 'h1', bots);
      const own = g.actions.filter((x) => x.side === att).length;
      const tail = g.actions.slice(-OPPONENT_LOOP_TAIL);
      const opponentLoop = g.result === null && tail.length === OPPONENT_LOOP_TAIL && tail.every((x) => x.side !== att);
      const loopTypes = opponentLoop ? ` opponentLoop=[${[...new Set(tail.map((x) => x.type))].join(',')}]` : '';
      console.log(`[a] ${sc.id}: heuristic=${att} steps=${g.steps} heuristicActions=${own} winner=${g.result?.winner ?? 'none'} reason=${g.result?.reason ?? '-'}${loopTypes}`);
      // The heuristic itself never stalls a game: it plays far fewer actions than the cap.
      expect(own).toBeLessThan(STEP_CAP / 4);
      // The game ends with a result, unless the random opponent alone burned the step cap at the end (it can turn a
      // vehicle's turret forever in one Movement Phase: `vmove.turret` is free and always legal, seen in sk-s34 and
      // sk-s36). That is a property of the random bot and the rules, not of the heuristic; the report lists it.
      if (!opponentLoop) {
        expect(g.steps).toBeLessThan(STEP_CAP);
        expect(g.result).toBeTruthy();
      }
    },
    300_000,
  );

  it.each(['lma-4', 'sk-s34'])(
    '(b) %s: the defending heuristic plays from the redacted view to a result',
    async (id) => {
      const sc = scenarioById(id)!;
      const att = attackerOf(sc);
      const bots: Record<SideId, BotRuntime> = {};
      for (const s of sc.sides) bots[s.side] = s.side === att ? randomBot : heuristicBot;
      const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
      let checked = 0;
      const g = await play(sc, 'h2', bots, undefined, (side, view, real) => {
        // Spot-check that the view is the redacted one, not the real state.
        if (side === def && checked < 3) {
          const { engine } = newGame(sc, 'h2', { los: 'grid' });
          expect(view).toEqual(redactState(engine, real, side));
          checked++;
        }
      });
      console.log(`[b] ${sc.id}: heuristic=${def} steps=${g.steps} winner=${g.result?.winner ?? 'none'} reason=${g.result?.reason ?? '-'}`);
      expect(checked).toBeGreaterThan(0);
      expect(g.steps).toBeLessThan(STEP_CAP);
      expect(g.result).toBeTruthy();
    },
    300_000,
  );

  it('(c) is deterministic: same seed and bots give the same actions', async () => {
    const sc = scenarioById('sk-s7')!;
    const att = attackerOf(sc);
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = s.side === att ? heuristicBot : randomBot;
    const g1 = await play(sc, 'det', bots);
    const g2 = await play(sc, 'det', bots);
    expect(g1.actions.length).toBeGreaterThan(0);
    expect(g2.actions).toEqual(g1.actions);
  }, 300_000);

  it('(d) maxActionsPerPhase caps the actions chosen while an end action was available', async () => {
    const sc = scenarioById('sk-s7')!;
    const att = attackerOf(sc);
    const capped = makeHeuristicBot({ maxActionsPerPhase: 3 });
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = s.side === att ? capped : randomBot;
    const g = await play(sc, 'cap', bots, att);
    const perPair = new Map<string, number>();
    for (const w of g.watched) {
      if (!w.endLegal || isEndAction(w.action)) continue;
      const k = `${w.turn}|${w.phase}`;
      perPair.set(k, (perPair.get(k) ?? 0) + 1);
    }
    expect(perPair.size).toBeGreaterThan(0);
    for (const [k, n] of perPair) expect(n, k).toBeLessThanOrEqual(3);
    expect(g.result).toBeTruthy();
  }, 300_000);

  it('(f) informational: heuristic as attacker vs random on sk-s7 over 30 games', async () => {
    const sc = scenarioById('sk-s7')!;
    const att = attackerOf(sc);
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = s.side === att ? heuristicBot : randomBot;
    let wins = 0;
    let steps = 0;
    for (let i = 0; i < 30; i++) {
      const g = await play(sc, `wr-${i}`, bots);
      if (g.result?.winner === att) wins++;
      steps += g.steps;
    }
    console.log(`[f] sk-s7 heuristic (${att}) vs random: ${wins}/30 wins (${((wins / 30) * 100).toFixed(0)}%), mean ${(steps / 30).toFixed(0)} actions/game`);
    expect(wins).toBeGreaterThanOrEqual(0);
  }, 900_000);
});
