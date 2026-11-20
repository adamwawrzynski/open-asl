import { describe, expect, it } from 'vitest';
import type { Engine, GameState, Piece } from '@asl/engine';
import { moveState } from '../src/sk1/movement';
import { sk2CoreModules } from '../src/sk2';
import { sk3CoreModules } from '../src/sk3';
import { defaultVca } from '../src/sk3/vehicles';
import { COUNTERS, RU_VS_GE, act, makeEngine } from './fixtures';

/*
 * A scenario force that enters "having already expended" MP or MF (S36: AFV enter with half their MP spent, `mpSpent: 'half'`).
 * The card's amount is resolved to a number per counter when the pieces are created: 'half' applies to vehicles only
 * (Infantry keep their full MF) and rounds the spent amount up (the unit keeps the smaller remainder).
 */

const extra = [...sk2CoreModules, ...sk3CoreModules];
type MapApi = { offboard(e: string): { id: string }[]; offboardNeighbors(h: string): { onboard: string[] } };
const mapOf = (engine: Engine, state: GameState) => (engine.env(state) as unknown as { statics: { map: MapApi } }).statics.map;

const enterGame = (setup: Record<string, unknown>) =>
  makeEngine({
    pieces: [],
    extra,
    startPhase: 'MPh',
    scenario: {
      ...RU_VS_GE,
      forces: [
        {
          id: 'ru',
          side: 'ru',
          units: [
            { def: 'ru.447', count: 2 },
            { def: 'ru.T34M43', count: 1 },
            { def: 'ru.T34M41', count: 1 },
          ],
          setup: { kind: 'enter', turn: 1, edge: 'N', ...setup },
        },
      ],
    } as never,
  });

const units = (s: GameState): Piece[] => Object.values(s.pieces).filter((p) => ['ru.447', 'ru.T34M43', 'ru.T34M41'].includes(p.defId));
const byDef = (s: GameState, def: string): Piece[] => Object.values(s.pieces).filter((p) => p.defId === def).sort((a, b) => (a.id < b.id ? -1 : 1));

/** Puts a piece in an offboard hex of the north edge, with the VCA a vehicle entering there would have. */
const placed = (engine: Engine, state: GameState, id: string, vehicle: boolean) => {
  const off = mapOf(engine, state).offboard('N')[5]!;
  const p = state.pieces[id]!;
  const vca = vehicle ? defaultVca(engine.env(state), off.id) : undefined;
  const tags = vehicle ? { ...p.tags, vca, ca: vca!, motion: true } : p.tags;
  return { off, state: { ...state, pieces: { ...state.pieces, [id]: { ...p, loc: { kind: 'offboard' as const, edge: 'N', hex: off.id }, tags } } } as GameState };
};

describe("entering with MP/MF already expended (sk-s36 'half')", () => {
  it("resolves 'half' to a number per vehicle (not rounded) and leaves Infantry untouched", () => {
    const { state } = enterGame({ mpSpent: 'half' });
    expect(byDef(state, 'ru.T34M43')[0]!.tags['entryMfSpent']).toBe(8);
    // 17 MP: half is 8.5 (a fraction stays, as it always did for vehicles).
    expect(byDef(state, 'ru.T34M41')[0]!.tags['entryMfSpent']).toBe(8.5);
    for (const p of units(state)) {
      const d = COUNTERS[p.defId]!;
      if (d.kind === 'vehicle') expect(p.tags['entryMfSpent']).toBe(d.mp / 2);
    }
    for (const p of byDef(state, 'ru.447')) expect(p.tags['entryMfSpent']).toBeUndefined();
    for (const p of Object.values(state.pieces)) expect(typeof p.tags['entryMfSpent']).not.toBe('string');
  });

  it('a vehicle entering with half its MP spent can spend no more than the remainder', () => {
    const { engine, state: s0 } = enterGame({ mpSpent: 'half' });
    const id = byDef(s0, 'ru.T34M41')[0]!.id;
    const { state } = placed(engine, s0, id, true);
    let s = act(engine, state, { type: 'vmove.start', vehicle: id }).state;
    const ms = moveState(engine.env(s))!;
    expect(ms.allowance[id]).toBe(17);
    expect(ms.spent[id]).toBe(8.5);
    // Walk on at every opportunity: the total never passes the allowance, and it runs out.
    for (let i = 0; i < 40; i++) {
      const step = engine.legalActions(s, 'ru').find((a) => a.type === 'move.step');
      if (!step) break;
      s = act(engine, s, { type: 'move.step', to: step['to'] as string }).state;
      expect(moveState(engine.env(s))!.spent[id]).toBeLessThanOrEqual(17);
    }
    expect(moveState(engine.env(s))!.spent[id]).toBeLessThanOrEqual(17);
    expect(engine.legalActions(s, 'ru').filter((a) => a.type === 'move.step').length).toBe(0);
  });

  it('Infantry of the same force keep their full MF', () => {
    const { engine, state: s0 } = enterGame({ mpSpent: 'half' });
    const id = byDef(s0, 'ru.447')[0]!.id;
    const { state } = placed(engine, s0, id, false);
    const s = act(engine, state, { type: 'move.start', units: [id] }).state;
    const ms = moveState(engine.env(s))!;
    expect(ms.spent[id]).toBe(0);
    expect(Number.isFinite(ms.spent[id]!)).toBe(true);
  });

  it('a numeric mfSpent is applied to every counter of the force exactly as before', () => {
    const { engine, state: s0 } = enterGame({ mfSpent: 2 });
    for (const p of units(s0)) expect(p.tags['entryMfSpent']).toBe(2);
    const id = byDef(s0, 'ru.447')[0]!.id;
    const { state } = placed(engine, s0, id, false);
    const s = act(engine, state, { type: 'move.start', units: [id] }).state;
    expect(moveState(engine.env(s))!.spent[id]).toBe(2);
  });

  it('a numeric mpSpent is applied as before, and none leaves no tag', () => {
    const a = enterGame({ mpSpent: 5 }).state;
    for (const p of units(a)) expect(p.tags['entryMfSpent']).toBe(5);
    const b = enterGame({}).state;
    for (const p of units(b)) expect(p.tags).not.toHaveProperty('entryMfSpent');
  });

  it('entering twice from the same seed gives identical state', () => {
    const a = enterGame({ mpSpent: 'half' }).state;
    const b = enterGame({ mpSpent: 'half' }).state;
    expect(b).toEqual(a);
  });
});
