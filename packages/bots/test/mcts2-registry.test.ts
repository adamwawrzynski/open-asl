import { describe, expect, it } from 'vitest';
import { BOT_CHOICES, BOTS, findBot, heuristic2Bot, makeMcts2Bot } from '../src';

/** The parameter hash of `mcts2` at 16 simulations, accepted by R3 validation SEA-004 (configuration `mcts2+eyJzaW1zIjoxNn0`). */
const VALIDATED_HASH = 'ddbffe80797bb7831780c906b99a7b9c8a7d06167e1c247ce11d5604da260d89';

const ORDER = ['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20'];

describe('mcts2 delivered in the registry (SEA-006)', () => {
  it('[SEA-006] mcts2 is registered under its own id, a picker-friendly name and its version', () => {
    const bot = BOTS['mcts2']!;
    expect(bot).toBeDefined();
    expect(findBot('mcts2')).toBe(bot);
    expect(bot.id).toBe('mcts2');
    expect(bot.name).toBe('Search (mcts2)');
    expect(bot.version).toBe('0.1-wip');
    expect(BOT_CHOICES.find((b) => b.id === 'mcts2')).toEqual({ id: 'mcts2', name: 'Search (mcts2)' });
  });

  it('[SEA-006] the registered bot reports the validated primary budget and its parameter hash', () => {
    const d = BOTS['mcts2']!.describe();
    expect(d.params.sims).toBe(16);
    expect(d.params).toMatchObject({ depthTurns: 1, opponentTurns: 1, exploration: Math.SQRT2 });
    expect(d.paramsHash).toBe(VALIDATED_HASH);
  });

  it('[SEA-006] the arena configuration mcts2+eyJzaW1zIjoxNn0 ({"sims":16}) resolves to the same parameter hash as the registered bot', () => {
    const payload = 'eyJzaW1zIjoxNn0';
    const config = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sims: number };
    expect(config).toEqual({ sims: 16 });
    expect(makeMcts2Bot(config).describe().paramsHash).toBe(BOTS['mcts2']!.describe().paramsHash);
  });

  it('[SEA-006] the parameter hash differs from heuristic2', () => {
    expect(BOTS['mcts2']!.describe().paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
  });

  it('[SEA-006] greedy2 is not registered', () => {
    expect(Object.keys(BOTS)).not.toContain('greedy2');
    expect(findBot('greedy2')).toBeUndefined();
    expect(BOT_CHOICES.map((b) => b.id)).not.toContain('greedy2');
  });

  it('[SEA-006] mcts2 is listed after heuristic2-t0 and before heuristic2-v20, and nothing else changed', () => {
    const ids = Object.keys(BOTS);
    expect(ids.indexOf('mcts2')).toBeGreaterThan(ids.indexOf('heuristic2-t0'));
    expect(ids.indexOf('mcts2')).toBe(ids.indexOf('heuristic2-v20') - 1);
    expect(ids).toEqual(ORDER);
    expect(BOT_CHOICES.map((b) => b.id)).toEqual(ORDER);
    expect(Object.keys(BOTS).filter((id) => id !== 'mcts2')).toEqual(['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'heuristic2-v20']);
  });
});
