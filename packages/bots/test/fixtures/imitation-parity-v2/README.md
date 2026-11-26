# imitation-parity-v2: the parity fixture of a schema 2 model (IMF-002)

The TypeScript forward pass (`src/imitation/forward.ts`) against the Python logits of a schema 2 model (`featureSchema` 2: the R5b encoding with 52 context and 33 candidate
numbers) trained by the real trainer. Test: `../../imitation-parity.test.ts` (the tests titled `IMF-002`). The schema 1 fixture is `../imitation-parity/`.

| file | what | produced by |
| --- | --- | --- |
| `config.json` | the training configuration (hidden sizes 16/16, embedding 4, head 16, 20 epochs, seed 0, `stdFloor` 0.01); equals `model.json` `provenance.config` | committed by hand, read by `train_bc` |
| `decisions.json` | 24 featurised decisions (6 evenly spread decisions with at most 40 legal actions of a seeded Heuristic 2 game of each of `sk-s7`, `lma-6`, `sk-s31`, `demo-armor`), float32-exact, plus `featureSchema`, the two name lists and the action types | `UPDATE_PARITY_V2=1`, the fork's `contextFeaturesV2` / `candidateFeaturesV2` |
| `model.json` | the model JSON of IMP-002 with `featureSchema` 2, float32-exact | the real trainer `asl_rl.train_bc` of the RL repo, on a dataset built from `decisions.json` (`python/tests/parity_v2_fixture.py`) |
| `logits.json` | the Python logits of every decision (float32-exact, one per candidate) plus the sha256 of the model and decisions files | `python -m asl_rl.parity` of the RL repo (the network rebuilt from `model.json` only) |

The model is trained on the decisions of the fixture themselves (the teacher's choice is the candidate with the largest first number, every fourth decision validation), so its
normalisation has the scale of the real schema 2 features (a path cost capped at 99: max |normalised input| 100 with the stored std floor 0.01) and the parity meets it.
The weights are not a strong policy; they only need to be non-trivial.

## Regeneration

RL repo `python/README.md`, "Parity fixture", "Schema 2". Only when the schema 2 features, the model format or the trainer change; in this order: decisions (`UPDATE_PARITY_V2=1 npx vitest run test/imitation-parity.test.ts`),
the dataset and the model (RL repo, `python/`), the Python logits. The Python test `tests/test_parity_schema2.py` fails when `logits.json` differs from what the generator writes.
