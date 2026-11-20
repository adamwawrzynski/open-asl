import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PLAYABLE_SCENARIOS, newGame, scenarioById, scenariosOfRuleset } from '@asl/content';
import { redactState } from '@asl/rules';
import type { GameState } from '@asl/engine';
import { rngFor } from '../src';
import { FALLBACK_SCENARIOS, SEARCH_SCENARIOS, isSearchScenario } from '../src/search/scenarios';

const SPIKE_DECISIONS = 40;

/**
 * The five scenarios in which an emplaced gun crew starts hidden (HIP, SK4 6.4; the default placement hides them, so
 * Heuristic 2 games hide them too). `redactState` leaves hidden pieces of the other side out of `pieces`, so the view is
 * not the whole state there: they are in the fallback set (SRC-001).
 */
const HIP_SCENARIOS = ['sk-s17', 'sk-s18', 'sk-s30', 'sk-s35', 'demo-gun-line'];

/** Top-level `GameState` fields in which `view` differs from `state`, ignoring `rng`. */
function differingFields(view: GameState, state: GameState): string[] {
  const keys = new Set([...Object.keys(view), ...Object.keys(state)]);
  const out: string[] = [];
  for (const k of keys) {
    if (k === 'rng') continue;
    if (!isDeepStrictEqual((view as unknown as Record<string, unknown>)[k], (state as unknown as Record<string, unknown>)[k])) out.push(k);
  }
  return out;
}

/** Plays the first `n` decisions with the seeded random driver; returns the differing fields per (step, side) found. */
function spike(id: string, n: number): string[] {
  const sc = scenarioById(id)!;
  const { engine, state: s0 } = newGame(sc, 'src001-spike', { los: 'grid' });
  const rand = rngFor('src001-spike', 'driver', 'random');
  const found: string[] = [];
  let state = s0;
  for (let step = 0; step < n && !state.result; step++) {
    for (const side of sc.sides.map((s) => s.side)) {
      const diff = differingFields(redactState(engine, state, side), state);
      if (diff.length > 0) found.push(`step ${step} side ${side}: ${diff.join(',')}`);
    }
    const dec = engine.currentDecision(state);
    if (!dec) break;
    const legal = engine.legalActions(state, dec.owner);
    if (legal.length === 0) break;
    state = engine.submit(state, legal[Math.floor(rand() * legal.length)]!).state;
  }
  return found;
}

describe('search scenario sets', () => {
  it('lists the 14 search and the 13 fallback scenarios, disjoint, covering the 27 playable ones', () => {
    expect(SEARCH_SCENARIOS).toHaveLength(14);
    expect(FALLBACK_SCENARIOS).toHaveLength(13);
    const all = [...SEARCH_SCENARIOS, ...FALLBACK_SCENARIOS];
    expect(new Set(all).size).toBe(27);
    expect([...all].sort()).toEqual(scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS).map((s) => s.id).sort());
    expect(SEARCH_SCENARIOS).toEqual([
      'sk-s7', 'sk-s8', 'sk-s19', 'sk-s28', 'sk-s29', 'sk-s31', 'sk-s33',
      'lma-6', 'lma-7', 'lma-8', 'lma-9', 'lma-10', 'demo-crossroads', 'demo-armor',
    ]);
    expect([...FALLBACK_SCENARIOS].sort()).toEqual(
      ['lma-2', 'lma-4', 'sk-s34', 'sk-s36', 'demo-jungle', 'demo-pacific', 'lma-5', 'sk-s32', ...HIP_SCENARIOS].sort(),
    );
  });

  it('isSearchScenario agrees with the lists', () => {
    for (const id of SEARCH_SCENARIOS) expect(isSearchScenario(id)).toBe(true);
    for (const id of FALLBACK_SCENARIOS) expect(isSearchScenario(id)).toBe(false);
    expect(isSearchScenario('no-such-scenario')).toBe(false);
  });
});

describe('[SRC-001] the view is the whole state in every search scenario', () => {
  for (const id of SEARCH_SCENARIOS) {
    it(`[SRC-001] ${id}: redactState equals the true state except rng for both sides (first ${SPIKE_DECISIONS} decisions)`, () => {
      expect(spike(id, SPIKE_DECISIONS)).toEqual([]);
    });
  }
});

describe('[SRC-001] scenarios whose view hides HIP pieces are in the fallback set', () => {
  for (const id of HIP_SCENARIOS) {
    it(`[SRC-001] ${id}: the view differs only by HIP pieces of the other side (fallback justification)`, () => {
      expect(FALLBACK_SCENARIOS).toContain(id);
      expect(isSearchScenario(id)).toBe(false);
      const sc = scenarioById(id)!;
      const { engine, state: s0 } = newGame(sc, 'src001-spike', { los: 'grid' });
      const rand = rngFor('src001-spike', 'driver', 'random');
      let state = s0;
      let hiddenSeen = 0;
      for (let step = 0; step < SPIKE_DECISIONS && !state.result; step++) {
        for (const side of sc.sides.map((s) => s.side)) {
          const view = redactState(engine, state, side);
          const diff = differingFields(view, state);
          expect(diff.every((f) => f === 'pieces')).toBe(true);
          const rest = { ...state.pieces };
          for (const p of Object.values(state.pieces)) {
            if (view.pieces[p.id]) continue;
            hiddenSeen++;
            expect(p.side).not.toBe(side);
            expect(p.tags['hip']).toBe(true);
            delete rest[p.id];
          }
          // Nothing else differs: without the hidden hip pieces the true `pieces` equal the view's (no stand-in, no change).
          expect(view.pieces).toEqual(rest);
        }
        const dec = engine.currentDecision(state)!;
        const legal = engine.legalActions(state, dec.owner);
        state = engine.submit(state, legal[Math.floor(rand() * legal.length)]!).state;
      }
      expect(hiddenSeen).toBeGreaterThan(0);
    });
  }
});
