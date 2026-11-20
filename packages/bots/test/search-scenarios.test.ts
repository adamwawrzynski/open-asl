import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PLAYABLE_SCENARIOS, newGame, scenarioById, scenariosOfRuleset } from '@asl/content';
import { redactState } from '@asl/rules';
import type { GameState } from '@asl/engine';
import { rngFor } from '../src';
import { FALLBACK_SCENARIOS, SEARCH_SCENARIOS, isSearchScenario } from '../src/search/scenarios';

const SPIKE_DECISIONS = 40;

/**
 * FINDING (reported to the controller; the spec is not edited here): in these scenarios the view is NOT the whole state.
 * An Emplaced Gun and its crew (a 2-2-8 crew `*.228c.*` and its Gun `*.sw1`) are set up hidden (HIP, SK4 6.4; the default
 * placement hides them, so Heuristic 2 games hide them too), and `redactState` leaves hidden pieces of the other side out
 * of `pieces`. Only the `pieces` field differs; every other field equals. These cases stay failing (`it.fails`) and are
 * pinned to that single field below.
 */
const VIEW_DIFFERS = new Set<string>(['sk-s17', 'sk-s18', 'sk-s30', 'sk-s35', 'demo-gun-line']);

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
  it('lists the 19 search and the 8 fallback scenarios, disjoint, covering the 27 playable ones', () => {
    expect(SEARCH_SCENARIOS).toHaveLength(19);
    expect(FALLBACK_SCENARIOS).toHaveLength(8);
    const all = [...SEARCH_SCENARIOS, ...FALLBACK_SCENARIOS];
    expect(new Set(all).size).toBe(27);
    expect([...all].sort()).toEqual(scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS).map((s) => s.id).sort());
    expect(SEARCH_SCENARIOS).toEqual([
      'sk-s7', 'sk-s8', 'sk-s17', 'sk-s18', 'sk-s19', 'sk-s28', 'sk-s29', 'sk-s30', 'sk-s31', 'sk-s33', 'sk-s35',
      'lma-6', 'lma-7', 'lma-8', 'lma-9', 'lma-10', 'demo-crossroads', 'demo-gun-line', 'demo-armor',
    ]);
  });

  it('isSearchScenario agrees with the lists', () => {
    for (const id of SEARCH_SCENARIOS) expect(isSearchScenario(id)).toBe(true);
    for (const id of FALLBACK_SCENARIOS) expect(isSearchScenario(id)).toBe(false);
    expect(isSearchScenario('no-such-scenario')).toBe(false);
  });
});

describe('[SRC-001] the view is the whole state in every search scenario', () => {
  for (const id of SEARCH_SCENARIOS) {
    const title = `${id}: redactState equals the true state except rng for both sides (first ${SPIKE_DECISIONS} decisions)`;
    const body = () => {
      expect(spike(id, SPIKE_DECISIONS)).toEqual([]);
    };
    if (VIEW_DIFFERS.has(id)) it.fails(`[SRC-001] KNOWN FAILURE ${title}`, body);
    else it(`[SRC-001] ${title}`, body);
  }
});

describe('[SRC-001] FINDING: scenarios whose view hides HIP pieces', () => {
  for (const id of VIEW_DIFFERS) {
    it(`[SRC-001] ${id}: the only differing field is pieces, and the hidden pieces are HIP pieces of the other side`, () => {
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
          for (const p of Object.values(state.pieces)) {
            if (view.pieces[p.id]) continue;
            hiddenSeen++;
            expect(p.side).not.toBe(side);
            expect(p.tags['hip']).toBe(true);
          }
        }
        const dec = engine.currentDecision(state)!;
        const legal = engine.legalActions(state, dec.owner);
        state = engine.submit(state, legal[Math.floor(rand() * legal.length)]!).state;
      }
      expect(hiddenSeen).toBeGreaterThan(0);
    });
  }
});
