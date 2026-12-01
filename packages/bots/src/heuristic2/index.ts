import type { BotRuntime } from '../types';
import { paramsHash } from '../util';
import { mergeParams2 } from './params';
import type { H2Hooks } from './context';
import type { Heuristic2Params } from './params';
import { createHeuristic2Policy } from './policy';

export * from './params';
export * from './context';
export * from './policy';
export * from './excluded';

/** How a Heuristic 2 bot presents itself in the registry (the default is the current one, `heuristic2` 2.1). */
export interface H2Identity {
  id: string;
  name: string;
  version: string;
}

const CURRENT: H2Identity = { id: 'heuristic2', name: 'Heuristic 2.1 (maneuver-first, defender fix)', version: '2.1' };

/**
 * The Heuristic 2 bot with `over` applied on top of the default parameters. Unless `identity` says otherwise every
 * variant has the id `heuristic2` and the same version; `describe().paramsHash` tells the variants apart. One policy
 * (with its own memory) per session. `hooks` (tests, diagnostics) are shared by every session of the bot.
 */
export function makeHeuristic2Bot(over: Partial<Heuristic2Params> = {}, hooks: H2Hooks = {}, identity: H2Identity = CURRENT): BotRuntime {
  const params = mergeParams2(over);
  const hash = paramsHash({ ...params });
  return {
    id: identity.id,
    name: identity.name,
    version: identity.version,
    describe: () => ({ params: { ...params }, paramsHash: hash }),
    supports: () => true,
    start: async (init) => {
      const policy = createHeuristic2Policy(init, params, hooks);
      return {
        choose: async (req) => policy(req),
        dispose: () => {},
      };
    },
  };
}

/** The Heuristic 2 bot with the default parameters. */
export const heuristic2Bot: BotRuntime = makeHeuristic2Bot();

/**
 * Heuristic 2 as it played the defender before the defender fix: the shared fire end threshold (0.3 instead of
 * `pDefFireEndBelow` 0.15) and the attacker's achieved goals dropped (`pDefKeepAchieved` 0). Offered in the bot picker
 * next to `heuristic2` to compare the two.
 */
export const heuristic2LegacyBot: BotRuntime = makeHeuristic2Bot(
  { pDefKeepAchieved: 0, pDefFireEndBelow: 0.3 },
  {},
  { id: 'heuristic2-v20', name: 'Heuristic 2.0 (before the defender fix)', version: '2.0' },
);

/**
 * The 22 searched genes of a snapshot of an in-progress CMA-ES tuning run (generation 5, training objective 0.6037).
 * UNVALIDATED: the vector was selected on the training seeds, so the winner's curse applies and its objective
 * overstates how it plays elsewhere. It is NOT the accepted `heuristic2-t1`: that id is reserved for the vector that
 * passes the pre-registered validation. Every other parameter keeps its default.
 */
export const H2_TUNED_WIP_OVERRIDES: Partial<Heuristic2Params> = {
  wPathExposure: 0.816529503616,
  wPathCover: 0.896242218774,
  pStopThreat: 2.04652680993,
  wUrgency: 0.384046967585,
  pAllInTurns: 2.64781805355,
  pManeuverSurplus: 1.9186306929,
  pMinSupportShare: 0.329478015491,
  pBlockerRangeFactor: 1.23951661305,
  pSpareTargets: 2,
  pSwitchMargin: 0.546275939585,
  fireEndBelow: 0.0305654904006,
  wBreak: 0.71601721146,
  wPin: 0.612517311804,
  wKill: 2.30067250894,
  wBlocker: 1.67700046483,
  wHolder: 0.173196235058,
  wOtherTarget: 1.34866753269,
  pAlreadySuppressed: 0.353646534348,
  wKillVp: 0.511873668745,
  wFireOpportunity: 0.497572104835,
  wVetoRisk: 1.73881044481,
  wLossRatio: 1.07673773683,
};

/**
 * Heuristic 2 with `H2_TUNED_WIP_OVERRIDES`: a work-in-progress snapshot of the tuning run, offered in the bot picker
 * (and the default computer opponent of the app) until the validated vector replaces it as `heuristic2-t1`.
 */
export const heuristic2TunedWipBot: BotRuntime = makeHeuristic2Bot(
  H2_TUNED_WIP_OVERRIDES,
  {},
  { id: 'heuristic2-t0', name: 'Heuristic 2.2 (tuned, work in progress)', version: '2.2-wip' },
);

/**
 * The three defender-only genes of the two best candidates of the Stage B campaign (defender tuning, population 6 x 5
 * generations, training objective 0.684375 each, base 0.654 with noise SD 0.017). UNVALIDATED: selected on the training
 * seeds, so the winner's curse applies. They change play only for a side with a defender posture; every other parameter
 * keeps its default (the attacker genes of `heuristic2-t0` are NOT included). NOT the accepted `heuristic2-t2`: that id
 * is reserved for the vector that passes the pre-registered Stage B validation.
 */
export const H2_DEFENDER_WIP_A_OVERRIDES: Partial<Heuristic2Params> = {
  pCounterattackRatio: 1.2001558579,
  wPreserve: 1.63640692687,
  pDefFireEndBelow: 0.119950956863,
};

export const H2_DEFENDER_WIP_B_OVERRIDES: Partial<Heuristic2Params> = {
  pCounterattackRatio: 1.63114852579,
  wPreserve: 2.23439020889,
  pDefFireEndBelow: 0.129873454075,
};

export const heuristic2DefenderWipABot: BotRuntime = makeHeuristic2Bot(
  H2_DEFENDER_WIP_A_OVERRIDES,
  {},
  { id: 'heuristic2-d1', name: 'Heuristic 2.3 A (defender-tuned, work in progress)', version: '2.3-wip-a' },
);

export const heuristic2DefenderWipBBot: BotRuntime = makeHeuristic2Bot(
  H2_DEFENDER_WIP_B_OVERRIDES,
  {},
  { id: 'heuristic2-d2', name: 'Heuristic 2.3 B (defender-tuned, work in progress)', version: '2.3-wip-b' },
);

/**
 * The defaults with all six play-defect fixes on (`fixVehicleInTarget`, `fixLosFp`, `fixOwnMeleeFire`,
 * `fixSmallArmsVsVehicles`, `fixCcAttack`, `fixClearPosture` at 1): the FULL candidate that the FIX-008 validation
 * accepted. Nothing else differs from `heuristic2`, whose flags stay at 0.
 */
export const heuristic2PlayFixesBot: BotRuntime = makeHeuristic2Bot(
  { fixVehicleInTarget: 1, fixLosFp: 1, fixOwnMeleeFire: 1, fixSmallArmsVsVehicles: 1, fixCcAttack: 1, fixClearPosture: 1 },
  {},
  { id: 'heuristic2-f1', name: 'Heuristic 2.4 (play fixes)', version: '2.4' },
);
