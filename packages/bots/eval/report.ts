/**
 * Pure acceptance report of Heuristic 2: criteria C0..C6 and the per-scenario win-rate table, computed from the
 * `MatchSummary` records of `acceptance.eval.ts`. No I/O, no randomness.
 *
 * Which games feed which criterion (the bots are told apart by their ids: `heuristic2`, `heuristic` = R1, `pass`, `random`):
 *   C0             the number of games that threw or played an illegal action (the `errors` count passed to `summarise`).
 *   C1a, C1b, C3   Heuristic 2 as the attacker vs `pass` / `random`; scenarios whose attacker side is excluded are left out.
 *   C2             Heuristic 2 as the defender vs the `pass` attacker, every scenario.
 *   C4a, C4b       Heuristic 2 vs R1 in both seatings (C4a) and R1 vs R1 (C4b baseline); both seatings of a scenario whose
 *                  attacker side is excluded are left out (the attacker's goal is out of reach there, so the defender's
 *                  win would only inflate the share).
 *   C5a, C5b, C6   every game Heuristic 2 plays, excluded scenarios included (a cap, a runaway game or idle moves are
 *                  failures wherever they happen).
 */
import { wilsonLower } from '../test/harness';
import type { MatchSummary } from '../test/harness';
import type { ExcludedPair } from '../src/heuristic2/excluded';
import type { SideId } from '@asl/engine';

export interface Criterion {
  id: string;
  text: string;
  value: string;
  pass: boolean;
}

export interface ScenarioRow {
  scenario: string;
  attacker: SideId;
  excluded: boolean;
  vsPassAtt: number;
  vsPassDef: number;
  vsRandomAtt: number;
  vsRandomDef: number;
  vsR1Att: number;
  vsR1Def: number;
  r1VsR1Att: number;
}

export interface AcceptanceReport {
  criteria: Criterion[];
  /** Win rates in [0, 1] of Heuristic 2 (R1 for `r1VsR1Att`); `NaN` when the matchup has no game in the scenario. */
  perScenario: ScenarioRow[];
}

const H2 = 'heuristic2';
const R1 = 'heuristic';
const EPS = 1e-9;

/** One game with the side and bot of the attacker and of the defender resolved. */
interface Game {
  r: MatchSummary;
  attSide: SideId;
  defSide: SideId;
  att: string;
  def: string;
}

function resolve(r: MatchSummary): Game {
  const attSide = r.attacker;
  const defSide = Object.keys(r.bots).find((s) => s !== attSide) ?? attSide;
  return { r, attSide, defSide, att: r.bots[attSide] ?? '', def: r.bots[defSide] ?? '' };
}

const matchup = (g: Game, att: string, def: string): boolean => g.att === att && g.def === def;
const attackerWon = (g: Game): boolean => g.r.winner === g.attSide;
const defenderWon = (g: Game): boolean => g.r.winner === g.defSide;
const rate = (k: number, n: number): number => (n === 0 ? NaN : k / n);
const f2 = (x: number): string => (Number.isNaN(x) ? 'n/a' : x.toFixed(2));
const f3 = (x: number): string => (Number.isNaN(x) ? 'n/a' : x.toFixed(3));

function tally(games: Game[], won: (g: Game) => boolean): { wins: number; n: number; rate: number } {
  const wins = games.filter(won).length;
  return { wins, n: games.length, rate: rate(wins, games.length) };
}

/** `errors` is the number of games that threw (thrown or illegal action); it is not part of `records`. */
export function summarise(records: MatchSummary[], excluded: readonly ExcludedPair[], errors = 0): AcceptanceReport {
  const all = records.map(resolve);
  const isExcluded = (g: Game): boolean => excluded.some((e) => e.scenario === g.r.scenarioId && e.side === g.attSide);
  const kept = all.filter((g) => !isExcluded(g));

  const h2AttPass = kept.filter((g) => matchup(g, H2, 'pass'));
  const h2AttRandom = kept.filter((g) => matchup(g, H2, 'random'));
  const h2DefPass = all.filter((g) => matchup(g, 'pass', H2));
  const h2AttR1 = kept.filter((g) => matchup(g, H2, R1));
  const h2DefR1 = kept.filter((g) => matchup(g, R1, H2));
  const r1R1 = kept.filter((g) => matchup(g, R1, R1));
  const h2Games = all.filter((g) => g.att === H2 || g.def === H2);

  const byScenario = (games: Game[]): Map<string, Game[]> => {
    const m = new Map<string, Game[]>();
    for (const g of games) m.set(g.r.scenarioId, [...(m.get(g.r.scenarioId) ?? []), g]);
    return m;
  };
  const criteria: Criterion[] = [];

  // C0: no game errors.
  criteria.push({ id: 'C0', text: 'no game errors (thrown/illegal)', value: `${errors} error(s)`, pass: errors === 0 });

  // C1a / C1b: the attacker vs pass.
  const c1 = byScenario(h2AttPass);
  const c1Rates = [...c1.entries()].map(([sc, gs]) => ({ sc, ...tally(gs, attackerWon) })).sort((a, b) => (a.sc < b.sc ? -1 : 1));
  const c1Failing = c1Rates.filter((x) => x.rate < 0.9 - EPS);
  const c1Min = c1Rates.reduce<(typeof c1Rates)[number] | undefined>((m, x) => (!m || x.rate < m.rate ? x : m), undefined);
  criteria.push({
    id: 'C1a',
    text: 'attacker vs pass >= 0.90 in every non-excluded scenario',
    value: c1Rates.length === 0 ? 'no games' : c1Failing.length === 0 ? `min ${f2(c1Min!.rate)} (${c1Min!.sc})` : `${c1Failing.length} below: ${c1Failing.map((x) => `${x.sc} ${f2(x.rate)}`).join(', ')}`,
    pass: c1Rates.length > 0 && c1Failing.length === 0,
  });
  const c1b = tally(h2AttPass, attackerWon);
  criteria.push({ id: 'C1b', text: 'attacker vs pass >= 0.85 overall (non-excluded)', value: f2(c1b.rate), pass: c1b.n > 0 && c1b.rate >= 0.85 - EPS });

  // C2: the defender vs pass.
  const c2 = tally(h2DefPass, defenderWon);
  criteria.push({ id: 'C2', text: 'defender vs pass = 1.0', value: `${c2.wins}/${c2.n} (${f3(c2.rate)})`, pass: c2.n > 0 && c2.wins === c2.n });

  // C3: the attacker vs random.
  const c3 = tally(h2AttRandom, attackerWon);
  const c3Scen = [...byScenario(h2AttRandom).values()].map((gs) => tally(gs, attackerWon).rate);
  const c3Ok = c3Scen.filter((x) => x >= 0.5 - EPS).length;
  criteria.push({
    id: 'C3',
    text: 'attacker vs random >= 0.60 overall (info: scenarios >= 0.50, target >= 15)',
    value: `${f2(c3.rate)}; scenarios >= 0.50: ${c3Ok}/${c3Scen.length}`,
    pass: c3.n > 0 && c3.rate >= 0.6 - EPS,
  });

  // C4a: the H2 share of the games vs R1, both seatings.
  const h2WinsVsR1 = h2AttR1.filter(attackerWon).length + h2DefR1.filter(defenderWon).length;
  const nVsR1 = h2AttR1.length + h2DefR1.length;
  const lower = wilsonLower(h2WinsVsR1, nVsR1);
  criteria.push({
    id: 'C4a',
    text: 'Heuristic 2 win share vs R1 over both seatings: Wilson lower bound > 0.5',
    value: `${f3(rate(h2WinsVsR1, nVsR1))} (${h2WinsVsR1}/${nVsR1}), Wilson lower ${f3(nVsR1 === 0 ? NaN : lower)}`,
    pass: nVsR1 > 0 && lower > 0.5,
  });

  // C4b: the H2 attacker vs the R1 attacker, both against the R1 defender.
  const c4h2 = tally(h2AttR1, attackerWon);
  const c4r1 = tally(r1R1, attackerWon);
  criteria.push({
    id: 'C4b',
    text: 'H2 attacker vs R1 defender win rate > R1 attacker vs R1 defender',
    value: `H2 ${f3(c4h2.rate)} (${c4h2.wins}/${c4h2.n}) vs R1 ${f3(c4r1.rate)} (${c4r1.wins}/${c4r1.n})`,
    pass: c4h2.n > 0 && c4r1.n > 0 && c4h2.rate > c4r1.rate,
  });

  // C5a / C5b / C6: the games of Heuristic 2.
  const own = (g: Game) => (g.att === H2 ? g.r.sides[g.attSide] : g.r.sides[g.defSide]);
  const capped = h2Games.filter((g) => g.r.capped).length;
  criteria.push({ id: 'C5a', text: 'no capped game', value: `${capped} capped of ${h2Games.length}`, pass: capped === 0 });
  const maxActions = h2Games.reduce((m, g) => Math.max(m, own(g)?.actions ?? 0), 0);
  const over = h2Games.filter((g) => (own(g)?.actions ?? 0) > 1500).length;
  criteria.push({ id: 'C5b', text: 'Heuristic 2 own actions <= 1500 in every game', value: `max ${maxActions}; ${over} game(s) over`, pass: over === 0 });
  const zero = h2Games.reduce((a, g) => a + (own(g)?.zeroStepMoves ?? 0), 0);
  const starts = h2Games.reduce((a, g) => a + (own(g)?.moveStarts ?? 0), 0);
  criteria.push({
    id: 'C6',
    text: 'zeroStepMoves / moveStarts < 0.15 over all its games',
    value: `${starts === 0 ? '0.000' : f3(zero / starts)} (${zero}/${starts})`,
    pass: 20 * zero < 3 * starts || starts === 0,
  });

  // Per-scenario table: every scenario seen, attacker side from its records.
  const scenarios = [...new Set(all.map((g) => g.r.scenarioId))].sort();
  const perScenario: ScenarioRow[] = scenarios.map((scenario) => {
    const of = all.filter((g) => g.r.scenarioId === scenario);
    const attacker = of[0]!.attSide;
    const t = (att: string, def: string, won: (g: Game) => boolean): number => tally(of.filter((g) => matchup(g, att, def)), won).rate;
    return {
      scenario,
      attacker,
      excluded: excluded.some((e) => e.scenario === scenario && e.side === attacker),
      vsPassAtt: t(H2, 'pass', attackerWon),
      vsPassDef: t('pass', H2, defenderWon),
      vsRandomAtt: t(H2, 'random', attackerWon),
      vsRandomDef: t('random', H2, defenderWon),
      vsR1Att: t(H2, R1, attackerWon),
      vsR1Def: t(R1, H2, defenderWon),
      r1VsR1Att: t(R1, R1, attackerWon),
    };
  });
  return { criteria, perScenario };
}

/** The per-scenario table (markdown); rates with two decimals, `n/a` when the matchup was not played. */
export function renderScenarioTable(rows: readonly ScenarioRow[]): string {
  const head = ['scenario', 'att', 'excl.', 'H2 att vs pass', 'H2 def vs pass', 'H2 att vs random', 'H2 def vs random', 'H2 att vs R1', 'H2 def vs R1', 'R1 att vs R1'];
  const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`];
  for (const r of rows) {
    lines.push(
      `| ${[r.scenario, r.attacker, r.excluded ? 'yes' : '', f2(r.vsPassAtt), f2(r.vsPassDef), f2(r.vsRandomAtt), f2(r.vsRandomDef), f2(r.vsR1Att), f2(r.vsR1Def), f2(r.r1VsR1Att)].join(' | ')} |`,
    );
  }
  return lines.join('\n');
}

/** Markdown: the criteria table, then the per-scenario table. */
export function renderReport(r: AcceptanceReport): string {
  const lines = ['| id | criterion | value | result |', '|---|---|---|---|'];
  for (const c of r.criteria) lines.push(`| ${c.id} | ${c.text} | ${c.value} | ${c.pass ? 'pass' : 'FAIL'} |`);
  return [lines.join('\n'), '', renderScenarioTable(r.perScenario)].join('\n');
}
