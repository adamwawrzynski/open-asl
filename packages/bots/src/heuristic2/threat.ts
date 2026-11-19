/**
 * Threat map of the Heuristic 2 bot: how much enemy fire a hex draws. Built only from what the redacted view shows
 * (visible enemy units and "?" stand-ins), the counters' printed FP / range and the rules' own LOS and TEM queries.
 */
import type { HexId, PieceId, QueryEnv, SideId } from '@asl/engine';
import { UNKNOWN_DEF_ID, iftColumn, isBroken, isPinned, statics } from '@asl/rules';
import { expectedIftSeverity } from '../heuristic/fireScore';
import type { Heuristic2Params } from './params';

/** Normal range assumed for a "?" stand-in and for a vehicle's machine guns. */
const DEFAULT_RANGE = 6;

/** The enemy units in one hex of the map, as far as the view shows them. */
export interface EnemyStack {
  hex: HexId;
  /** Visible units and "?" stand-ins, sorted by id. */
  units: PieceId[];
  /** Printed fire power of the stack (a stand-in counts `pStandInFp`). */
  fp: number;
  /** Normal range of the stack: the longest of its units. */
  range: number;
  /** Every unit is pinned or broken. */
  suppressed: boolean;
  /** The stack holds a "?" stand-in. */
  standIn: boolean;
}

/** Visible enemy units and "?" stand-ins on the map, grouped by hex and sorted by hex id (guns, SW and wrecks excluded). */
export function enemyStacks(env: QueryEnv, side: SideId, p: Heuristic2Params): EnemyStack[] {
  const counters = statics(env).counters;
  const byHex = new Map<HexId, EnemyStack>();
  const ids = Object.keys(env.state.pieces).sort();
  for (const id of ids) {
    const pc = env.state.pieces[id]!;
    if (pc.side === side || pc.loc.kind !== 'hex' || pc.tags['wreck'] === true) continue;
    let fp = 0;
    let range = 0;
    let standIn = false;
    if (pc.defId === UNKNOWN_DEF_ID) {
      fp = p.pStandInFp;
      range = DEFAULT_RANGE;
      standIn = true;
    } else {
      const d = counters[pc.defId];
      if (!d) continue;
      if (d.kind === 'squad' || d.kind === 'hs' || d.kind === 'crew') {
        fp = d.fp;
        range = d.range;
      } else if (d.kind === 'vehicle') {
        fp = (d.mg.bmg ?? 0) + (d.mg.cmg ?? 0);
        range = DEFAULT_RANGE;
      } else if (d.kind !== 'leader') continue;
    }
    const hex = pc.loc.hex;
    let st = byHex.get(hex);
    if (!st) {
      st = { hex, units: [], fp: 0, range: 0, suppressed: true, standIn: false };
      byHex.set(hex, st);
    }
    st.units.push(id);
    st.fp += fp;
    st.range = Math.max(st.range, range);
    st.standIn ||= standIn;
    if (standIn || !(isPinned(pc) || isBroken(pc))) st.suppressed = false;
  }
  return [...byHex.values()].sort((a, b) => (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0));
}

export interface ThreatMap {
  /** Expected IFT severity (0..5, summed over the enemy stacks) of the fire a unit in `hex` draws. */
  at(hex: HexId): number;
  /** The enemy stack hexes that fire at `hex`: clear LOS and within TWICE their range (half FP beyond one range), not only within range. */
  sources(hex: HexId): HexId[];
}

/**
 * Lazy, memoised threat map: `at(h) = sum over stacks s of factor_s * expectedIftSeverity(column(fp'_s), TEM(h))`, with
 * `fp' = fp` within `range`, `fp / 2` within twice the range and nothing beyond; `factor` is `pSuppressedThreatFactor`
 * for a suppressed stack, else 1. Only stacks with a clear LOS to `h` count.
 */
export function buildThreatMap(env: QueryEnv, side: SideId, p: Heuristic2Params, enemies?: readonly EnemyStack[]): ThreatMap {
  const map = statics(env).map;
  const stacks = enemies ?? enemyStacks(env, side, p);
  const los = new Map<string, boolean>();
  const clear = (from: HexId, to: HexId): boolean => {
    if (from === to) return true;
    const key = `${from}|${to}`;
    let c = los.get(key);
    if (c === undefined) {
      c = env.query('los.trace', { from, to }, { clear: true, hindrance: 0, parts: [] }).clear;
      los.set(key, c);
    }
    return c;
  };
  /** The firing stacks of `hex` with the FP they fire at it. */
  const firing = new Map<HexId, { stack: EnemyStack; fp: number }[]>();
  const firersOf = (hex: HexId) => {
    let list = firing.get(hex);
    if (list) return list;
    list = [];
    if (map.hex(hex)) {
      for (const s of stacks) {
        if (s.fp <= 0 || s.range <= 0) continue;
        const d = map.distance(s.hex, hex);
        const fp = d <= s.range ? s.fp : d <= 2 * s.range ? s.fp / 2 : 0;
        if (fp > 0 && clear(s.hex, hex)) list.push({ stack: s, fp });
      }
    }
    firing.set(hex, list);
    return list;
  };
  const threat = new Map<HexId, number>();
  return {
    at(hex) {
      let v = threat.get(hex);
      if (v !== undefined) return v;
      v = 0;
      const list = firersOf(hex);
      if (list.length > 0) {
        const tem = env.query('hex.tem', { hex }, 0);
        for (const { stack, fp } of list) {
          const factor = stack.suppressed ? p.pSuppressedThreatFactor : 1;
          v += factor * expectedIftSeverity(env, iftColumn(env, fp), tem);
        }
      }
      threat.set(hex, v);
      return v;
    },
    sources: (hex) => firersOf(hex).map((f) => f.stack.hex),
  };
}
