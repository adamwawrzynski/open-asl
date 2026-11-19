import { useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { rulesetFor, scenarioById } from '@asl/content';
import { ReplayBoard } from './ReplayBoard';
import { noResultLabel, parseReplayFile, recordScenario, recordToMatchDoc, type ParsedReplayFile, type ReplayRecord } from './replayFile';

/** Read a file's bytes; `File.arrayBuffer` where there is one, a `FileReader` where there is not. */
function readBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer().then((b) => new Uint8Array(b));
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(r.error ?? new Error('could not read the file'));
    r.readAsArrayBuffer(file);
  });
}

/** "Random vs Passive": the bots in side order, or the side ids when a record names none. */
function botsLabel(rec: ReplayRecord): string {
  const names = Object.values(rec.botNames);
  return names.length ? names.join(' vs ') : 'unnamed bots';
}

function resultLabel(rec: ReplayRecord): string {
  if (!rec.result) return noResultLabel(rec)!;
  if (!rec.result.winner) return `Draw · ${rec.result.reason}`;
  const name = rec.botNames[rec.result.winner];
  return `${name ?? rec.result.winner} won · ${rec.result.reason}`;
}

/** The rules the game was recorded under, when they are not the ones this app plays by (null: same, or the scenario is unknown). */
function rulesMismatch(rec: ReplayRecord): string | null {
  const scenario = recordScenario(rec).scenario;
  if (!scenario) return null;
  const current = rulesetFor(scenario).versionHash;
  return current === rec.rulesVersion ? null : rec.rulesVersion;
}

/**
 * Replay recorded bot games from a file (JSON Lines, plain or gzipped; the contract is in `packages/bots/README.md`).
 * The file is read in the browser and never uploaded. A game is rebuilt by the engine from its seed and actions, with the
 * line-of-sight mode it was recorded under. A file that is damaged, empty, of another version, or names a scenario this
 * build does not know is explained on the page instead of failing.
 */
export function BotReplay() {
  const [name, setName] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedReplayFile | null>(null);
  const [picked, setPicked] = useState<number | null>(null);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPicked(null);
    setName(file.name);
    try {
      setParsed(parseReplayFile(await readBytes(file)));
    } catch (err) {
      setParsed({ records: [], errors: [`could not read the file: ${(err as Error).message}`] });
    }
  };

  const rec = parsed && picked !== null ? parsed.records[picked] : undefined;
  const found = useMemo(() => (rec ? recordScenario(rec) : null), [rec]);
  const scenario = found?.scenario ?? undefined;
  const match = useMemo(() => (rec && scenario ? recordToMatchDoc(rec) : null), [rec, scenario]);

  if (rec && picked !== null) {
    const back = () => {
      setPicked(null);
      // The board keeps its position in the address; the next game starts at its beginning.
      const url = new URL(window.location.href);
      url.searchParams.delete('step');
      window.history.replaceState(window.history.state, '', url);
    };
    if (!scenario || !match) {
      return (
        <div className="gate">
          <div className="gate-card" data-testid="unknown-scenario">
            <h1>Scenario not available</h1>
            <p>{found?.problem}</p>
            <button onClick={back}>Back to the list</button>
          </div>
        </div>
      );
    }
    return <ReplayBoard key={picked} matchId={`replay-${picked}`} match={match} scenario={scenario} actions={rec.actions} los={rec.los} outcome={noResultLabel(rec) ?? undefined} onQuit={back} />;
  }

  return (
    <div className="gate">
      <div className="gate-card">
        <h1>Replay a recorded game</h1>
        <p>Choose a file of recorded bot games (.jsonl, or gzipped .gz). It is read here in the browser and not uploaded.</p>
        <label className="gate-form">
          <span className="option-label">Recorded games</span>
          <input type="file" accept=".jsonl,.gz" onChange={onFile} />
        </label>
        {parsed && (
          <>
            <p data-testid="status">
              {name}: {parsed.records.length} {parsed.records.length === 1 ? 'game' : 'games'}
              {parsed.errors.length > 0 && `, ${parsed.errors.length} ${parsed.errors.length === 1 ? 'problem' : 'problems'}`}
            </p>
            {parsed.errors.length > 0 && (
              <div role="alert" className="replay-problems">
                <b>These parts of the file could not be used:</b>
                <ul>
                  {parsed.errors.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              </div>
            )}
            {parsed.records.some((r) => rulesMismatch(r)) && (
              <p role="note" data-testid="rules-warning" className="replay-warn">
                Some games were recorded under other rules (
                {[...new Set(parsed.records.map(rulesMismatch).filter((v): v is string => v !== null))].join(', ')}
                ) than this app plays by. They can still be opened, but a game may stop replaying partway.
              </p>
            )}
            <ul className="replay-list">
              {parsed.records.map((r, i) => (
                <li key={i}>
                  <button className="replay-entry" onClick={() => setPicked(i)}>
                    <b>{r.scenarioId}</b>
                    {!scenarioById(r.scenarioId) && ' (unknown scenario)'} · {botsLabel(r)} · {resultLabel(r)} · seed {r.seed}
                    {r.mirror ? ' (mirror)' : ''} · {r.actions.length} actions
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="buttons">
          <Link to="/app/bots" className="btn">
            Back to the bot arena
          </Link>
        </div>
      </div>
    </div>
  );
}
