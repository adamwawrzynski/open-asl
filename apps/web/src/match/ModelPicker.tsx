import { useEffect, useState } from 'react';
import { BOT_CHOICES, REMOTE_PREFIX, checkEndpointUrl, findBot, registeredBots, remoteBot, type BotRuntime } from '@asl/bots';
import { scenarioById } from '@asl/content';
import { botLabel } from '../ai/bots';
import { adoptRemoteBot, connectManifest, rememberEndpoint, restoreRemoteBots } from '../ai/remoteBots';
import { useLevelSetup } from '../ai/levelSetup';
import { knownSlowFor, levelsFor, resolveLevel, withheldFor } from '../ai/levels';

const NOTICE_KEY = 'asl.remoteBotNoticeSeen';
const NOTICE = 'Game state visible to this bot is sent to the URL you entered.';
const SLOW_NOTE = 'This bot searches ahead: the page can freeze for a few seconds on a move.';

function noticeSeen(): boolean {
  try {
    return localStorage.getItem(NOTICE_KEY) === '1';
  } catch {
    return false;
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Chooses the bot that plays a seat: a built-in one, a remote one from a bot list (manifest), or a bot at an address
 * the player types in. Addresses are remembered in this browser (`asl.botEndpoints`). `side` and `scenarioId`, when
 * given, grey out the bots that cannot play that side of that scenario.
 *
 * A search bot with a level table (from the level setup in context, empty in the shipped app) that is registered and not
 * withheld gets a "Strength" selector, shown when `onLevelChange` is given (`levelId` is the remembered level), where it
 * searches in the scenario; where it plays as Heuristic 2 the note says so instead (APP-001, APP-004). Withheld bots are
 * not listed (APP-006). Without a tabled bot the picker is what it was before levels.
 */
export function ModelPicker({ value, onChange, side, scenarioId, levelId, onLevelChange }: { value: string; onChange: (id: string) => void; side?: string; scenarioId?: string; levelId?: string; onLevelChange?: (levelId: string) => void }) {
  const levelSetup = useLevelSetup();
  // The registry is a plain module-level object: bump `tick` after changing it so the list is read again.
  const [, setTick] = useState(0);
  const refresh = () => setTick((n) => n + 1);
  const [endpoint, setEndpoint] = useState('');
  const [tested, setTested] = useState<{ url: string; bot: BotRuntime } | null>(null);
  const [testing, setTesting] = useState(false);
  const [listUrl, setListUrl] = useState('');
  const [loadingList, setLoadingList] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [seen, setSeen] = useState(noticeSeen);

  // Bring back the bots saved in this browser.
  useEffect(() => {
    let alive = true;
    void restoreRemoteBots().then(() => alive && refresh());
    return () => {
      alive = false;
    };
  }, []);

  const scenario = scenarioId ? scenarioById(scenarioId) : undefined;
  const canPlay = (bot: BotRuntime) => !scenario || !side || bot.supports(scenario, side);
  const remotes = registeredBots().filter((b) => b.id.startsWith(REMOTE_PREFIX));
  const known = new Set([...BOT_CHOICES.map((b) => b.id), ...remotes.map((b) => b.id)]);
  // A search bot that has levels: its table exists, it is registered and it is not withheld; it also needs the injected predicate.
  const levelled = (id: string) => (levelSetup.deps && findBot(id) ? levelsFor(id, levelSetup) : null);
  const table = levelled(value);
  const chosen = findBot(value);
  const supported = !!chosen && canPlay(chosen);
  const searches = !!table && (!scenarioId || levelSetup.deps!.searchesIn(scenarioId));
  const level = table ? resolveLevel(table, levelId) : undefined;
  // A tabled bot the scenario does not support is greyed out like a remote one (the chosen one stays selectable).
  const unavailable = (id: string) => levelled(id) !== null && !canPlay(findBot(id)!) && id !== value;

  const test = async () => {
    const url = endpoint.trim();
    setTested(null);
    setInfo(null);
    const refused = checkEndpointUrl(url);
    if (refused) return setProblem(refused);
    setProblem(null);
    setTesting(true);
    try {
      setTested({ url, bot: await remoteBot(url) });
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setTesting(false);
    }
  };

  const useTested = () => {
    if (!tested) return;
    adoptRemoteBot(tested.url, tested.bot);
    rememberEndpoint('endpoints', tested.url);
    setTested(null);
    setEndpoint('');
    refresh();
    onChange(tested.bot.id);
  };

  const loadList = async () => {
    const url = listUrl.trim();
    setTested(null);
    setInfo(null);
    if (!url) return;
    setProblem(null);
    setLoadingList(true);
    try {
      const { bots, warnings } = await connectManifest(url);
      rememberEndpoint('manifests', url);
      refresh();
      setInfo(`${bots.length} bot${bots.length === 1 ? '' : 's'} added.${warnings.length ? ` ${warnings.join(' ')}` : ''}`);
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setLoadingList(false);
    }
  };

  const dismissNotice = () => {
    setSeen(true);
    try {
      localStorage.setItem(NOTICE_KEY, '1');
    } catch {
      // A private window: the note shows again next visit.
    }
  };

  return (
    <div className="model-picker">
      <select aria-label="Bot" value={value} onChange={(e) => onChange(e.target.value)}>
        <optgroup label="Built in">
          {BOT_CHOICES.filter((b) => withheldFor(b.id, levelSetup) === undefined).map((b) => (
            <option key={b.id} value={b.id} disabled={unavailable(b.id)}>
              {botLabel(b)}
              {unavailable(b.id) ? ' (not for this scenario)' : ''}
            </option>
          ))}
        </optgroup>
        {(remotes.length > 0 || !known.has(value)) && (
          <optgroup label="Remote">
            {remotes.map((b) => (
              <option key={b.id} value={b.id} disabled={!canPlay(b) && b.id !== value}>
                {b.name}
                {canPlay(b) ? '' : ' (not for this scenario)'}
              </option>
            ))}
            {!known.has(value) && <option value={value}>{value} (not connected)</option>}
          </optgroup>
        )}
      </select>
      {table && supported && searches && level && onLevelChange && (
        <select aria-label="Strength" value={level.id} onChange={(e) => onLevelChange(e.target.value)}>
          {table.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label} ({l.rating})
            </option>
          ))}
        </select>
      )}
      {supported && withheldFor(value, levelSetup) === undefined && knownSlowFor(value, levelSetup) && <p className="deploy-note">{SLOW_NOTE}</p>}
      {table && supported && !searches && <p className="deploy-note">Plays as Heuristic 2 in this scenario</p>}
      {value.startsWith(REMOTE_PREFIX) && !seen && (
        <p className="deploy-note">
          {NOTICE} <button type="button" className="small" onClick={dismissNotice}>OK</button>
        </p>
      )}
      <div className="model-picker-add">
        <input aria-label="Endpoint URL" placeholder="Add endpoint URL (https://…)" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} />
        <button type="button" className="small" disabled={testing || !endpoint.trim()} onClick={() => void test()}>
          {testing ? 'Testing…' : 'Test connection'}
        </button>
      </div>
      {tested && (
        <p className="deploy-note">
          Connected: <b>{tested.bot.name}</b> (version {tested.bot.version}) <button type="button" className="small primary" onClick={useTested}>Use this bot</button>
        </p>
      )}
      <div className="model-picker-add">
        <input aria-label="Bot list URL" placeholder="Load list from URL (manifest .json)" value={listUrl} onChange={(e) => setListUrl(e.target.value)} />
        <button type="button" className="small" disabled={loadingList || !listUrl.trim()} onClick={() => void loadList()}>
          {loadingList ? 'Loading…' : 'Load list'}
        </button>
      </div>
      {info && <p className="deploy-note">{info}</p>}
      {problem && <p className="warn" role="alert">{problem}</p>}
    </div>
  );
}
