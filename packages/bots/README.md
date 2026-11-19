# @asl/bots

Bot runtimes for Open ASL (`random`, `pass`, and the registry that resolves them) plus the `decide` helper.

## Recorded game file contract

A runner that plays bot games records them as JSON Lines: one game per line, optionally gzipped (the web app
recognises gzip by its `1f 8b` header). A gzip file may hold several concatenated members, for example one per
record appended as games finish; all members are read, and a cut-off last member is reported as an error while the
earlier records are kept. The web replay page (`apps/web/src/match/replayFile.ts`) reads a file and
rebuilds each game through the engine from the recorded seed and actions; it never uses stored game states.

Fields the replay reads from each line:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | `1` | File format version. Any other value is rejected. |
| `scenarioId` | string | Scenario the game was played on. |
| `seed` | string | Dice seed, without the mirror suffix. |
| `mirror` | boolean | `true` for an antithetic (mirrored) game. |
| `los` | `'grid'` or `'pixel'` | Line-of-sight mode the game was played with. |
| `rulesVersion` | string | Version of the rules the game was recorded under. |
| `bots[side].name` | string | Display name of the bot that played each side. |
| `actions` | `Action[]` | Every action of the game, in order. |
| `result` | `{ winner, reason }` | Final result. Must not be `null`. |

All other fields are ignored, so a runner can add its own. A game marked `capped` (stopped at the action limit)
or with `result: null` is not replayable and is reported as an error.

The parser never throws. An empty file, a truncated gzip, a line that is cut off or is not valid JSON, an unknown
`v`, or a missing required field is reported in `errors`; the other lines are still read.

### Mirrored seeds

A mirrored game turns every die over. It is replayed with the seed `seed + '!mirror'` (the `MIRROR` constant of
`@asl/engine`), so `seed` in the file stays the base seed and `mirror: true` selects the suffix.
