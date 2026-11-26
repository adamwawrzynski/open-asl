# imitation-parity: the parity fixture of IMP-003

The TypeScript forward pass (`src/imitation/forward.ts`) against the Python logits of a model trained by the real trainer. Test: `../../imitation-parity.test.ts`.

| file | what | produced by |
| --- | --- | --- |
| `config.json` | the training configuration (hidden sizes 32/16, embedding 8, head 32, 8 epochs, seed 0, `stdFloor` 0.01); equals `model.json` `provenance.config` | committed by hand, read by `train_bc` |
| `model.json` | the model JSON of IMP-002, float32-exact | the real trainer `asl_rl.train_bc` of the RL repo |
| `decisions.json` | 244 featurised decisions (`context`, `candidates: [{type, numeric}]`, plus `scenario`, `side`, `attacker`, `turn` as annotations), float32-exact | `UPDATE_PARITY=1`, the fork's own `contextFeatures` / `candidateFeatures` on real positions of seeded Heuristic 2 games |
| `logits.json` | the Python logits of every decision (float32-exact, one per candidate) plus the sha256 of the model and decisions files | `python -m asl_rl.parity` of the RL repo (the network rebuilt from `model.json` only) |

## Deviation from the spec wording

IMP-003 says the decisions are "stored in a dataset shard". The fork has no IMD-004 reader (the dataset format is written by the arena package of the RL repo and read by the
Python reader), so `decisions.json` is a JSON of the featurised decisions instead: self-contained, and it carries exactly the inputs a shard carries (the context vector and, per
candidate, the type index and the numeric features). The spec text is amended at archive.

## Regeneration (RL repo `python/README.md`, "Parity fixture")

Only when the features, the model format or the trainer change; in this order:

```
# RL repo, python/: a real run of the trainer on the RL fixture dataset (60 samples), from a clean checkout so that provenance.trainerCommit is exact
uv run python -m asl_rl.train_bc --dataset ../packages/arena/test/fixtures/imitation-fixture --config <this dir>/config.json --out <empty dir>
cp <empty dir>/model.json <this dir>/model.json
# fork, packages/bots: the decisions (seeded games of the 14 SEARCH_SCENARIOS, seed `imd`; 16 evenly spread decisions per scenario + the largest + one per missing action type)
UPDATE_PARITY=1 npx vitest run test/imitation-parity.test.ts
# RL repo, python/: the Python logits
uv run python -m asl_rl.parity --model <this dir>/model.json --decisions <this dir>/decisions.json --out <this dir>/logits.json
```

The Python test `tests/test_parity.py` fails when `logits.json` differs from what the last command writes, and checks the logits against the torch forward of the model.

## The `stdFloor` note

The 60-sample training data leaves many features constant. With the format floor alone (1e-6) a play-time value of such a feature is divided by 1e-6 (normalised inputs up to
9e5, logits of -1950 .. -92, where float32 resolves 1e-4 only). The trainer therefore stores `max(std, stdFloor)` (`stdFloor` default 0.01, written explicitly in `config.json`);
the format floor in `forward.ts` / `model.ts` is unchanged. Both parity tests guard the scale: max |normalised input| and max |logit| below 1e3 (now 262 and 6.4) and every
stored std at least 0.01.
