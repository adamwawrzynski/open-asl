/**
 * Path planner of the Heuristic 2 bot: Dijkstra over the map hexes with the rules' real `move.cost` and a penalty for the
 * enemy fire along the way (`ThreatMap`).
 */
import type { HexId, PieceId, QueryEnv, SideId } from '@asl/engine';
import { statics } from '@asl/rules';
import type { Heuristic2Params } from './params';
import { enemyStacks } from './threat';
import type { EnemyStack, ThreatMap } from './threat';

/** MF a stack has per turn: the smallest `unit.mf` of its units (0 for no units). */
export function mfPerTurn(env: QueryEnv, units: PieceId[]): number {
  if (units.length === 0) return 0;
  return Math.min(...units.map((u) => env.query('unit.mf', { unit: u, stack: units, doubleTime: false }, 0)));
}

export interface PathQuery {
  units: PieceId[];
  /** A map hex, or the off-board entry hex of the stack. */
  from: HexId;
  goals: HexId[];
  threat: ThreatMap;
  /**
   * The enemy stacks of the view, when the caller already has them (one `enemyStacks` per decision, shared with the
   * threat map); computed here when absent.
   */
  enemies?: readonly EnemyStack[];
}

export interface PathResult {
  reachable: boolean;
  goal: HexId | null;
  /** From `from` to `goal`, both included. */
  hexes: HexId[];
  /** MF the whole path costs (each step capped at one turn's MF). */
  mf: number;
  /** MF plus the weighted threat of every hex entered. */
  cost: number;
  /**
   * `ceil(mf / mfPerTurn)`; 0 at a goal. A LOWER bound on the turns the walk takes: an MF remainder that cannot pay
   * for the next hex is wasted at a turn boundary, so the real walk may need more turns.
   */
  turnsNeeded: number;
}

/** The shared "no path" result: frozen (with its `hexes`), so a caller cannot corrupt every later unreachable answer. */
const UNREACHABLE: Readonly<PathResult> = Object.freeze({
  reachable: false,
  goal: null,
  hexes: Object.freeze([] as HexId[]) as HexId[],
  mf: Infinity,
  cost: Infinity,
  turnsNeeded: Infinity,
});

interface Entry {
  hex: HexId;
  cost: number;
}

const before = (x: Entry, y: Entry): boolean => x.cost < y.cost || (x.cost === y.cost && x.hex < y.hex);

/** Binary min-heap on (cost, hex id): equal costs pop in hex id order. */
class Heap {
  private readonly a: Entry[] = [];

  push(e: Entry): void {
    const a = this.a;
    a.push(e);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(a[i]!, a[p]!)) break;
      [a[i], a[p]] = [a[p]!, a[i]!];
      i = p;
    }
  }

  pop(): Entry | undefined {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (top === undefined || last === undefined) return top;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && before(a[l]!, a[m]!)) m = l;
        if (r < a.length && before(a[r]!, a[m]!)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Cheapest route of the stack from `q.from` to the nearest (by weighted cost) of `q.goals`. An edge costs the largest
 * `move.cost` among the units, capped at one turn's MF (a hex dearer than that is still enterable on a full turn), plus
 * `wPathExposure` times the threat of the hex entered; a non-finite cost is impassable, as is a hex holding a visible
 * enemy unit or "?" stand-in (unless it is a goal). A path from an off-board hex starts with the entry onto the map.
 */
export function findPath(env: QueryEnv, side: SideId, q: PathQuery, p: Heuristic2Params): PathResult {
  const map = statics(env).map;
  const goals = new Set(q.goals);
  const offboard = !map.hex(q.from) && !!map.offboardHex(q.from);
  if (q.units.length === 0 || (!offboard && !map.hex(q.from)) || goals.size === 0) return UNREACHABLE;
  const perTurn = mfPerTurn(env, q.units);

  const prev = new Map<HexId, HexId | null>([[q.from, null]]);
  const finish = (hex: HexId, mf: number, cost: number): PathResult => {
    const hexes: HexId[] = [];
    for (let h: HexId | null | undefined = hex; h !== null && h !== undefined; h = prev.get(h)) hexes.push(h);
    hexes.reverse();
    return { reachable: true, goal: hex, hexes, mf, cost, turnsNeeded: mf <= 0 ? 0 : Math.ceil(mf / perTurn) };
  };
  if (!offboard && goals.has(q.from)) return finish(q.from, 0, 0);
  // A stack that cannot move at all (no MF) never gets anywhere else.
  if (perTurn <= 0) return UNREACHABLE;

  const blocked = new Set((q.enemies ?? enemyStacks(env, side, p)).map((s) => s.hex));
  const edgeMf = (from: HexId, to: HexId): number => {
    let worst = 0;
    for (const u of q.units) {
      const c =
        offboard && from === q.from
          ? env.query('move.cost', { unit: u, from: null, off: from, to, viaRoad: false }, Infinity)
          : env.query('move.cost', { unit: u, from, to, viaRoad: false }, Infinity);
      if (!Number.isFinite(c)) return Infinity;
      worst = Math.max(worst, c);
    }
    return Math.min(worst, perTurn);
  };

  const best = new Map<HexId, number>([[q.from, 0]]);
  const mfAt = new Map<HexId, number>([[q.from, 0]]);
  const done = new Set<HexId>();
  const heap = new Heap();
  heap.push({ hex: q.from, cost: 0 });
  for (let e = heap.pop(); e !== undefined; e = heap.pop()) {
    if (done.has(e.hex)) continue;
    done.add(e.hex);
    if (goals.has(e.hex)) return finish(e.hex, mfAt.get(e.hex)!, e.cost);
    const next = offboard && e.hex === q.from ? map.offboardNeighbors(e.hex).onboard : map.neighbors(e.hex);
    for (const to of next) {
      if (done.has(to) || !map.hex(to)) continue;
      if (blocked.has(to) && !goals.has(to)) continue;
      if (!env.query('hex.inPlay', { hex: to }, true)) continue;
      const mf = edgeMf(e.hex, to);
      if (!Number.isFinite(mf)) continue;
      const cost = e.cost + mf + p.wPathExposure * q.threat.at(to);
      const old = best.get(to);
      // Equal costs keep the first label found: hexes pop in (cost, hex id) order and neighbours come in the map's fixed
      // order, so the result is deterministic.
      if (old === undefined || cost < old) {
        best.set(to, cost);
        mfAt.set(to, mfAt.get(e.hex)! + mf);
        prev.set(to, e.hex);
        heap.push({ hex: to, cost });
      }
    }
  }
  return UNREACHABLE;
}
