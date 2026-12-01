import { describe, expect, it } from 'vitest';
import { renderReport, summarise } from '../eval/report';
import type { AcceptanceReport } from '../eval/report';
import type { ExcludedPair } from '../src/heuristic2/excluded';
import type { SideStats } from './harness';
import type { MatchSummary } from './harness';

const stats = (over: Partial<SideStats> = {}): SideStats => ({
  actions: 100,
  nonEndActions: 60,
  maxNonEndPerPair: 10,
  moveStarts: 10,
  zeroStepMoves: 0,
  vmoveStarts: 0,
  zeroStepVmoves: 0,
  pfphFires: 0,
  turretRunMax: 0,
  wrecks: 0,
  ...over,
});

interface Fx {
  scenario?: string;
  /** Bot ids of the attacker ("a") and the defender ("d"). */
  att: string;
  def: string;
  /** The attacker side wins. */
  attWins: boolean;
  capped?: boolean;
  attStats?: Partial<SideStats>;
  defStats?: Partial<SideStats>;
}

const rec = (f: Fx): MatchSummary => ({
  scenarioId: f.scenario ?? 's1',
  seed: 'd0',
  los: 'grid',
  bots: { a: f.att, d: f.def },
  attacker: 'a',
  winner: f.capped ? null : f.attWins ? 'a' : 'd',
  reason: f.capped ? null : 'vc',
  capped: !!f.capped,
  steps: 100,
  finalTurn: 5,
  sides: { a: stats(f.attStats), d: stats(f.defStats) },
});

/** `n` games of `scenario` of which `wins` are won by the attacker. */
const games = (n: number, wins: number, f: Omit<Fx, 'attWins'>): MatchSummary[] =>
  Array.from({ length: n }, (_, i) => rec({ ...f, attWins: i < wins }));

const h2vsPass = (scenario: string, n: number, wins: number) => games(n, wins, { scenario, att: 'heuristic2', def: 'pass' });
const crit = (r: AcceptanceReport, id: string) => r.criteria.find((c) => c.id === id)!;

describe('summarise', () => {
  it('C0 passes with no game errors and fails on any', () => {
    const base = h2vsPass('s1', 3, 3);
    expect(crit(summarise(base, []), 'C0').pass).toBe(true);
    expect(crit(summarise(base, [], 0), 'C0').pass).toBe(true);
    const bad = crit(summarise(base, [], 2), 'C0');
    expect(bad.pass).toBe(false);
    expect(bad.value).toContain('2');
  });

  it('C1a needs every scenario at 0.90, C1b only 0.85 overall', () => {
    const r = summarise([...h2vsPass('s1', 10, 9), ...h2vsPass('s2', 10, 8)], []);
    expect(crit(r, 'C1a').pass).toBe(false);
    expect(crit(r, 'C1b').value).toBe('0.85');
    expect(crit(r, 'C1b').pass).toBe(true);
    expect(crit(r, 'C1a').value).toContain('s2');
  });

  it('C1a passes when every scenario is at 0.90', () => {
    const r = summarise([...h2vsPass('s1', 10, 9), ...h2vsPass('s2', 10, 10)], []);
    expect(crit(r, 'C1a').pass).toBe(true);
  });

  it('an excluded scenario with no wins does not affect C1a / C1b', () => {
    const excluded: ExcludedPair[] = [{ scenario: 's3', side: 'a', reason: 'r', evidence: 'e' }];
    const r = summarise([...h2vsPass('s1', 10, 9), ...h2vsPass('s2', 10, 8), ...h2vsPass('s3', 10, 0)], excluded);
    expect(crit(r, 'C1b').value).toBe('0.85');
    expect(crit(r, 'C1b').pass).toBe(true);
    const ok = summarise([...h2vsPass('s1', 10, 10), ...h2vsPass('s3', 10, 0)], excluded);
    expect(crit(ok, 'C1a').pass).toBe(true);
    expect(ok.perScenario.find((s) => s.scenario === 's3')!.excluded).toBe(true);
  });

  it('C2 needs the defender to beat pass in every game', () => {
    const win = games(10, 0, { att: 'pass', def: 'heuristic2' });
    expect(crit(summarise(win, []), 'C2').pass).toBe(true);
    const lose = [...win.slice(1), rec({ att: 'pass', def: 'heuristic2', attWins: true })];
    expect(crit(summarise(lose, []), 'C2').pass).toBe(false);
  });

  it('C3 is the overall attacker win rate vs random and counts the scenarios at 0.50', () => {
    const r = summarise([...games(10, 7, { scenario: 's1', att: 'heuristic2', def: 'random' }), ...games(10, 5, { scenario: 's2', att: 'heuristic2', def: 'random' })], []);
    expect(crit(r, 'C3').pass).toBe(true);
    expect(crit(r, 'C3').value).toContain('0.60');
    expect(crit(r, 'C3').value).toContain('2/2');
    const low = summarise(games(10, 5, { att: 'heuristic2', def: 'random' }), []);
    expect(crit(low, 'C3').pass).toBe(false);
  });

  it('C4a needs a Wilson lower bound above 0.5 for the H2 share vs R1 over both seatings', () => {
    // 60 H2 wins of 100: 30 as attacker (of 50) and 30 as defender (of 50).
    const seat = (wAtt: number, wDef: number) => [
      ...games(50, wAtt, { att: 'heuristic2', def: 'heuristic' }),
      ...games(50, 50 - wDef, { att: 'heuristic', def: 'heuristic2' }),
    ];
    expect(crit(summarise(seat(30, 30), []), 'C4a').pass).toBe(true);
    expect(crit(summarise(seat(29, 29), []), 'C4a').pass).toBe(false);
  });

  it('C4b compares the H2 attacker with the R1 attacker against R1', () => {
    const better = [...games(10, 6, { att: 'heuristic2', def: 'heuristic' }), ...games(10, 4, { att: 'heuristic', def: 'heuristic' })];
    expect(crit(summarise(better, []), 'C4b').pass).toBe(true);
    const equal = [...games(10, 5, { att: 'heuristic2', def: 'heuristic' }), ...games(10, 5, { att: 'heuristic', def: 'heuristic' })];
    expect(crit(summarise(equal, []), 'C4b').pass).toBe(false);
  });

  it('C5a fails on a capped game of Heuristic 2', () => {
    const base = h2vsPass('s1', 3, 3);
    expect(crit(summarise(base, []), 'C5a').pass).toBe(true);
    const r = summarise([...base, rec({ att: 'heuristic2', def: 'pass', attWins: false, capped: true })], []);
    expect(crit(r, 'C5a').pass).toBe(false);
    // A capped game between other bots is not Heuristic 2's.
    const other = summarise([...base, rec({ att: 'heuristic', def: 'heuristic', attWins: false, capped: true })], []);
    expect(crit(other, 'C5a').pass).toBe(true);
  });

  it('C5b limits the own actions of Heuristic 2 to 1500 per game', () => {
    const at = (n: number) => [rec({ att: 'heuristic2', def: 'pass', attWins: true, attStats: { actions: n } })];
    expect(crit(summarise(at(1500), []), 'C5b').pass).toBe(true);
    expect(crit(summarise(at(1501), []), 'C5b').pass).toBe(false);
    // The opponent's actions do not count.
    const opp = [rec({ att: 'heuristic2', def: 'pass', attWins: true, defStats: { actions: 9000 } })];
    expect(crit(summarise(opp, []), 'C5b').pass).toBe(true);
  });

  it('C6 needs the zero-step move share of Heuristic 2 below 0.15', () => {
    const z = (zero: number) => [rec({ att: 'heuristic2', def: 'pass', attWins: true, attStats: { moveStarts: 100, zeroStepMoves: zero } })];
    expect(crit(summarise(z(14), []), 'C6').pass).toBe(true);
    expect(crit(summarise(z(15), []), 'C6').pass).toBe(false);
  });

  it('builds the per-scenario table', () => {
    const r = summarise(
      [
        ...h2vsPass('s1', 4, 3),
        ...games(4, 1, { scenario: 's1', att: 'pass', def: 'heuristic2' }),
        ...games(2, 1, { scenario: 's1', att: 'heuristic', def: 'heuristic' }),
      ],
      [],
    );
    const s1 = r.perScenario.find((s) => s.scenario === 's1')!;
    expect(s1.attacker).toBe('a');
    expect(s1.vsPassAtt).toBe(0.75);
    expect(s1.vsPassDef).toBe(0.75);
    expect(s1.r1VsR1Att).toBe(0.5);
  });
});

describe('renderReport', () => {
  it('has a criteria table with a line starting "| C1a |" and the per-scenario table', () => {
    const md = renderReport(summarise([...h2vsPass('s1', 10, 9)], []));
    expect(md.split('\n').some((l) => l.startsWith('| C1a |'))).toBe(true);
    expect(md).toContain('| s1 |');
    expect(md.split('\n').some((l) => l.startsWith('| C0 |') && l.endsWith('| pass |'))).toBe(true);
    expect(renderReport(summarise([...h2vsPass('s1', 10, 9)], [], 1)).split('\n').some((l) => l.startsWith('| C0 |') && l.endsWith('| FAIL |'))).toBe(true);
  });
});
