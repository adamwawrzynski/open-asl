// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BOT_CHOICES } from '@asl/bots';
import { BOT_CODES, botLabel } from '../src/ai/bots';
import { ModelPicker } from '../src/match/ModelPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('bot code names in the app', () => {
  it('appends the code name in brackets to the registered name', () => {
    expect(botLabel({ id: 'heuristic2-f1', name: 'Heuristic 2.4 (play fixes)' })).toBe('Heuristic 2.4 (play fixes) [f1]');
    expect(botLabel({ id: 'heuristic2-d1', name: 'Heuristic 2.3 A (defender-tuned, work in progress)' })).toBe('Heuristic 2.3 A (defender-tuned, work in progress) [d1]');
  });

  it('leaves a bot without a code name unchanged', () => {
    expect(botLabel({ id: 'random', name: 'Random legal moves' })).toBe('Random legal moves');
    expect(botLabel({ id: 'remote:x', name: 'Mine' })).toBe('Mine');
  });

  it('has a code for every Heuristic 2 variant that is not the default and only for registered bots', () => {
    expect(BOT_CODES).toEqual({ 'heuristic2-v20': 'v20', 'heuristic2-t0': 't0', 'heuristic2-d1': 'd1', 'heuristic2-d2': 'd2', 'heuristic2-f1': 'f1' });
    const ids = new Set(BOT_CHOICES.map((b) => b.id));
    for (const id of Object.keys(BOT_CODES)) expect(ids.has(id)).toBe(true);
  });

  describe('picker', () => {
    let host: HTMLElement;
    let root: Root;
    beforeEach(() => {
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
    });
    afterEach(() => {
      reactAct(() => root.unmount());
      host.remove();
    });

    it('shows the code names in the built-in options and keeps the ids as values', () => {
      reactAct(() => root.render(createElement(ModelPicker, { value: 'random', onChange: () => {} })));
      const options = [...host.querySelectorAll('optgroup[label="Built in"] option')] as HTMLOptionElement[];
      const byId = new Map(options.map((o) => [o.value, o.textContent]));
      expect(byId.get('heuristic2-f1')).toBe('Heuristic 2.4 (play fixes) [f1]');
      expect(byId.get('heuristic2-t0')).toBe('Heuristic 2.2 (tuned, work in progress) [t0]');
      expect(byId.get('heuristic2-v20')).toBe('Heuristic 2.0 (before the defender fix) [v20]');
      expect(byId.get('heuristic2')).toBe('Heuristic 2.1 (maneuver-first, defender fix)');
      expect(byId.get('random')).toBe('Random legal moves');
    });
  });
});
