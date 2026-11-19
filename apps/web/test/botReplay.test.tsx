// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { gzipSync, strToU8 } from 'fflate';
import { newGame, rulesetFor, scenarioById } from '@asl/content';
import type { Action } from '@asl/engine';
import { BotReplay } from '../src/match/BotReplay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The real board needs the whole game screen; here it only reports what it was given.
vi.mock('../src/match/ReplayBoard', () => ({
  ReplayBoard: (p: { matchId: string; match: { scenarioId: string; seed?: string; balance: string[] }; scenario: { sides: { side: string }[]; forces: unknown[] }; actions: Action[]; los?: string; outcome?: string; onQuit?: () => void }) => (
    <div data-testid="board" data-match-id={p.matchId} data-scenario={p.match.scenarioId} data-seed={p.match.seed} data-los={p.los ?? ''} data-actions={p.actions.length} data-balance={p.match.balance.join(',')} data-outcome={p.outcome ?? ''} data-forces={JSON.stringify(p.scenario.forces)}>
      <button onClick={p.onQuit}>quit board</button>
    </div>
  ),
}));

const sc = scenarioById('sk-s7')!;
const versionHash = rulesetFor(sc).versionHash;

/** A few legal actions from a real game, so the record is one the engine would accept. */
function someActions(n: number): Action[] {
  const { engine, state: s0 } = newGame(sc, 'br-test', { los: 'grid' });
  let state = s0;
  const out: Action[] = [];
  while (out.length < n && !state.result) {
    const legal = engine.legalActions(state, engine.currentDecision(state)!.owner);
    const a = legal[0]!;
    out.push(a);
    state = engine.submit(state, a).state;
  }
  return out;
}

function line(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    scenarioId: 'sk-s7',
    seed: 'br-test',
    mirror: false,
    los: 'grid',
    rulesVersion: versionHash,
    bots: { [sc.sides[0]!.side]: { name: 'Random' }, [sc.sides[1]!.side]: { name: 'Passive' } },
    actions: someActions(5),
    result: { winner: sc.sides[0]!.side, reason: 'objective' },
    ...over,
  });
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  reactAct(() => root.render(createElement(MemoryRouter, null, createElement(BotReplay))));
});
afterEach(() => {
  reactAct(() => root.unmount());
  host.remove();
});

/** Pick a file the way the browser does: set `files`, then fire `change`. */
async function load(bytes: Uint8Array, name = 'games.jsonl') {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File([bytes], name);
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await reactAct(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // The file is read asynchronously: let it finish, each wait its own act so React renders in between.
  const read = () => host.querySelector('[data-testid="status"]')?.textContent?.startsWith(`${name}:`) ?? false;
  for (let i = 0; i < 100 && !read(); i++) await reactAct(() => new Promise<void>((r) => setTimeout(r, 5)));
  if (!read()) throw new Error('the file was not read');
}
const text = () => host.textContent ?? '';
const entries = () => [...host.querySelectorAll<HTMLButtonElement>('button.replay-entry')];

describe('the bot replay page', () => {
  it('offers a file input for .jsonl and .gz', () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe('.jsonl,.gz');
  });

  it('lists each recorded game with its scenario, the bots and the result', async () => {
    await load(strToU8(`${line()}\n${line({ seed: 'two', result: { winner: null, reason: 'turn limit' } })}\n`));
    expect(entries()).toHaveLength(2);
    expect(entries()[0]!.textContent).toContain('sk-s7');
    expect(entries()[0]!.textContent).toContain('Random');
    expect(entries()[0]!.textContent).toContain('Passive');
    expect(entries()[0]!.textContent).toContain('objective');
    expect(entries()[1]!.textContent).toContain('Draw');
    expect(host.querySelector('[data-testid="board"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('lists a capped game and a game with no result, labelled instead of a winner, and replays them', async () => {
    await load(strToU8(`${line({ capped: true, result: null })}\n${line({ seed: 'nr', result: null })}\n`));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(entries()).toHaveLength(2);
    expect(entries()[0]!.textContent).toContain('capped · no result');
    expect(entries()[1]!.textContent).toContain('no result');
    expect(entries()[1]!.textContent).not.toContain('capped');
    await reactAct(async () => entries()[0]!.click());
    const board = host.querySelector<HTMLElement>('[data-testid="board"]')!;
    expect(board.dataset.outcome).toBe('capped · no result');
    expect(board.dataset.actions).toBe('5');
  });

  it('applies the recorded balance to the scenario handed to the board', async () => {
    await load(strToU8(`${line()}\n${line({ seed: 'bal', balance: ['am'] })}\n`));
    await reactAct(async () => entries()[0]!.click());
    const plain = host.querySelector<HTMLElement>('[data-testid="board"]')!;
    expect(plain.dataset.balance).toBe('');
    await reactAct(async () => host.querySelector<HTMLButtonElement>('[data-testid="board"] button')!.click());
    await reactAct(async () => entries()[1]!.click());
    const balanced = host.querySelector<HTMLElement>('[data-testid="board"]')!;
    expect(balanced.dataset.balance).toBe('am');
    expect(balanced.dataset.forces).not.toBe(plain.dataset.forces);
  });

  it('reads a gzipped file too', async () => {
    await load(gzipSync(strToU8(`${line()}\n`)), 'games.jsonl.gz');
    expect(entries()).toHaveLength(1);
  });

  it('opens the chosen game on the replay board as replay-<index>, with the recorded LOS mode and seed', async () => {
    await load(strToU8(`${line()}\n${line({ seed: 'two', mirror: true, los: 'pixel' })}\n`));
    await reactAct(async () => entries()[1]!.click());
    const board = host.querySelector<HTMLElement>('[data-testid="board"]')!;
    expect(board.dataset.matchId).toBe('replay-1');
    expect(board.dataset.scenario).toBe('sk-s7');
    expect(board.dataset.seed).toBe('two!mirror');
    expect(board.dataset.los).toBe('pixel');
    expect(board.dataset.actions).toBe('5');
    const first = (await reactAct(async () => board.querySelector('button')!.click()), host.querySelector('[data-testid="board"]'));
    // Quitting the board returns to the list, which is still there.
    expect(first).toBeNull();
    expect(entries()).toHaveLength(2);
  });

  it('passes grid LOS through for a record made with the default of the bot runner', async () => {
    await load(strToU8(`${line()}\n`));
    await reactAct(async () => entries()[0]!.click());
    expect(host.querySelector<HTMLElement>('[data-testid="board"]')!.dataset.los).toBe('grid');
  });

  it('shows the parser error and no entries for a record of another version', async () => {
    await load(strToU8(`${line({ v: 2 })}\n`));
    expect(entries()).toHaveLength(0);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('line 1');
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('unsupported version');
  });

  it('shows the errors above the list while still listing the good records', async () => {
    await load(strToU8(`not json\n${line()}\n`));
    expect(entries()).toHaveLength(1);
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('line 1');
    expect(alert.compareDocumentPosition(entries()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says so for an empty file', async () => {
    await load(new Uint8Array(0));
    expect(entries()).toHaveLength(0);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('empty file');
  });

  it('shows a message, not a board and not an exception, for an unknown scenario', async () => {
    await load(strToU8(`${line({ scenarioId: 'no-such-scenario' })}\n`));
    expect(entries()).toHaveLength(1);
    expect(entries()[0]!.textContent).toContain('no-such-scenario');
    await reactAct(async () => entries()[0]!.click());
    expect(host.querySelector('[data-testid="board"]')).toBeNull();
    expect(text()).toContain('no-such-scenario');
    expect(host.querySelector('[data-testid="unknown-scenario"]')).not.toBeNull();
    // A way back to the list.
    await reactAct(async () => host.querySelector<HTMLButtonElement>('[data-testid="unknown-scenario"] button')!.click());
    expect(entries()).toHaveLength(1);
  });

  it('warns about a different rules version but still opens the game', async () => {
    await load(strToU8(`${line({ rulesVersion: 'some-older-hash' })}\n`));
    expect(host.querySelector('[data-testid="rules-warning"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="rules-warning"]')!.textContent).toContain('some-older-hash');
    await reactAct(async () => entries()[0]!.click());
    expect(host.querySelector('[data-testid="board"]')).not.toBeNull();
  });

  it('does not warn when the rules version matches', async () => {
    await load(strToU8(`${line()}\n`));
    expect(host.querySelector('[data-testid="rules-warning"]')).toBeNull();
  });

  it('forgets the previous file when another is chosen', async () => {
    await load(strToU8(`${line()}\n${line({ seed: 'x' })}\n`));
    expect(entries()).toHaveLength(2);
    await load(strToU8(`${line({ v: 9 })}\n`), 'other.jsonl');
    expect(entries()).toHaveLength(0);
  });
});
