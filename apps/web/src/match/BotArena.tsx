import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { scenarioName, scenarioNumber } from '@asl/content';
import { useComputerOpponent, type ComputerSpeed } from '../ai';
import type { Action } from '@asl/engine';
import type { AarDoc } from '@asl/platform';
import { LocalReport } from '../aar/AarPage';
import { GameScreen } from '../GameScreen';
import { useLocalGame, type Session } from '../game/session';
import { ModelPicker } from './ModelPicker';
import { buildArenaReport } from './arenaReport';
import { ARENA_SCENARIOS, arenaFromParams, arenaPath, newArenaSeed, readArenaBots, writeArenaBots, type ArenaSetup } from './arenaSetup';

const SPEEDS: { id: ComputerSpeed; label: string }[] = [
  { id: 'slow', label: 'Slow' },
  { id: 'normal', label: 'Normal' },
  { id: 'fast', label: 'Fast' },
];
const SPEED_KEY = 'asl.botArenaSpeed';

function readSpeed(): ComputerSpeed {
  try {
    const v = localStorage.getItem(SPEED_KEY);
    return SPEEDS.some((s) => s.id === v) ? (v as ComputerSpeed) : 'normal';
  } catch {
    return 'normal';
  }
}

/** Two computer opponents play a Starter Kit scenario against each other, and the member watches. */
export function BotArena() {
  const [params] = useSearchParams();
  const setup = useMemo(() => arenaFromParams(params), [params]);
  return setup ? <ArenaMatch key={arenaPath(setup)} setup={setup} /> : <ArenaPicker />;
}

function ArenaPicker() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // The lobby sends the member here with its scenario in the address (`?scenario=`); an unknown id is ignored.
  const [scenarioId, setScenarioId] = useState(() => {
    const asked = params.get('scenario');
    return ARENA_SCENARIOS.find((s) => s.id === asked)?.id ?? ARENA_SCENARIOS[0]?.id ?? '';
  });
  const [bots, setBots] = useState<[string, string]>(readArenaBots);
  const [seed, setSeed] = useState('');
  const scenario = ARENA_SCENARIOS.find((s) => s.id === scenarioId) ?? ARENA_SCENARIOS[0];
  if (!scenario) return null;
  const pickBot = (i: 0 | 1, id: string) => {
    const next: [string, string] = i === 0 ? [id, bots[1]] : [bots[0], id];
    setBots(next);
    writeArenaBots(next);
  };
  const start = () => navigate(arenaPath({ scenario, seed: seed.trim() || newArenaSeed(), bots }));
  const botPicker = (i: 0 | 1) => (
    <div className="gate-form">
      <span className="option-label">{scenario.sides[i]!.name}</span>
      <ModelPicker value={bots[i]} side={scenario.sides[i]!.side} scenarioId={scenario.id} onChange={(id) => pickBot(i, id)} />
    </div>
  );
  return (
    <div className="gate">
      <div className="gate-card">
        <h1>Watch the computers play</h1>
        <p>Two computer opponents play a Starter Kit scenario against each other. You only watch.</p>
        <label className="gate-form">
          <span className="option-label">Scenario</span>
          <select value={scenario.id} onChange={(e) => setScenarioId(e.target.value)}>
            {ARENA_SCENARIOS.map((s) => (
              <option key={s.id} value={s.id}>
                {scenarioNumber(s)} · {scenarioName(s)}
              </option>
            ))}
          </select>
        </label>
        {botPicker(0)}
        {botPicker(1)}
        <label className="gate-form">
          <span className="option-label">Seed (empty: a new one each time; the same seed and bots replay the same game)</span>
          <input value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="random" />
        </label>
        <div className="buttons">
          <button className="primary" onClick={start}>
            Start watching ▶
          </button>
          <Link to="/app/bots/replay" className="btn">
            Replay a recorded game
          </Link>
          <Link to="/app" className="btn">
            Back to the lobby
          </Link>
        </div>
      </div>
    </div>
  );
}

function ArenaMatch({ setup }: { setup: ArenaSetup }) {
  const { scenario, seed, bots } = setup;
  const navigate = useNavigate();
  // Every action the bots submit, in order: with the seed it is the whole game, which the report is built from.
  const actions = useRef<Action[]>([]);
  const played = useLocalGame(scenario, seed, { onAct: (_n, action) => void actions.current.push(action) });
  const [report, setReport] = useState<AarDoc | null>(null);
  const [reportState, setReportState] = useState<'idle' | 'building' | 'failed'>('idle');
  const [showReport, setShowReport] = useState(false);
  const openReport = () => {
    setShowReport(true);
    const result = played.state.result;
    if (report || !result) return;
    setReportState('building');
    buildArenaReport(setup, actions.current, result)
      .then((r) => { setReport(r); setReportState('idle'); })
      .catch((e) => { console.error('Arena report failed', e); setReportState('failed'); });
  };
  const [revealing, setRevealing] = useState(false);
  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState<ComputerSpeed>(readSpeed);
  const pickSpeed = (s: ComputerSpeed) => {
    setSpeed(s);
    try {
      localStorage.setItem(SPEED_KEY, s);
    } catch {
      // A private window: the choice lasts this visit only.
    }
  };
  // The board plays out each result (dice, effects) before the next move; the viewer's Pause holds the bots as well.
  const hold = { paused: revealing || paused, speed };
  const [sideA, sideB] = scenario.sides.map((s) => s.side) as [string, string];
  const a = useComputerOpponent(played, scenario.id, [], { side: sideA, bot: bots[0] }, { ...hold, seed });
  const b = useComputerOpponent(played, scenario.id, [], { side: sideB, bot: bots[1] }, { ...hold, seed });
  // A spectator: nothing on the board can be clicked for either side, and there is no undo.
  const session: Session = { ...played, mySide: null, undo: () => {}, canUndo: false };
  const name = (side: string) => scenario.sides.find((s) => s.side === side)?.name ?? side;
  const stuck = a.error ?? b.error;
  const over = !!session.state.result;
  const status = stuck
    ? `Stuck: ${stuck}`
    : over
      ? 'Game over'
      : paused
        ? 'Paused'
        : `${name(session.engine.currentDecision(session.state)?.owner ?? '')} is thinking…`;
  return (
    <>
      <GameScreen scenario={scenario} players={{ [sideA]: 'Computer', [sideB]: 'Computer' }} session={session} viewKey={`arena.${scenario.id}`} onQuit={() => navigate('/app/bots')} onResolvingChange={setRevealing} slow={speed === 'slow'} />
      <div className={`online-strip ${over || paused ? '' : 'mine'}`}>
        <span>
          <b className={`side-${sideA}`}>{name(sideA)}</b> vs <b className={`side-${sideB}`}>{name(sideB)}</b> <small className="muted">(seed {seed})</small>
        </span>
        <span className="status">{status}</span>
        {!over && (
          <button className="small" onClick={() => setPaused((p) => !p)}>
            {paused ? 'Resume' : 'Pause'}
          </button>
        )}
        {over && (
          <button className="small primary" onClick={openReport}>
            Show report
          </button>
        )}
        <span className="seg small" title="How fast the computers' moves are played out">
          {SPEEDS.map((s) => (
            <button key={s.id} className={speed === s.id ? 'on' : ''} onClick={() => pickSpeed(s.id)}>
              {s.label}
            </button>
          ))}
        </span>
        <Link to="/app/bots" className="btn small">
          New match
        </Link>
      </div>
      {showReport && report && <LocalReport report={report} onClose={() => setShowReport(false)} />}
      {showReport && !report && (
        <div className="aar-overlay">
          <p className="aar-loading" style={{ padding: 40 }}>
            {reportState === 'failed' ? 'The report could not be built (see the console).' : 'Building the report…'}{' '}
            {reportState === 'failed' && <button onClick={() => setShowReport(false)}>Back to the board</button>}
          </p>
        </div>
      )}
    </>
  );
}
