import { useEffect, useState } from 'react';
import { BOT_CHOICES, REMOTE_PREFIX, checkEndpointUrl, registeredBots, remoteBot, type BotRuntime } from '@asl/bots';
import { scenarioById } from '@asl/content';
import { botLabel } from '../ai/bots';
import { adoptRemoteBot, connectManifest, rememberEndpoint, restoreRemoteBots } from '../ai/remoteBots';

const NOTICE_KEY = 'asl.remoteBotNoticeSeen';
const NOTICE = 'Game state visible to this bot is sent to the URL you entered.';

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
 */
export function ModelPicker({ value, onChange, side, scenarioId }: { value: string; onChange: (id: string) => void; side?: string; scenarioId?: string }) {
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
          {BOT_CHOICES.map((b) => (
            <option key={b.id} value={b.id}>
              {botLabel(b)}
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
