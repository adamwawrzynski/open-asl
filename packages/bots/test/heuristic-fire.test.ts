import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { PHASE_FIRE_MODE, UNKNOWN_DEF_ID, attackFp, buildAttack, firerLos, hexOf, iftColumn, otherSide, partLoc, redactState, statics, unitsAt, withoutSecrets } from '@asl/rules';
import type { FireDeclaration } from '@asl/rules';
import type { Action, Engine, GameState, Piece, QueryEnv, SideId } from '@asl/engine';
import { decide, randomBot, rngFor } from '../src';
import { DEFAULT_PARAMS, mergeParams } from '../src/heuristic/params';
import { expectedIftSeverity, infantryFireSeverity, scoreFireAction } from '../src/heuristic/fireScore';

interface Found {
  engine: Engine;
  state: GameState;
  side: SideId;
  legal: Action[];
  env: QueryEnv;
}

/** Play `scenario` randomly and return every decision (up to `limit` actions) for which `pick` holds. */
async function decisions(scenario: string, limit: number, pick: (legal: Action[]) => boolean, stopAtFirst: boolean): Promise<Found[]> {
  const sc = scenarioById(scenario)!;
  const { engine, state: s0 } = newGame(sc, 's', { los: 'grid' });
  const sessions = new Map<SideId, Awaited<ReturnType<typeof randomBot.start>>>();
  const rands = new Map<SideId, () => number>();
  for (const s of sc.sides) {
    sessions.set(s.side, await randomBot.start({ scenario: sc, side: s.side, engine, seed: 's' }));
    rands.set(s.side, rngFor('s', s.side, 'x'));
  }
  const out: Found[] = [];
  let state = s0;
  for (let i = 0; i < limit && !state.result; i++) {
    const side = engine.currentDecision(state)!.owner;
    const legal = engine.legalActions(state, side);
    if (pick(legal)) {
      out.push({ engine, state, side, legal, env: engine.env(redactState(engine, state, side)) });
      if (stopAtFirst) return out;
    }
    const a = await decide(engine, state, side, sessions.get(side)!, { rand: rands.get(side)! });
    state = engine.submit(state, a!).state;
  }
  return out;
}

const hasFire = (legal: Action[]) => legal.some((a) => a.type === 'fire');
const declOf = (a: Action) => a.decl as FireDeclaration;
const firers = (d: FireDeclaration) => [...d.units, ...d.sw];
const sameDirectors = (a: FireDeclaration, b: FireDeclaration) => JSON.stringify(a.directors ?? []) === JSON.stringify(b.directors ?? []);

describe('scoreFireAction', () => {
  it('scores every fire action of the first sk-s7 fire phase as a finite number >= 0, deterministically', async () => {
    const [d] = await decisions('sk-s7', 4000, hasFire, true);
    expect(d).toBeDefined();
    const { env, side, legal } = d!;
    for (const a of legal.filter((x) => x.type === 'fire')) {
      const s = scoreFireAction(env, side, a, DEFAULT_PARAMS);
      expect(s).not.toBeNull();
      expect(Number.isFinite(s!)).toBe(true);
      expect(s!).toBeGreaterThanOrEqual(0);
      expect(scoreFireAction(env, side, a, DEFAULT_PARAMS)).toBe(s);
    }
  });

  it('scores a larger group at least as high as a smaller one at the same target', async () => {
    // Legal pairs where one group's firers strictly contain the other's (same target and directors), if any appear.
    const found = await decisions('sk-s7', 800, hasFire, false);
    expect(found.length).toBeGreaterThan(0);
    let compared = 0;
    for (const { env, side, legal } of found) {
      const fires = legal.filter((a) => a.type === 'fire');
      for (const big of fires) {
        for (const small of fires) {
          const b = declOf(big);
          const s = declOf(small);
          if (b.target !== s.target || !sameDirectors(b, s)) continue;
          const bf = firers(b);
          const sf = firers(s);
          if (sf.length >= bf.length || !sf.every((id) => bf.includes(id))) continue;
          expect(scoreFireAction(env, side, big, DEFAULT_PARAMS)!).toBeGreaterThanOrEqual(scoreFireAction(env, side, small, DEFAULT_PARAMS)!);
          compared++;
        }
      }
      // A legal group of several units minus one of them: the same target, so the smaller group cannot score higher.
      for (const big of fires) {
        const b = declOf(big);
        if (b.units.length < 2) continue;
        const small = { ...big, decl: { ...b, units: b.units.slice(1) } };
        expect(scoreFireAction(env, side, big, DEFAULT_PARAMS)!).toBeGreaterThanOrEqual(scoreFireAction(env, side, small, DEFAULT_PARAMS)!);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(0);
  });

  it('returns null for non-fire actions', async () => {
    const [d] = await decisions('sk-s7', 4000, hasFire, true);
    const { env, side } = d!;
    expect(scoreFireAction(env, side, { type: 'move.step', side, decisionId: 'd', to: 'A1' }, DEFAULT_PARAMS)).toBeNull();
    expect(scoreFireAction(env, side, { type: 'endPhase', side, decisionId: 'd' }, DEFAULT_PARAMS)).toBeNull();
  });

  it('scales with wFire', async () => {
    const [d] = await decisions('sk-s7', 4000, hasFire, true);
    const { env, side, legal } = d!;
    const a = legal.find((x) => x.type === 'fire')!;
    const one = scoreFireAction(env, side, a, mergeParams({ wFire: 1 }))!;
    expect(scoreFireAction(env, side, a, mergeParams({ wFire: 2 }))!).toBeCloseTo(2 * one, 10);
    expect(scoreFireAction(env, side, a, mergeParams({ wFire: 0 }))).toBe(0);
  });

  it('scores ordnance shots (fire.ordnance, defFire.ordnance in sk-s18) as finite numbers >= 0, some above 0', async () => {
    for (const type of ['fire.ordnance', 'defFire.ordnance']) {
      const [d] = await decisions('sk-s18', 2000, (legal) => legal.some((a) => a.type === type), true);
      expect(d, type).toBeDefined();
      const { env, side, legal } = d!;
      const shots = legal.filter((a) => a.type === type);
      const scores = shots.map((a) => scoreFireAction(env, side, a, DEFAULT_PARAMS));
      for (const s of scores) {
        expect(s).not.toBeNull();
        expect(Number.isFinite(s!)).toBe(true);
        expect(s!).toBeGreaterThanOrEqual(0);
      }
      expect(Math.max(...scores.map((s) => s!))).toBeGreaterThan(0);
      // Farther from the same weapon never scores higher: the approximation divides by 1 + distance.
      const shot = shots[0]!.shot as { weapon: string; target: string };
      const farther = [...statics(env).map.hexes()].find((h) => distFromWeapon(env, shot.weapon, h.id) > distFromWeapon(env, shot.weapon, shot.target));
      expect(farther).toBeDefined();
      const near = scoreFireAction(env, side, shots[0]!, DEFAULT_PARAMS)!;
      const far = scoreFireAction(env, side, { ...shots[0]!, shot: { ...shot, target: farther!.id } }, DEFAULT_PARAMS)!;
      expect(far).toBeLessThanOrEqual(near);
    }
  });
});

function distFromWeapon(env: QueryEnv, weapon: string, hex: string): number {
  const st = statics(env);
  const at = hexOf(env.state, env.state.pieces[weapon]!)!;
  return st.map.distance(at, hex);
}

/** First legal `fire` action (with its decision) in `scenario` within `limit` actions for which `pick` holds. */
async function findFire(scenario: string, limit: number, pick: (f: Found, a: Action) => boolean): Promise<{ f: Found; a: Action } | undefined> {
  let hit: { f: Found; a: Action } | undefined;
  await decisions(scenario, limit, (legal) => legal.some((a) => a.type === 'fire'), false).then((all) => {
    for (const f of all) {
      const a = f.legal.find((x) => x.type === 'fire' && pick(f, x));
      if (a) {
        hit = { f, a };
        return;
      }
    }
  });
  return hit;
}

const prepAttack = (f: Found, a: Action) => buildAttack(f.env, declOf(a), PHASE_FIRE_MODE[f.env.state.phase] ?? 'prep', f.side);
const losClear = (f: Found, a: Action) => prepAttack(f, a).parts.every((p) => firerLos(f.env, partLoc(f.env, p), declOf(a)).clear);

describe('scoreFireAction targets', () => {
  it('scores 0 for a Location holding no enemy unit (only an unpossessed SW)', async () => {
    const hit = await findFire('sk-s18', 1500, (f, a) => {
      if (prepAttack(f, a).targets.length > 0) return false;
      // In the full (unredacted) state too there is no enemy unit there: nothing the attack could affect.
      const full = f.engine.env(f.state);
      return unitsAt(full, declOf(a).target, otherSide(f.state, f.side)).length === 0;
    });
    expect(hit).toBeDefined();
    const { f, a } = hit!;
    const there = Object.values(f.env.state.pieces).filter((p) => p.loc.kind === 'hex' && p.loc.hex === declOf(a).target && p.side !== f.side);
    expect(there.length).toBeGreaterThan(0);
    expect(scoreFireAction(f.env, f.side, a, DEFAULT_PARAMS)).toBe(0);
  });

  it('still scores a concealed ("?") target above 0', async () => {
    // No random playthrough of a Starter Kit scenario offers a fire action at a "?" stack within 1500 actions, so take a
    // real lone-SW shot with a clear LOS and put an enemy "?" stand-in (as `redactState` makes one) in its target Location.
    const hit = await findFire('sk-s18', 1500, (f, a) => prepAttack(f, a).targets.length === 0 && losClear(f, a) && iftColumn(f.env, attackFp(f.env, prepAttack(f, a))) !== null);
    expect(hit).toBeDefined();
    const { f, a } = hit!;
    const target = declOf(a).target;
    const enemy = otherSide(f.state, f.side);
    expect(scoreFireAction(f.env, f.side, a, DEFAULT_PARAMS)).toBe(0);
    const standIn: Piece = { id: `?:${enemy}:${target}`, defId: UNKNOWN_DEF_ID, side: enemy, loc: { kind: 'hex', hex: target }, tags: { concealed: true, counters: 1 } };
    const view = f.engine.env({ ...f.env.state, pieces: { ...f.env.state.pieces, [standIn.id]: standIn } });
    const s = scoreFireAction(view, f.side, a, DEFAULT_PARAMS)!;
    expect(s).toBeGreaterThan(0);
    // Scored at the halved Area Fire column, so no higher than the same shot at a known unit in the open would be.
    expect(s).toBeLessThanOrEqual(DEFAULT_PARAMS.wFire * expectedIftSeverity(view, iftColumn(view, attackFp(view, prepAttack(f, a))), -10));
  });
});

describe('IFT path', () => {
  it('matches expectedIftSeverity for a concrete shot and never needs the fallback', async () => {
    const found = await decisions('sk-s7', 4000, hasFire, false);
    let checked = 0;
    for (const f of found) {
      for (const a of f.legal.filter((x) => x.type === 'fire')) {
        // The non-catching IFT path must work for every legal fire action, and the score is exactly wFire times it.
        const sev = infantryFireSeverity(f.env, f.side, 'fire', declOf(a));
        expect(scoreFireAction(f.env, f.side, a, mergeParams({ wFire: 1 }))).toBeCloseTo(sev, 12);
        if (checked > 0 || !losClear(f, a)) continue;
        const attack = prepAttack(f, a);
        if (attack.targets.length !== 1 || f.env.query('fire.areaTargets', { attack }, [] as string[]).length > 0) continue;
        const column = iftColumn(f.env, attackFp(f.env, attack));
        if (column === null) continue;
        const drm = withoutSecrets(f.env.explain('fire.drm', { attack }, 0)).value + f.env.query('fire.unitDrm', { attack, unit: attack.targets[0]! }, 0);
        expect(sev).toBeCloseTo(expectedIftSeverity(f.env, column, drm), 12);
        expect(sev).toBeGreaterThan(0);
        checked++;
      }
    }
    expect(checked).toBe(1);
  });
});

describe('expectedIftSeverity', () => {
  it('matches hand calculations on the 4 FP column', async () => {
    const [d] = await decisions('sk-s7', 4000, hasFire, true);
    // DR 2 KIA(5), 3 K(4), 4 2MC(3), 5 1MC(3), 6 NMC(3), 7 PTC(1), 8+ none: (4 + 6 + 9 + 12 + 15 + 6) / 36.
    expect(expectedIftSeverity(d!.env, 4, 0)).toBeCloseTo(52 / 36, 10);
    expect(expectedIftSeverity(d!.env, 4, 1)).toBeCloseTo(35 / 36, 10);
  });

  it('never falls with a higher column and never rises with a higher DRM (better cover)', async () => {
    const [d] = await decisions('sk-s7', 4000, hasFire, true);
    const { env } = d!;
    const cols = statics(env).tables.iftColumns;
    for (let drm = -4; drm <= 6; drm++) {
      let prev = -Infinity;
      for (const c of cols) {
        const s = expectedIftSeverity(env, c, drm);
        expect(Number.isFinite(s)).toBe(true);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(5);
        expect(s).toBeGreaterThanOrEqual(prev);
        prev = s;
        expect(expectedIftSeverity(env, c, drm + 1)).toBeLessThanOrEqual(s);
      }
    }
    // The heaviest column in the open does real damage; null (below the first column) does none.
    expect(expectedIftSeverity(env, cols[cols.length - 1]!, 0)).toBeGreaterThan(0);
    expect(expectedIftSeverity(env, null, 0)).toBe(0);
  });
});
