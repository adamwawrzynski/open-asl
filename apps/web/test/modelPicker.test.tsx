// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { findBot, unregisterBot } from '@asl/bots';
import { ModelPicker } from '../src/match/ModelPicker';
import { forgetRemoteBots } from '../src/ai/remoteBots';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const describeBody = { v: 1, id: 'rl1', name: 'Heuristic R1', version: '1.4', params: {}, paramsHash: 'h' };
const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

let host: HTMLElement;
let root: Root;
let changes: string[];
let fetchMock: ReturnType<typeof vi.fn>;

function Harness({ initial = 'random' }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return createElement(ModelPicker, { value, onChange: (id: string) => (changes.push(id), setValue(id)) });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  changes = [];
  fetchMock = vi.fn(async () => jsonResponse(describeBody));
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
});
afterEach(() => {
  reactAct(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  unregisterBot('remote:rl1');
  forgetRemoteBots();
});

const render = (initial?: string) => reactAct(() => root.render(createElement(Harness, { initial })));
const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;
async function type(el: HTMLInputElement, value: string) {
  await reactAct(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const click = (el: Element) => reactAct(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('ModelPicker', () => {
  it('lists the built-in bots and picking one makes no request', async () => {
    await render();
    const select = host.querySelector('select')!;
    expect([...select.options].map((o) => o.value)).toEqual(expect.arrayContaining(['random', 'pass']));
    await reactAct(async () => {
      select.value = 'pass';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(changes).toEqual(['pass']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Test connection shows the bot name and version', async () => {
    await render();
    await type(input('Endpoint URL'), 'https://bots.example/rl1');
    await click(button('Test connection'));
    expect(fetchMock).toHaveBeenCalledWith('https://bots.example/rl1/describe', expect.anything());
    expect(host.textContent).toContain('Heuristic R1');
    expect(host.textContent).toContain('1.4');
  });

  it('adding the tested bot registers, saves and selects it, with the one-time privacy note', async () => {
    await render();
    await type(input('Endpoint URL'), 'https://bots.example/rl1');
    await click(button('Test connection'));
    await click(button('Use this bot'));
    expect(findBot('remote:rl1')).toBeDefined();
    expect(changes).toEqual(['remote:rl1']);
    expect(JSON.parse(localStorage.getItem('asl.botEndpoints')!)).toMatchObject({ endpoints: ['https://bots.example/rl1'] });
    expect(host.textContent).toContain('Game state visible to this bot is sent to the URL you entered');
  });

  it('refuses http: for a remote host without a request, and accepts http://localhost', async () => {
    await render();
    await type(input('Endpoint URL'), 'http://example.com');
    await click(button('Test connection'));
    expect(host.textContent).toMatch(/mixed content/i);
    expect(fetchMock).not.toHaveBeenCalled();
    await type(input('Endpoint URL'), 'http://localhost:8787');
    await click(button('Test connection'));
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:8787/describe', expect.anything());
    expect(host.textContent).not.toMatch(/mixed content/i);
    expect(host.textContent).toContain('Heuristic R1');
  });

  it('shows the message when the connection fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await render();
    await type(input('Endpoint URL'), 'https://down.example');
    await click(button('Test connection'));
    expect(host.textContent).toContain('Could not reach https://down.example/describe');
  });

  it('loads a list from a manifest URL and offers its bots', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/manifest.json')
        ? jsonResponse({ v: 1, bots: [{ id: 'rl1', name: 'Heuristic R1', version: '1.4', level: 'hard', endpoint: 'rl1', rating: { global: 1480 } }] })
        : jsonResponse(describeBody),
    );
    await render();
    await type(input('Bot list URL'), 'https://models.example/manifest.json');
    await click(button('Load list'));
    const select = host.querySelector('select')!;
    expect([...select.options].map((o) => o.textContent)).toContain('Heuristic R1 (hard, ~1480)');
    expect(JSON.parse(localStorage.getItem('asl.botEndpoints')!)).toMatchObject({ manifests: ['https://models.example/manifest.json'] });
  });

  it('still works when localStorage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await render();
    await type(input('Endpoint URL'), 'https://bots.example/rl1');
    await click(button('Test connection'));
    await click(button('Use this bot'));
    expect(changes).toEqual(['remote:rl1']);
    vi.restoreAllMocks();
  });
});
