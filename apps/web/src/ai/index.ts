import { useEffect, useRef, useState } from 'react';
import type { Ping, Session } from '../game/session';
import { captionFor, chooseBotAction, policyFor } from './bots';

export interface ComputerSeat {
  side: string;
  bot: string;
}

export type ComputerSpeed = 'slow' | 'normal' | 'fast';

/** Recorded with each of the computer's moves (`MatchActionDoc.bot.version`). */
export const BOT_VERSION = 'random-1';

/** The pause before each of the computer's moves, so the player can follow what it does. */
const MOVE_DELAY_MS: Record<ComputerSpeed, number> = { slow: 1200, normal: 450, fast: 60 };

/** After this many refused actions in a row the computer gives up rather than spin. */
const MAX_REFUSALS = 25;

const NO_PINGS: Ping[] = [];

/**
 * Plays the computer's side of a local game: whenever the decision pending in `session` belongs to `seat.side`,
 * waits a moment and answers it with the seat's bot (`./bots`). `seat` null turns the computer off (the game is
 * over, or the board is locked). `paused` holds it back while the board plays out the last move's effects.
 * `onMove` is told how long the computer took, just before each move is submitted, so the recording can carry it.
 */
export function useComputerOpponent(session: Session, _scenarioId: string, _balance: string[], seat: ComputerSeat | null, opts: { budgetMs?: number; speed?: ComputerSpeed; paused?: boolean; onMove?: (thinkMs: number) => void } = {}) {
  const [caption, setCaption] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  const { state, engine } = session;
  const decision = engine.currentDecision(state);
  const myTurn = side !== null && !state.result && decision?.owner === side;

  useEffect(() => {
    if (!myTurn || side === null || paused || gaveUp) return;
    const startedAt = performance.now();
    const timer = setTimeout(() => {
      const { session: s, opts: o } = latest.current;
      const action = chooseBotAction(s.engine, s.state, side, policyFor(bot));
      if (!action) return;
      o.onMove?.(performance.now() - startedAt);
      const { side: _side, decisionId: _decisionId, ...order } = action;
      const refused = s.act(order);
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
    }, MOVE_DELAY_MS[speed]);
    return () => clearTimeout(timer);
  }, [state, myTurn, side, bot, paused, speed, gaveUp, retry]);

  // `stalled` is for a page too old to start the bot (see ComputerMatch); this bot is always in the bundle.
  return { thinking: myTurn && !gaveUp, error, stalled: false, caption, pings: NO_PINGS };
}
