import { useEffect, useRef, useState } from 'react';
import { REMOTE_PREFIX, decide, resolveBot, rngFor, type BotSession } from '@asl/bots';
import { scenarioById } from '@asl/content';
import type { Ping, Session } from '../game/session';
import { captionFor } from './bots';
import { SHIPPED_LEVELS, botIdentity, buildLevelBot, type LevelSetup } from './levels';
import { findRemoteBot } from './remoteBots';

export interface ComputerSeat {
  side: string;
  bot: string;
}

export type ComputerSpeed = 'slow' | 'normal' | 'fast';

/** The pause before each of the computer's moves, so the player can follow what it does. */
const MOVE_DELAY_MS: Record<ComputerSpeed, number> = { slow: 1200, normal: 450, fast: 60 };

/** After this many refused actions in a row the computer gives up rather than spin. */
const MAX_REFUSALS = 25;

const NO_PINGS: Ping[] = [];

/** A running bot for one seat, with the random source it was started with. */
interface Running {
  session: BotSession;
  rand: () => number;
  /** `<id>@<version>` of the bot that was started: what a recorded move says played it (`MatchActionDoc.bot.version`). */
  version: string;
}

/**
 * Plays the computer's side of a local game: whenever the decision pending in `session` belongs to `seat.side`,
 * waits a moment and answers it with the seat's bot (`@asl/bots`, started once per game and side). `seat` null turns
 * the computer off (the game is over, or the board is locked). `paused` holds it back while the board plays out the
 * last move's effects. `onMove` is told how long the computer took, just before each move is submitted, so the
 * recording can carry it. `seed` (default: the scenario id) seeds the bot's randomness. The result's `botVersion` is
 * `<id>@<version>` of the started bot (null until it has started), plus `+sims=<n>` when `level` names a strength level of
 * a search bot whose simulation count differs from the registered default (APP-003). `level` is a level id; none, an
 * unknown id, a bot without a level table, no `levelSetup` (the shipped one has no tables) and a scenario where the bot does
 * not search all mean the registered bot. A `levelSetup` passed here must be a stable value: a new one restarts the bot.
 *
 * The bot answers asynchronously: when the state changes, the computer is paused or the component unmounts while it
 * is still working, the pending request is aborted and its answer is discarded, never played.
 */
export function useComputerOpponent(session: Session, scenarioId: string, balance: string[], seat: ComputerSeat | null, opts: { budgetMs?: number; speed?: ComputerSpeed; paused?: boolean; seed?: string; onMove?: (thinkMs: number) => void; level?: string; levelSetup?: LevelSetup } = {}) {
  const [caption, setCaption] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<Running | null>(null);
  // Bumped after a refused move: the state did not change, so nothing else would make the effect ask again.
  const [retry, setRetry] = useState(0);
  const [gaveUp, setGaveUp] = useState(false);
  const refusals = useRef(0);
  // The timer fires later than the render that set it: it must act on the freshest session, not the one it saw.
  const latest = useRef({ session, opts });
  latest.current = { session, opts };

  const side = seat?.side ?? null;
  const bot = seat?.bot ?? '';
  const speed = opts.speed ?? 'normal';
  const paused = !!opts.paused;
  const seed = opts.seed ?? scenarioId;
  const level = opts.level;
  const levelSetup = opts.levelSetup ?? SHIPPED_LEVELS;
  // The caller passes a fresh array each render; the bot is restarted only when its contents change.
  const balanceKey = balance.join(',');
  const { state, engine } = session;
  const decision = engine.currentDecision(state);
  const myTurn = side !== null && !state.result && decision?.owner === side;

  // One bot session per game and side; replaced (and the old one disposed) when any of these change.
  useEffect(() => {
    if (side === null) return;
    const scenario = scenarioById(scenarioId);
    if (!scenario) {
      setError(`Unknown scenario ${scenarioId}`);
      setGaveUp(true);
      return;
    }
    let cancelled = false;
    let started: BotSession | null = null;
    // A remote bot that is not registered is an error, never a quiet swap for the random bot.
    const found = bot.startsWith(REMOTE_PREFIX)
      ? findRemoteBot(bot).then((b) => {
          if (!b) throw new Error(`The bot ${bot} is not available: its address is not saved in this browser, or it could not be reached.`);
          return b;
        })
      : Promise.resolve(resolveBot(bot));
    found
      .then((registry) => {
        // A search bot at a non-default level is built for that level; every other case plays the registered bot.
        const built = level === undefined ? null : buildLevelBot(bot, level, levelSetup, scenarioId);
        return { runtime: built?.runtime ?? registry, identity: built?.searching ? built.level : undefined };
      })
      .then(async ({ runtime, identity }) => ({ runtime, identity, botSession: await runtime.start({ scenario, side, engine, seed, ...(balance.length > 0 ? { balance } : {}) }) }))
      .then(({ runtime, identity, botSession }) => {
        if (cancelled) return botSession.dispose();
        started = botSession;
        setRunning({ session: botSession, rand: rngFor(seed, side, bot), version: botIdentity(runtime, identity) });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        console.error('The computer could not start', e);
        setError(e instanceof Error ? e.message : String(e));
        setGaveUp(true);
      });
    return () => {
      cancelled = true;
      started?.dispose();
      setRunning(null);
    };
  }, [scenarioId, side, bot, engine, seed, balanceKey, level, levelSetup]);

  useEffect(() => {
    if (!myTurn || side === null || paused || gaveUp || !running) return;
    const startedAt = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const { session: s, opts: o } = latest.current;
      const asked = s.state;
      decide(s.engine, asked, side, running.session, { rand: running.rand, budgetMs: o.budgetMs, signal: controller.signal })
        .then((action) => {
          // The state moved on while the bot was thinking (undo, an outside move, pause, unmount): the answer is stale.
          if (controller.signal.aborted || latest.current.session.state !== asked || !action) return;
          o.onMove?.(performance.now() - startedAt);
          const { side: _side, decisionId: _decisionId, ...order } = action;
          const refused = latest.current.session.act(order);
          if (refused) {
            // A legal action the engine then refuses is a rules bug; the state is unchanged, so try another next time.
            console.error(`The computer's move was refused: ${refused}`, action);
            refusals.current++;
            if (refusals.current >= MAX_REFUSALS) {
              setError(refused);
              setGaveUp(true);
            } else {
              setRetry((n) => n + 1);
            }
            return;
          }
          refusals.current = 0;
          setCaption(captionFor(action));
        })
        .catch((e: unknown) => {
          if (controller.signal.aborted) return;
          console.error('The computer failed to choose a move', e);
          setError(e instanceof Error ? e.message : String(e));
          setGaveUp(true);
        });
    }, MOVE_DELAY_MS[speed]);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [state, myTurn, side, bot, paused, speed, gaveUp, retry, running]);

  // `stalled` is for a page too old to start the bot (see ComputerMatch); this bot is always in the bundle.
  return { thinking: myTurn && !gaveUp, error, stalled: false, caption, pings: NO_PINGS, botVersion: running?.version ?? null };
}
