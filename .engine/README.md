# Collected wisdom engine

Maintain a source-attributed knowledge folder for each YouTube channel. New episodes update concepts, a cheatsheet, patterns, and a glossary. Dated reports explain what was added, refined, repeated, contradicted, or explicitly revised relative to the collected corpus.

The updater lives in `.engine/` inside the knowledge repository. Its content lives in the [parent directory](../index.md). Code and knowledge share one Git repository. Everything is Markdown and JSON. There is no database, embedding service, dashboard, or Node package dependency.

## Start here

```sh
node src/cli.mjs status
node src/cli.mjs search insulin resistance
node src/cli.mjs validate
```

Each source index links to its latest report and all previous reports. Each concept links to contributing episodes. Each claim links to a timestamp in its source video.

An agent can read `../index.md`, choose a source, follow its topic map, and cite the underlying episodes. No agent skill needs to be installed to query the folders.

## Updating

An update has two steps. Sync discovers new items and fetches their transcripts; it makes no model calls. Processing sends each queued item to the model and needs agreement first.

```sh
node src/cli.mjs sync                    # fetch new transcripts only
node src/cli.mjs update                  # sync, show the queue, ask before processing
node src/cli.mjs update --yes            # sync, then process without asking
node src/cli.mjs update my-source        # one source
node src/cli.mjs update --limit 10       # process at most ten queued items in total
node src/cli.mjs report                  # make a local report now; no model calls
node src/cli.mjs due                     # scheduled job: sync, process within the guards, reports
node src/cli.mjs retry my-source         # requeue failed or inaccessible selections
node src/cli.mjs retry my-source VIDEO_ID       # retry one selected item
```

`update` prints the number of items ready for processing for each source, with titles. In a terminal it asks `Process these N items now? [y/N]`. Without a terminal, for example when an agent runs it, it stops after the list; run it again with `--yes` after the user agrees.

Processing runs in batches of `batchSize` items. Each batch is extracted, synthesized, published, and committed before the next batch starts. There are no spending limits: the queue can be long, and a run continues until the queue is empty or the model becomes unavailable.

When the model cannot serve a request (a subscription usage limit, an outage, a CLI failure), the run stops with status `paused`. Finished batches stay published. Finished extractions from the interrupted batch stay cached. No item is marked as failed. The next `update` continues with the remaining items and repeats no finished work. `status` shows `readyForProcessing` and the last `warning` for each source. The updater never switches to another provider.

Extraction sends the model the source's existing topics so it can reuse them: each topic's title and the first 200 characters of its summary. When that catalog would push the prompt past `maxPromptChars` (keeping 25,000 characters free for a correction request), the updater trims it instead of deferring the video: first it keeps summaries only for the topics most relevant to the transcript, by word overlap, then titles only, then it drops the least relevant titles.

Concept synthesis must cite only claims in each concept's own evidence. When the model cites claims outside it, the updater asks for a correction twice; the second request names the out-of-scope claim IDs and the allowed IDs for each concept. If out-of-scope citations remain, the updater removes them, and removes any statement left without a citation, so nothing unsupported is published. Each removal is printed in the run output and recorded under `droppedCitations` in `.pipeline/last-run.json` (concept, claim IDs, removed statements, batch episodes) for review. The batch is rejected only when a concept still fails validation after that, for example when no cited overview remains.

`retry` only changes the queue. Run `update` afterwards. Normal transient failures and missing captions retry after 24 hours. Members-only videos remain marked unavailable until explicitly retried. The updater does not attempt to obtain restricted content. Transcripts come from manual English subtitles when a video has them, otherwise from the original-language automatic captions (`en-orig`). The updater never requests the plain `en` automatic track: YouTube serves it as a machine translation and rate-limits translated tracks with HTTP 429.

### YouTube rate limits

Sync is paced for an unattended scheduler:

- Every yt-dlp call uses `--sleep-requests` and `--sleep-subtitles`.
- The wait between two videos is `downloadDelaySeconds`, varied between 50% and 150% so requests do not arrive at a fixed rhythm.
- One run fetches at most `maxFetchesPerRun` transcripts for each source. The rest wait for the next run.
- A call that gets HTTP 429 is retried `rateLimitRetries` times. The waits are `rateLimitBackoffSeconds`, then double that, each varied by ±25%.

When the retries run out, or YouTube asks to "Sign in to confirm you're not a bot", sync stops for all sources with status `rate-limited`. This is a normal state, not a failure:

- The video stays `pending`. It is not marked failed and gets no 24-hour retry time.
- `.runtime/fetch-block.json` records the block and its end, `rateLimitCooldownHours` later. Until then, `sync` and `due` send no request to YouTube for any source. `status` prints the block on its first line.
- The source stays due, so the first scheduled run after the cooldown continues where the last one stopped. A clean sync removes the block file.
- `--force` ignores the cooldown for a manual run.

A sign-in check does not clear by waiting a few minutes, so it is not retried within the run. If sign-in checks continue after the cooldown, give yt-dlp the cookies of a browser that is signed in to YouTube. Cookies are off by default. Turn them on with one of:

- `"cookiesFromBrowser": "brave"` in `settings.json`, or the environment variable `CW_COOKIES_FROM_BROWSER=brave` for one run. The value is passed to `yt-dlp --cookies-from-browser`, so `chrome:Profile 1` also works.
- `"cookiesFile": "/path/cookies.txt"` in `settings.json`, or `CW_COOKIES_FILE`, for a Netscape cookies file (`yt-dlp --cookies`).

The environment variables override `settings.json`. Cookies tie requests to that YouTube account. Use an account you accept that risk for. On macOS, reading browser cookies can show a Keychain prompt, which an unattended LaunchAgent cannot answer. For the schedule, a cookies file is more reliable.

`--root PATH` selects another knowledge directory. `--no-commit` suppresses the automatic content commits. `--force` includes a disabled source in a manual run and ignores a YouTube cooldown. There is no automatic archive expansion: older uploads excluded during bootstrap remain excluded, and increasing `bootstrapItems` after initialization does not select them. Use `backfill` for that.

## Schedule

Each source's `source.json` declares `ingestEveryHours` and `reportEveryDays`. The defaults are a daily sync and reports every seven days. Reports accumulate changes since the preceding report. They are local files; no email or messaging service is involved.

One macOS LaunchAgent calls `due` hourly:

```sh
node src/cli.mjs schedule install
node src/cli.mjs schedule status
node src/cli.mjs schedule remove
```

The scheduled job syncs transcripts, then processes the items that are ready with the same pipeline as `update --yes`, then writes due reports. It needs no agreement. Four guards limit the model work. Set them in `settings.json` under `scheduledProcessing`:

| Setting | Default | Effect |
|---|---|---|
| `enabled` | `true` | Set to `false` to stop scheduled processing. The job then only syncs and writes reports, and items wait for a manual `update`. |
| `dailySpendCapUsd` | `10` | Dollars of model spend for each local calendar day. When the day's spend reaches the cap, the job makes no more model calls until the next day. |
| `maxItemsPerRun` | `10` | Items processed in one scheduled run, for all sources together. The next hourly run takes the rest. |

The fourth guard is the updater lock, `.collected-wisdom.lock` in the data root. Every command that writes takes it, so a scheduled run and a manual `update` never overlap. The second one stops with `Another updater is running (PID N)`.

Spend comes from the `total_cost_usd` figure that the Claude CLI returns for each call. `.runtime/spend.json` records it by day for all model calls, manual updates included, so a manual update also uses the day's budget. The cap is checked before each model call. A run that reaches the cap stops like a usage limit: finished batches stay published, finished extractions stay cached, and the next day continues. One call can take the spend a little over the cap. Processing costs about \$0.28 to \$0.46 for each item, so the defaults allow about 20 to 35 items a day.

Each scheduled run writes its result to `.runtime/scheduled-processing.json` and one summary line to `.runtime/scheduler.log`: the status (`ok`, `cap-reached`, `disabled`, `nothing-ready`, `paused`, or `partial`), the items processed, the spend of the run and of the day. `status` prints the day's spend and the last scheduled run on its first line.

The job runs while this macOS account is logged in. A sleeping or powered-off Mac cannot sync; the next invocation checks elapsed time. Logs are in `.runtime/scheduler.log` and `.runtime/scheduler.error.log`. To pause one source, set its `enabled` field to `false`. To pause all, remove the schedule. Knowledge is retained.

`settings.json` controls the knowledge path, models, batch size, input size, and YouTube pacing. Extraction and concept synthesis use Sonnet. Independent novelty comparison uses Opus with high reasoning effort, with topic names withheld from that comparison. The existing authenticated Claude CLI supplies model access. Defaults:

| Setting | Default |
|---|---:|
| `batchSize`: items per publish-and-commit batch | 5 |
| `maxPromptChars`: model input | 150,000 characters |
| `downloadDelaySeconds`: wait between two videos, ±50% | 5 |
| `maxFetchesPerRun`: transcripts fetched per source per run | 25 |
| `sleepRequestsSeconds`: yt-dlp `--sleep-requests` | 1 |
| `sleepSubtitlesSeconds`: yt-dlp `--sleep-subtitles` | 3 |
| `rateLimitRetries`: retries of a call that gets HTTP 429 | 2 |
| `rateLimitBackoffSeconds`: first retry wait, doubled each time | 60 |
| `rateLimitCooldownHours`: pause for all sources after a block | 6 |
| `cookiesFromBrowser` / `cookiesFile`: optional yt-dlp cookies | off |
| `bootstrapItems` (per source): initial scope | 5 newest long-form uploads |

## Folder layout

```text
collected-wisdom/
  AGENTS.md
  CLAUDE.md
  .engine/                    # updater, settings, tests, and local runtime
  index.md
  my-source/
    source.json
    index.md
    cheatsheet.md
    patterns.md
    glossary.md
    concepts/<stable-topic-id>.md
    episodes/<youtube-id>.md
    reports/<timestamp>.md
    raw/<youtube-id>.md
    .pipeline/
      state.json
      knowledge.json
      last-run.json
      transcripts/<youtube-id>.json
      extractions/<youtube-id>.json
```

`raw` and the structured transcripts retain source material. Extractions preserve quoted evidence, timestamps, speaker labels, claim kinds, and topic assignments. `knowledge.json` holds the published concept state, all processed episodes, and immutable report records. Human-readable files are generated from it. Edit channel configuration directly; do not hand-edit generated pages because the next publication regenerates them.

The cheatsheet keeps at most 12 reference items and links to all topics. Patterns include only methods supported by the sources. The glossary groups terms while preserving differences in source meanings. News summaries carry source dates. No procedure is invented merely to fill an empty patterns file.

## What counts as new

Every incoming claim is compared with earlier published evidence for its topic and related topics. Small corpora of at most 50 historical claims are compared in full. Larger corpora include the topic's complete evidence plus up to 20 related historical claims retrieved by text overlap. The comparison IDs are retained in each update record. New means no equivalent was found in that comparison, not proof of novelty across every uncollected or unretrieved source. A claim can be new, a refinement, repeated material, a contradiction, or an explicit revision. Initial samples are labeled baselines.

Contradictions preserve both sides. A later upload does not automatically supersede an earlier one. Revision requires an explicit change by the same speaker. A quotation is checked against the transcript; timestamps are corrected only when the exact passage has a unique location. Quoted passages may span an artificial paragraph boundary. Synthesized blocks must reference known claims within their topic. Each new claim receives exactly one change classification.

These checks establish source locations and structural consistency. They do not independently fact-check the speaker or prove that every synthesis is semantically correct. Health claims remain the speaker's attributed teaching, not independently verified medical guidance. Auto-captions can mishear names and technical terms. Review important claims in the linked video.

## Failure recovery

The knowledge root has a single-writer lock shared by update, status, validation, and search. A live process blocks overlapping commands. A dead process's lock is reclaimed at the next invocation.

Publications are generated and link-validated in staging. A recovery journal and backups protect the previous publication during file promotion. A caught failure restores old files immediately; an interrupted process is recovered before the next command. Videos become processed only when their knowledge is published. CLI readers use the same lock. Direct filesystem readers should avoid the short promotion window.

The updater retains raw transcripts and successful extractions across failures. Model result diagnostics live in the updater's ignored `.runtime/model-results/`. Usage-limit notices, invalid JSON, fabricated quotations, and unknown citations do not become knowledge. One bounded model correction is attempted for invalid extraction or synthesis output.

A discovery window with no overlap flags a persistent coverage gap. The default window is 30 uploads. If the updater has been offline long enough to miss more than that, investigate and recover the omitted IDs before clearing `.pipeline/state.json`'s `discoveryGap`. The flag never clears merely because a later run overlaps with the newly seen videos.

## Verify quotations

`quotes [file]` reads a draft answer from a file or stdin, pairs its quotation marks, and searches every `raw/` transcript for each quotation. Matching ignores case, punctuation, and spacing, because captions split words unpredictably. Fragments separated by an ellipsis must all occur in one transcript and in order. Quotations under four words are skipped. The command exits with status 1 when a quotation is not found, which catches paraphrases in quotation marks, invented connecting words, and reordered fragments.

## Backfill older uploads

`backfill <source> --limit N` discovers the source catalog beyond the current window and queues the next N unprocessed uploads, newest first: any `outside-bootstrap` videos are promoted before older uploads are added. It makes no model calls. Run `update <source>` afterwards to fetch and process the queue. Videos queued this way carry `backfilledAt` in `state.json`. Repeat the command to reach further back.

## Source adapters

Everything specific to where content comes from lives in one adapter under `src/sources/`. An adapter supplies `discover`, `fetchItem`, `validateConfig`, `classifyFailure`, and the citation helpers `locatorLabel`, `citeUrl`, `itemUrl`, `linkLabel`, and `externalLink`; register it in `src/sources/index.mjs`. `fetchItem` returns `{ id, title, published, url, channelId, paragraphs: [{ start, text }] }`, where `start` is the locator a citation points to: seconds for video, and a page or section number for documents. Queueing, extraction, synthesis, reports, and rendering are shared.

## Add a source

Create a folder under the knowledge root and a `source.json` file. Copy only the configuration structure from an existing source, then set `slug`, `type`, `name`, `url`, `focus`, and `scopeNote`. `type` selects the adapter; `youtube` is the only one so far. The slug must match the folder name. Choose `teaching`, `news`, or `mixed`; this sets context, while individual claims receive their own classification. Set `bootstrapItems` before the first update and keep it within `discoveryWindow`.

Run a small manual update and inspect its report before leaving it enabled for scheduled processing. The shared scheduler discovers configured folders automatically. No per-channel job or copied updater code is needed.

## Development

Requires Node 24+, Git, yt-dlp, and an authenticated Claude CLI. Paths can be overridden with `YTDLP_BIN` and `CLAUDE_BIN`. The scheduler records the current Node executable's absolute path and supplies a PATH containing Homebrew and `~/.local/bin`. Reinstall the job after cloning or moving the project, or replacing that Node installation. Scheduler registration and Claude authentication are local to each machine. The ignored `.runtime/` folder holds logs and diagnostics; these are retained on this machine but are not synced through Git. Run scheduled ingestion on one machine to avoid concurrent Git updates.

```sh
npm test
npm run check
```

Tests use local fixtures and make no model or YouTube requests. They cover scope stability, retries, discovery gaps, rolling captions, source validation, zero-model sync, pause and resume, incremental synthesis, report cadence, idempotency, publication recovery, and locks. Work on main; do not create worktrees.
