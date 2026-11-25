import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import { canonicalJson } from '@asl/engine';
import type { Action, Engine } from '@asl/engine';
import { actionKey, decisionSample } from '../src/imitation';
import { positions } from './imitationPositions';

const act = (a: Record<string, unknown>): Action => ({ side: 'ge', decisionId: 'd1', ...a }) as Action;

describe('[IMD-001] action key', () => {
  it('[IMD-001] stable key: the same logical action with another decisionId, another side or another key order has the same key', () => {
    const a = act({ type: 'move.step', to: 'zR5', woods: true });
    const b = { woods: true, to: 'zR5', decisionId: 'd999', side: 'am', type: 'move.step' } as Action;
    expect(actionKey(a)).toBe(actionKey(b));
    const nested1 = act({ type: 'fire', decl: { units: ['u1'], sw: [], target: 'zI4' } });
    const nested2 = act({ decisionId: 'd7', type: 'fire', decl: { target: 'zI4', sw: [], units: ['u1'] } });
    expect(actionKey(nested1)).toBe(actionKey(nested2));
  });

  it('[IMD-001] the key is the canonical JSON of the action without decisionId and side', () => {
    const a = act({ type: 'move.step', to: 'zR5' });
    expect(actionKey(a)).toBe(canonicalJson({ type: 'move.step', to: 'zR5' }));
    expect(actionKey(a)).not.toContain('decisionId');
    expect(actionKey(a)).not.toContain('"side"');
  });

  it('[IMD-001] the same action in two different games (other seeds, other decision ids) has the same key', async () => {
    const sc = scenarioById('sk-s7')!;
    const g1 = newGame(sc, 'key-a', { los: 'grid' });
    const g2 = newGame(sc, 'key-b', { los: 'grid' });
    const d1 = g1.engine.currentDecision(g1.state)!;
    const d2 = g2.engine.currentDecision(g2.state)!;
    const l1 = g1.engine.legalActions(g1.state, d1.owner);
    const l2 = g2.engine.legalActions(g2.state, d2.owner);
    expect(l1.length).toBeGreaterThan(0);
    const keys2 = new Set(l2.map(actionKey));
    // the endPhase/endless actions that do not depend on dice are the same logical actions in both games
    const shared = l1.filter((a) => keys2.has(actionKey(a)));
    expect(shared.length).toBeGreaterThan(0);
    for (const a of shared) expect(actionKey({ ...a, decisionId: 'other', side: 'x' })).toBe(actionKey(a));
  });

  it('[IMD-001] key distinguishes actions: the unit list, the target and the type each change it', () => {
    const base = act({ type: 'move.start', units: ['a'] });
    expect(actionKey(act({ type: 'move.start', units: ['a', 'b'] }))).not.toBe(actionKey(base));
    expect(actionKey(act({ type: 'move.start', units: ['b'] }))).not.toBe(actionKey(base));
    expect(actionKey(act({ type: 'move.step', to: 'x1' }))).not.toBe(actionKey(act({ type: 'move.step', to: 'x2' })));
    expect(actionKey(act({ type: 'move.step', to: 'x1' }))).not.toBe(actionKey(act({ type: 'advance', to: 'x1' })));
    expect(actionKey(act({ type: 'fire', decl: { units: ['a'], sw: [], target: 'h1' } }))).not.toBe(
      actionKey(act({ type: 'fire', decl: { units: ['a'], sw: [], target: 'h2' } })),
    );
  });

  it('[IMD-001] the legal lists of real positions have no collisions (keys all distinct)', async () => {
    const ps = await positions('sk-s7', 12);
    for (const p of ps) {
      const s = decisionSample(p.engine, p.state, p.side);
      expect(s.keys).toHaveLength(s.legal.length);
      expect(new Set(s.keys).size).toBe(s.keys.length);
      expect(s.collisions).toEqual([]);
    }
  }, 60_000);
});

describe('[IMD-001] decision sample', () => {
  it('[IMD-001] legal is the true-state legal list, view is the redacted view, keys follow the order of legal', async () => {
    const [p] = await positions('sk-s7', 1);
    const s = decisionSample(p!.engine, p!.state, p!.side);
    expect(s.legal).toEqual(p!.engine.legalActions(p!.state, p!.side));
    expect(s.view).toEqual(redactState(p!.engine, p!.state, p!.side));
    expect(s.keys).toEqual(s.legal.map(actionKey));
  }, 60_000);

  it('[IMD-001] legal list from the true state: a legal action naming a piece the view hides is kept in legal, absent from view, no error', async () => {
    // lma-4 hides the German pieces from the American viewer (the first decision of the Rally Phase is the American one).
    const sc = scenarioById('lma-4')!;
    const { engine, state: s0 } = newGame(sc, 'hid', { los: 'grid' });
    let state = s0;
    let owner = engine.currentDecision(state)!.owner;
    let hidden: string | undefined;
    for (let i = 0; i < 300 && !state.result; i++) {
      const dec = engine.currentDecision(state)!;
      owner = dec.owner;
      const view = redactState(engine, state, owner);
      hidden = Object.keys(state.pieces).find((id) => !view.pieces[id] && state.pieces[id]!.side !== owner);
      const legal = engine.legalActions(state, owner);
      if (hidden !== undefined && legal.length > 0) break;
      hidden = undefined;
      state = engine.submit(state, legal[0]!).state;
    }
    expect(hidden).toBeDefined();
    // No rule of the 14 + 13 scenarios was found that lists an own-view-hidden piece (own pieces are never hidden from their owner), so a
    // stand-in engine appends one legal action naming the hidden piece: the sample must read the legal list from the engine, whatever it names.
    const named = act({ type: 'cc.declare', attacks: [{ attackers: [], targets: [hidden!] }], side: owner, decisionId: engine.currentDecision(state)!.id });
    const standIn = Object.create(engine) as Engine;
    standIn.legalActions = (st, side, types) => [...engine.legalActions(st, side, types), named];
    const sample = decisionSample(standIn, state, owner);
    expect(sample.legal.at(-1)).toEqual(named);
    expect(JSON.stringify(sample.legal.at(-1))).toContain(hidden!);
    expect(sample.view.pieces[hidden!]).toBeUndefined();
    expect(JSON.stringify(sample.view)).not.toContain(hidden!);
    expect(sample.keys).toHaveLength(sample.legal.length);
  }, 60_000);

  it('[IMD-001] collision: two actions of one legal list with the same key are reported, by index', () => {
    const { engine, state } = newGame(scenarioById('sk-s7')!, 'col', { los: 'grid' });
    const owner = engine.currentDecision(state)!.owner;
    const real = engine.legalActions(state, owner);
    expect(real.length).toBeGreaterThan(0);
    const other = { ...real[0]!, type: 'other.thing' } as Action;
    const dup = { ...real[0]!, decisionId: 'zzz' } as Action;
    const standIn = Object.create(engine) as Engine;
    standIn.legalActions = () => [real[0]!, other, dup];
    const s = decisionSample(standIn, state, owner);
    expect(s.keys[0]).toBe(s.keys[2]);
    expect(s.keys[1]).not.toBe(s.keys[0]);
    expect(s.collisions).toEqual([0, 2]);
  });

  it('[IMD-001] collision: no collision gives an empty list', () => {
    const { engine, state } = newGame(scenarioById('sk-s7')!, 'col', { los: 'grid' });
    const owner = engine.currentDecision(state)!.owner;
    expect(decisionSample(engine, state, owner).collisions).toEqual([]);
  });
});
