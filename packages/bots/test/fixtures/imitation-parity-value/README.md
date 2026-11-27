# imitation-parity-value: the parity fixture of a policy-value model (PPO-001)

The TypeScript combined forward (`forwardPolicyValue` in `src/imitation/forward.ts`) against the Python logits AND values of a schema 2 model with the optional
`value` head (a relu MLP over the context encoder output, nested rows `[out][in]`). Test: `../../imitation-parity-value.test.ts` (the tests titled `PPO-001`): every logit
and the value of every decision within 1e-4 of the Python number. The schema 2 fixture without a head is `../imitation-parity-v2/`.

| file | what | produced by |
| --- | --- | --- |
| `decisions.json` | the 24 featurised schema 2 decisions of `../imitation-parity-v2/decisions.json`, byte for byte | `cp` |
| `model.json` | the model JSON with `featureSchema` 2 and `value: {hidden: [8, 4], layers}` (3 layers), float32-exact; context 12, candidate 12, embedding 4, head 12 | `python/tests/parity_value_fixture.py` of the RL repo: the real `CandidateScorer` with a value head, the normalisation of the decisions (`stdFloor` 0.01), seed 0, 40 full-batch AdamW steps (lr 0.01) on the policy cross-entropy plus 0.5 times the squared error of the value to the synthetic target `tanh(mean(normalised context))`, exported by `train_bc.export_model` |
| `config.json` | the configuration the model was built with (`config` equals `model.json` `provenance.config`, plus `valueHidden`, `steps`, `valueCoef`, `valueTarget`) | `parity_value_fixture.py` |
| `logits.json` | the Python logits (one per candidate) and `values` (one per decision), float32-exact, plus the sha256 of the model and decisions files | `python -m asl_rl.parity` of the RL repo (the network rebuilt from `model.json` only, numpy float64) |

The weights are not a strong policy or value function; they only need to be non-trivial (distinct values over the decisions, logits and values of a sane scale).

## Regeneration

Only when the features, the model format or the trainer change; RL repo `python/README.md`, "Policy-value model". From the RL repo, `python/tests` (set `<fork>` to the
fork checkout; `PYTHONPATH=..:.`):

```
uv run python parity_value_fixture.py <fork>/packages/bots/test/fixtures/imitation-parity-v2/decisions.json <fork>/packages/bots/test/fixtures/imitation-parity-value
cp <fork>/packages/bots/test/fixtures/imitation-parity-v2/decisions.json <fork>/packages/bots/test/fixtures/imitation-parity-value/decisions.json
cd .. && uv run python -m asl_rl.parity --model <fork>/packages/bots/test/fixtures/imitation-parity-value/model.json --decisions <fork>/packages/bots/test/fixtures/imitation-parity-value/decisions.json --out <fork>/packages/bots/test/fixtures/imitation-parity-value/logits.json
```

If the decisions of the schema 2 fixture are regenerated (`UPDATE_PARITY_V2=1`), regenerate this one after it. The Python test `tests/test_parity_value.py` fails when
`logits.json` differs from what the generator writes from the committed model and decisions. `model.json` `provenance.trainerCommit` is the RL commit the model was
built at (`+dirty` when the RL worktree had unrelated tracked changes).
