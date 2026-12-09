# Doubao desktop "work-task" agent: estimated usage

## TL;DR

The Doubao desktop app does not write token usage to disk. The usage numbers the
app shows are rendered in the client and used for quota accounting; none of them
reach a file that can be read afterwards. TokenTracker therefore treats this
source as an **estimate**, and it is **opt-in** (`TOKENTRACKER_DOUBAO_ESTIMATE=1`).

The source covers the desktop app's work-task / Agent mode (`agent_mode`). It
does not cover the web chat, and it does not cover the Volcano Ark API.

## Calibration against the client

The client computes an exact bill for every request and streams it to the
renderer as `context_window_usage` (system prompt, messages, skills, tools and
`total_window_size`). It is not written for every round; the live work-task stream is only
readable from the renderer's memory, but the launcher and COT stores keep
copies in their IndexedDB LevelDB logs. The 2026-12-09 snapshot for the main agent was:

| Part | Tokens |
| --- | ---: |
| system prompt | 4,084 |
| messages | 74,377 |
| skills | 9,216 |
| tools / sub-agent output | 144,964 |
| **total** | **232,641** |

`tools` is accumulated tool and sub-agent output, not a schema: in the same
conversation it grew from 7k to 155k as tools ran, and a sub-agent had only
14k. The transcript already contains that output, so the estimator only adds
the fixed system prompt and skill catalog.

## Persisted usage audit

`scripts/doubao-usage-audit.cjs` read-only scans the write-ahead logs of three
IndexedDB stores and prints the `context_window_usage` records the client
already wrote:

- `chrome_doubao-general-agent-cot_0`: work-task COT records
- `chrome_doubao-launcher_0`: launcher chat
- `chrome_doubao-text-picker_0`: text picker

Samples read on 2026-12-09:

| Source | Conversation | System | Messages | Skills | Tools | Total | Window |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| work-task COT | 38439959768998146 | 9,977 | 27,249 | 8,770 | 133,993 | 179,989 | 256,000 |
| launcher round 1 | - | 6,126 | 13,265 | 0 | 0 | 19,391 | 300,000 |
| launcher round 12 | 38453224660465154 | 6,345 | 15,755 | 52 | 54,785 | 76,937 | 256,000 |
| text picker | 545195229592322 | 8,132 | 20,886 | 0 | 21,652 | 50,670 | 256,000 |

Launcher round 1 is a text-only short chat. Decoding the same record as UTF-16
gives 12,920 CJK characters plus 2,871 ASCII/other characters, or 13,718 tokens
with the current heuristic; the client reports 13,265, a +3.4% error. That
supports keeping CJK 1 token/char and other 3.6 chars/token; do not switch to
the 1.7 chars/token guide from the `bbpe155k` tool description.

The audit is read-only: it does not open the database for writing and does not
touch the client. It only covers rounds already flushed to LevelDB. The live
work-task SSE still exists only in renderer memory, so the persistent source
remains the trajectory estimate.

## The only readable input: session trajectories

Every agent run appends to a transcript under:

```
%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace
  \.sessions\<session-id>\agents\<agent-name>\system\trajectory.jsonl
```

Each line is one JSON record with a role of `user`, `assistant` or `tool`:

```json
{"role":"user","content":"..."}
{"role":"assistant","content":"...","tool_calls":[{"function":{"name":"...","arguments":"..."}}]}
{"role":"tool","content":"...","tool_call_id":"..."}
```

There are no timestamps and no `usage` fields. That is the entire raw material.

## Estimation model

Each tool round-trip in Agent mode is a full model request: system prompt, tool
schemas and the whole conversation so far (including tool output) are re-sent.
So, per assistant record:

- **input** = fixed overhead (system prompt + skill catalog) + the accumulated
  conversation (messages, tool calls and tool output) up to that turn, capped
  at the input limit
- **output** = this assistant message plus its tool-call names and arguments
- **token conversion** = 1 token per CJK character, 1 token per 3.6 characters
  otherwise

The fixed overhead has two parts:

- **System prompt**: assembled server-side and never written to disk. The live
  snapshot was 4,084 tokens; the estimator uses a 4,000 floor.
- **Skill catalog**: the bundled manifest's 105 skills, injected as "name +
  ~80-character description + location" on every request. At 80 characters the
  measured catalog is 9,229 tokens, matching the reported 9,216. User skill
  roots are loaded on demand and are not part of this catalog.

On the development machine the fixed overhead is therefore about 13.2k tokens,
not 37k. The previous version also added every user `SKILL.md`; that overcounted
the catalog roughly threefold.

## Enabling it

```powershell
$env:TOKENTRACKER_DOUBAO_ESTIMATE = "1"
tokentracker sync
```

Optional variables:

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKENTRACKER_DOUBAO_HOME` | Workspace root (another user profile, another machine) | `%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace` |
| `TOKENTRACKER_DOUBAO_MODEL` | Model name written to the queue | `doubao-agent` |
| `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS` | Override the fixed overhead (system + catalog); disables catalog measurement | unset |
| `TOKENTRACKER_DOUBAO_SKILL_CATALOG` | `0` disables catalog measurement and keeps only the 4,000 floor | on |
| `TOKENTRACKER_DOUBAO_IMAGE_TOKENS` | Tokens per attached image | `1000` |
| `TOKENTRACKER_DOUBAO_CONTEXT_LIMIT` | Input cap; `0` disables truncation | `232000` |

Rows are written with `source=doubao` and `model=doubao-agent`. They carry no
billing relationship: `total_cost_usd` is always 0.

## Incrementality and de-duplication

- A byte cursor tracks how much of each transcript has been read; the trailing
  partial line is left for the next run.
- `conversation_count` counts a session once.
- If a transcript shrinks (the runtime rewrote it), it is rescanned from the
  start but the already-counted prefix is skipped, so nothing is double-billed.
- Cursors are keyed by absolute path and capped at 5000 entries; an evicted
  session that reappears is re-counted from scratch.
- The parser runs on manual sync and on the desktop refresh loop, but is skipped
  by the 5-minute lightweight background sync to keep estimates from churning
  in and out of the queue.

## Time attribution

Transcripts have no timestamps, so rounds discovered in one sync are attributed
to the half-hour bucket of the **file's last write time**. With frequent syncs
this is close to real time; a one-off backfill concentrates each session into
the bucket where the session ended.

Buckets are keyed by source + model + half-hour and hold cumulative values for
that window, not a limit. Several sessions ending in the same half-hour merge
into one row, so there are fewer rows than sessions. Buckets keep growing over
time; there is no cap.

## Known limitations

1. Not billing data. Real invoices include cache hits and server-side tool
   overhead that this cannot reproduce.
2. The 4,000-token system-prompt floor is a constant; the live snapshot was
   4,084, so the fixed block is within 1%.
3. Reasoning / thinking tokens are not in the transcript and are not counted,
   so output is understated.
4. Cache hits are not modeled; everything is priced as uncached input, so input
   is overstated.
5. Images are estimated at 1000 tokens each regardless of resolution; attached
   files are not counted at all.
6. Only the `Default` profile directory is scanned.
7. Time resolution is half an hour because the transcript has no per-record
   timestamps.
8. The catalog assumes the bundled manifest is injected in full. The live
   snapshot confirms 9,216 tokens for 105 skills; re-measure if the client
   changes the catalog or the description length.
9. Long sessions are capped at 232k. The client reports a 300k window but
   compacts at the `300k_230` profile's 230k input limit; the observed maximum
   was 232,641. The exact compaction rule is inferred from snapshots, not
   documented.
10. The character-based tokenizer is still an approximation. The text-only
    short sample was +3.4%, tool-heavy sessions are around 5%, and very short
    sessions can still be worse.

## Can the system prompt be read?

Partly, but not fully:

- The installed bundle at
  `Application\app\local_webcontents\extensions\ai-views\static\js\39371.js`
  contains the client-side tool descriptions that are assembled locally, such
  as the full `create_agent` blurb.
- The main prompt (identity, safety rules, collaboration protocol) is delivered
  by the server. It is not in the bundle: logs, LevelDB, IndexedDB and the
  `saman_*` stores contain no request bodies. The `base-*.tar.zst` runtime
  bundle only ships node, python and pwsh; there is no prompt inside.

The live snapshot gives the exact system prompt (4,084), so the fixed block is
calibrated. The remaining uncertainty is the character tokenizer and the
client's compaction policy, not the system prompt.

## Verifying

```powershell
# How many transcripts exist on this machine, and is the switch on
tokentracker status

# Full sync (parses Doubao transcripts when the switch is on)
tokentracker sync
```

`status` shows a line such as:

```
- Doubao work-task agent: passive ESTIMATE (42 agent transcripts found, enabled, ~13.2k system tokens/request)
```

## Why not real numbers

Before writing the parser these locations were checked and none carry token
detail:

- `User Data\sdk_storage\log\saman_*.log`, `agent_infra_*.log`: events and
  paths only, no request bodies or usage.
- `User Data\Tea\tea.db`: telemetry database, no token fields.
- `User Data\Default\IndexedDB\chrome_doubao-chat_*`: chat metadata, no usage; `chrome_doubao-general-agent-cot_0`, `chrome_doubao-launcher_0` and `chrome_doubao-text-picker_0` keep `context_window_usage` copies in their LevelDB logs, auditable with `scripts/doubao-usage-audit.cjs`.
- `saman_shell_db_storage`, `saman_shell_persistent_storage_v1`: app config and
  caches, no usage.
- `trajectory.jsonl`: full conversation, no timestamps and no usage.

The live `context_window_usage` is readable from the renderer's memory and was
used for calibration, but it is not written to disk. A persistent reader still
has to estimate. Packet capture or patching the client remains out of scope.
