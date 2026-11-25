export * from './types';
export * from './util';
export * from './random';
export * from './pass';
export * from './heuristic';
// Heuristic 2: only the public surface (internals are imported by path; avoids name clashes with R1).
export { makeHeuristic2Bot, heuristic2Bot, heuristic2LegacyBot, heuristic2TunedWipBot, H2_TUNED_WIP_OVERRIDES, heuristic2DefenderWipABot, heuristic2DefenderWipBBot, heuristic2PlayFixesBot } from './heuristic2';
export { DEFAULT_PARAMS2, mergeParams2 } from './heuristic2/params';
export type { Heuristic2Params } from './heuristic2/params';
export { H2_EXCLUDED, isExcluded } from './heuristic2/excluded';
export type { ExcludedPair } from './heuristic2/excluded';
export * from './registry';
export * from './decide';
export * from './remote';
export * from './manifest';
// Search bots (R3): the factories and their defaults. Neither is in the registry (`BOTS`); the arena builds them from specs.
export { makeMcts2Bot, DEFAULT_MCTS2_CONFIG } from './search/mcts';
export type { Mcts2Bot, Mcts2Config, Mcts2Preset, Mcts2Runtime } from './search/mcts';
export { makeGreedy2Bot, DEFAULT_GREEDY2_CONFIG } from './search/greedy';
export type { Greedy2Bot, Greedy2Config, Greedy2Options } from './search/greedy';
export { searchesIn } from './search/scenarios';
export type { SearchSession, SearchStats } from './search/stats';
// Learned state value (R4): the feature vector, the model loader and the learned evaluation.
export { VALUE_FEATURE_NAMES, scenarioAttacker, valueFeatures, loadValueModel, predictAttackerWin, evaluateLearned } from './search/value';
export type { ValueModel, ValueModelProvenance } from './search/value';
// Imitation (R5): the action key, the decision sample and the action and context features.
export * from './imitation';
