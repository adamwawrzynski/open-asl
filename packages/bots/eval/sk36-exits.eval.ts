/**
 * Diagnostic for the sk-s36 exclusion (read-only, one game: default Heuristic 2 as `ru` vs `pass`, seed d0): which units
 * exited and for how many VP. Reads the real final state of the game (eval only). Run from `packages/bots`, in the background:
 *   ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/sk36-exits.eval.ts --reporter=verbose
 */
import { it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { GameState } from '@asl/engine';
import { makeHeuristic2Bot, passBot } from '../src';
import { playMatch } from '../test/harness';
it('trace36', async () => {
  const sc = scenarioById('sk-s36')!;
  let last: GameState | null = null;
  const r = await playMatch({ scenario: sc, seed: 'd0', bots: { ru: makeHeuristic2Bot(), ge: passBot }, onDecision: (ev) => { last = ev.real; } });
  const st = last as unknown as GameState;
  console.log('RESULT', r.winner, r.reason, r.finalTurn, 'steps', r.steps, 'lastAction', JSON.stringify(r.actions[r.actions.length - 1]));
  console.log('EXITED', JSON.stringify(st.ext['sk1.exited']));
  const ex = (st.ext['sk1.exited'] as { unit: string; vp: number }[]).map((e) => ({ ...e, tank: /T3485|IS2/.test(e.unit) }));
  console.log('SPLIT', JSON.stringify({ infantryVp: ex.filter((e) => !e.tank).reduce((a, e) => a + e.vp, 0), tankVp: ex.filter((e) => e.tank).reduce((a, e) => a + e.vp, 0) }));
  console.log('LOCS', JSON.stringify(Object.values(st.pieces).filter((p) => p.side === 'ru').map((p) => `${p.defId}:${p.loc.kind}`).sort()));
});
