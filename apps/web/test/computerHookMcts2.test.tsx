// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act as reactAct, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { scenarioById } from '@asl/content';
import { findBot } from '@asl/bots';
import { useLocalGame, type Session } from '../src/game/session';
import { useComputerOpponent } from '../src/ai';
import { SHIPPED_LEVELS } from '../src/ai/levels';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Task D of app-search-bots (replaces the browser check 6.3, which needs a person): the real `mcts2` (no stub, the shipped
 * level setup), picked at each of its levels, plays a few moves through the hook in a short scenario with real timers.
 */
let computer: ReturnType<typeof useComputerOpponent> | null = null;
let session: Session | null = null;
let root: Root | null = null;
function Harness({ level }: { level: string }) {
  const scenario = scenarioById('sk-s7')!;
  const played = useLocalGame(scenario, 'mcts2-level-hook');
  session = played;
  const [first] = useState(() => played.engine.currentDecision(played.state)!.owner);
  computer = useComputerOpponent(played, 'sk-s7', [], { side: first, bot: 'mcts2' }, { speed: 'fast', level, levelSetup: SHIPPED_LEVELS });
  // Heuristic 2 takes the other seat, so that the game goes on after the first move of `mcts2`.
  const other = scenario.sides.map((x) => x.side).find((x) => x !== first)!;
  useComputerOpponent(played, 'sk-s7', [], { side: other, bot: 'heuristic2' }, { speed: 'fast', levelSetup: SHIPPED_LEVELS });
  return null;
}
afterEach(() => {
  reactAct(() => root?.unmount());
  root = null;
  computer = null;
  session = null;
});

const registeredVersion = () => findBot('mcts2')!.version;
const EXPECTED: Record<string, string> = { fast: '+sims=8', standard: '', thorough: '+sims=32' };

describe('useComputerOpponent with the real mcts2 at each level [APP-001, APP-003, APP-005]', () => {
  for (const level of ['fast', 'standard', 'thorough']) {
    it(`plays moves at level ${level}, recorded under the identity of that level`, async () => {
      root = createRoot(document.createElement('div'));
      await reactAct(async () => root!.render(createElement(Harness, { level })));
      const deadline = Date.now() + 50_000;
      while (Date.now() < deadline && (session?.actionCount ?? 0) < 4) await reactAct(() => new Promise<void>((r) => setTimeout(r, 50)));
      expect(computer!.error).toBeNull();
      expect(session!.actionCount).toBeGreaterThanOrEqual(4);
      expect(computer!.botVersion).toBe(`mcts2@${registeredVersion()}${EXPECTED[level]}`);
    }, 70_000);
  }
});
