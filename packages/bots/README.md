# @asl/bots

Computer opponents for Open ASL. A bot is a `BotRuntime` (`src/types.ts`); a game starts one `BotSession` per side and asks it
to `choose` one of the legal actions. The registry (`src/registry.ts`) maps ids to bots; `registerBot`, `unregisterBot` and
`findBot` let remote bots join at runtime.

`decide` (`src/decide.ts`) takes an optional `rand`; when it is left out it falls back to `Math.random`, so the choice is not
reproducible. A caller that needs determinism (tests, the evaluation harness, replays of bot decisions) passes `rand`,
for example `rngFor(seed, side, botId)`, created once per (game, side) and reused for every decision: a fresh generator per
decision repeats the same first values and makes the random bot choose the same way every time.

## Remote bots (HTTP protocol, version 1)

A bot can run anywhere and be reached over HTTP+JSON. `base` is the address of one bot, for example
`https://bots.example/heuristic-r1`. `remoteBot(base, opts?)` (`src/remote.ts`) is the adapter; the web app and the
evaluation harness both use it.

**A bot never sees the full game state.** `view` is `redactState(...)` for the bot's own side (what that player may
see); `legal` is computed from the real state, and the bot answers with an index into it.

### `GET {base}/describe`

```json
{ "v": 1, "id": "heuristic-r1", "name": "Heuristic R1", "version": "1.0.3",
  "params": { "depth": 2 }, "paramsHash": "9f2c...", "supports": { "scenarios": ["sk-s7", "sk-s8"] } }
```

`supports` is optional (omitted: every scenario). The bot's id in the registry is `remote:` plus this `id`.

### `POST {base}/start`

```json
{ "session": "6f1c...-uuid", "scenarioId": "sk-s7", "side": "ger", "seed": "abc", "balance": ["rus"] }
```

`balance` is sent only when the game has balance options. Answer: `{}`.

`seed` is **not** the game's dice seed: it is a per-bot value, `sha256Hex(gameSeed + '|' + side + '|' + botId)`
(`derivedSeed` in `src/util.ts`, with `botId` = `remote:<id>`), so a bot cannot predict the dice. It is deterministic for
the same game, side and bot, differs between sides and bots, and is the same in `/start` and every `/choose` of a
session. Use it to seed the bot's own randomness.

### `POST {base}/choose`

```json
{ "session": "6f1c...-uuid", "view": { "...": "redacted GameState" }, "legal": [ { "type": "endPhase", "side": "ger", "decisionId": "d1" } ],
  "seed": "abc", "budgetMs": 2000 }
```

Answer: `{ "index": 0 }`, an index into `legal`. `budgetMs` is optional. A network error, a status other than 2xx, a body that is
not JSON, an index outside `legal`, or no answer within 30 s (the default `timeoutMs`) is an error: the game shows it and
pauses; it never falls back to another bot.

### `POST {base}/end`

```json
{ "session": "6f1c...-uuid" }
```

Answer: `{}`. Sent without waiting when the game ends or the session is dropped.

### Trust and limits

The `seed` a remote bot receives is derived from the game seed and does not reveal it, but only as long as the game seed
is not guessable: the derivation is not keyed, so a hostile bot could brute-force a predictable seed (the arena's default
`arena-*` seeds, or the `arena` default taken from the address) and recover the dice. Remote bots are trusted not to
cheat in normal use. A bot you do not trust should be played only with unguessable seeds (the harness: pass a random
`--seed-prefix`; the web arena: type a random seed).

### Addresses and CORS

`https:` addresses work from any page; `http:` only for `localhost`, `127.0.0.1` and `[::1]` (browsers block other plain-http
requests as mixed content). An address must not contain a user name or password, a query string or a fragment (send a key
with the `headers` option). Requests never follow redirects (`redirect: 'error'`), and an answer larger than 256 KB is an
error. The web app calls the bot from the player's browser, so the server must answer `OPTIONS`
preflight requests and send:

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Headers: content-type
Access-Control-Allow-Methods: GET, POST, OPTIONS
```

(add any custom header you use with the `headers` option to `Access-Control-Allow-Headers`). Everything in `view` is sent
to the address the player entered, so only add bots you trust.

## Manifest (a list of bots)

`loadManifest(url)` (`src/manifest.ts`) reads a JSON list; `registerManifestBots(entries)` connects each entry through
`remoteBot` and registers it as `remote:<id>` with a name like "Heuristic R1 (hard, ~1480)".

```json
{ "v": 1,
  "bots": [
    { "id": "heuristic-r1", "name": "Heuristic R1", "version": "1.0.3", "description": "Scores moves by a hand-tuned evaluation.",
      "level": "hard", "endpoint": "heuristic-r1", "params": { "depth": 2 }, "paramsHash": "9f2c...",
      "rating": { "global": 1480, "perScenario": { "sk-s7": 1510 } },
      "supports": { "scenarios": ["sk-s7"] } } ] }
```

- `v` must be `1`; `id` matches `^[a-z0-9._-]{1,40}$`; `level` is `easy`, `medium` or `hard`.
- `endpoint` may be relative; it is resolved against the manifest's address.
- An invalid entry is skipped; the reasons are in the `warnings` property of the returned array.
- The bot list address follows the same rules as a bot address (https, or http on localhost; no credentials, query or
  fragment). Fetching it has a time limit (30 s by default, `timeoutMs`; `signal` aborts it), does not follow redirects, and
  the list may not be larger than 1 MB.
- A bot list that is not on this machine may not list `localhost` / `127.0.0.1` / `[::1]` endpoints (they are skipped with a warning);
  a list served from `http://localhost` may.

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
| `balance` | `string[]` | Optional. Ids of the balance options (sides) the game was played with, as for `applyBalance`; absent or `null` means none. The replay applies them to the scenario before rebuilding the game. |
| `bots[side].name` | string | Display name of the bot that played each side. |
| `actions` | `Action[]` | Every action of the game, in order. |
| `result` | `{ winner, reason }` or `null` | Final result. `null` (or absent) for a game with no result. |
| `capped` | boolean | Optional. `true` when the runner stopped the game at its action limit. |

All other fields are ignored, so a runner can add its own. A game marked `capped` (stopped at the action limit) or with
`result: null` is a valid recording: it replays through the engine to its last action and is shown as "capped · no
result" (or "no result") instead of a winner.

The parser never throws. An empty file, a truncated gzip, a line that is cut off or is not valid JSON, an unknown
`v`, a malformed `result` or `balance`, or a missing required field is reported in `errors`; the other lines are still read.

### Mirrored seeds

A mirrored game turns every die over. It is replayed with the seed `seed + '!mirror'` (the `MIRROR` constant of
`@asl/engine`), so `seed` in the file stays the base seed and `mirror: true` selects the suffix.
