// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { ARENA_SCENARIOS } from '../src/match/arenaSetup';
import { DeployPanel } from '../src/lobby-v2/DeployPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.fn(async () => ({ matchId: 'm1' }));
vi.mock('../src/firebase', () => ({ api: (...a: unknown[]) => api(...(a as [])), errorOf: (e: unknown) => (e instanceof Error ? e : new Error(String(e))) }));
vi.mock('../src/auth/AuthProvider', () => ({ useMember: () => ({ status: 'member', profile: { activeMatchId: null } }) }));
vi.mock('../src/profile/usePublicProfile', () => ({ usePublicProfile: () => ({ profile: null, ready: true }) }));

let host: HTMLElement;
let root: Root;
let here = '';
function Where() {
  const l = useLocation();
  here = l.pathname + l.search;
  return null;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.mockClear();
  localStorage.clear();
});
afterEach(() => {
  reactAct(() => root.unmount());
  host.remove();
});

describe('the lobby deploy panel', () => {
  it('"Two computers" leads to the arena setup with this scenario chosen, and starts nothing', async () => {
    const scenario = ARENA_SCENARIOS[ARENA_SCENARIOS.length - 1]!;
    await reactAct(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/app/games'] }, createElement(DeployPanel, { scenario }), createElement(Where))));
    const card = [...host.querySelectorAll('button.mode-card')].find((b) => b.textContent?.includes('Two computers'))!;
    expect(card).toBeTruthy();
    await reactAct(async () => void card.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(here).toBe(`/app/bots?scenario=${scenario.id}`);
    expect(api).not.toHaveBeenCalled();
  });
});
