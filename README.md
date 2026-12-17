# Collected wisdom

Turn the YouTube channels you trust into a searchable, cited knowledge base, then ask an
AI agent questions that it answers in the experts' own words, with a timestamp link for
every claim.

```text
YouTube channel ──sync──▶ transcripts ──process (Claude)──▶ concepts, episodes, reports
                                                                    │
                     you ask a question in Claude Code ◀────────────┘
                     answer = verbatim quotes + timestamp links
```

- **Sync** downloads new transcripts with `yt-dlp`. It makes no model calls.
- **Process** sends each transcript to Claude through your local Claude CLI. It extracts
  claims with quoted evidence, merges them into topic pages, and writes dated reports of
  what is new, repeated, or contradicted. Processing always waits for your approval.
- **Ask** questions in Claude Code (or another agent) from the repo root. `CLAUDE.md` and
  `AGENTS.md` tell the agent to answer only from the collection, quote the speaker, cite
  every claim, and verify each quotation against the transcripts.

Everything is Markdown and JSON in one Git repository. There is no database, no server,
and no npm dependency.

## Requirements

- Node.js 24 or later
- Git
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (`brew install yt-dlp` or `pipx install yt-dlp`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code), installed and signed in.
  Processing uses the `claude` CLI and your Claude subscription or API account.
- macOS for the built-in hourly scheduler (optional). On other systems, use cron.

## Set up

```sh
git clone https://github.com/timothyjoh/collected-wisdom.git
cd collected-wisdom
node --version
yt-dlp --version
claude --version
npm --prefix .engine test
```

The tests use local fixtures and make no network or model calls. If `yt-dlp` or `claude` is
not on your `PATH`, set `YTDLP_BIN` or `CLAUDE_BIN` to its full path.

## Add your first source

Each source is a folder in the repository root with a `source.json` file. The folder name
must match the `slug`.

```sh
mkdir huberman-lab
```

Create `huberman-lab/source.json`:

```json
{
  "slug": "huberman-lab",
  "type": "youtube",
  "name": "Huberman Lab",
  "url": "https://www.youtube.com/@hubermanlab",
  "focus": "teaching",
  "enabled": true,
  "ingestEveryHours": 24,
  "reportEveryDays": 7,
  "bootstrapItems": 5,
  "discoveryWindow": 30,
  "scopeNote": "Preserve health claims as the speaker's teaching, including uncertainty and study limitations. Distinguish the host from guests."
}
```

| Field | Meaning |
|---|---|
| `slug` | Lowercase words joined by hyphens. Same as the folder name. |
| `type` | `youtube` is the only adapter so far. |
| `url` | The channel handle URL, in the form `https://www.youtube.com/@handle`. |
| `focus` | `teaching`, `news`, or `mixed`. Gives the model context for extraction. |
| `enabled` | `false` pauses the source and keeps its knowledge. |
| `ingestEveryHours` | How often the scheduler syncs this source. |
| `reportEveryDays` | How often the scheduler writes a report. |
| `bootstrapItems` | How many of the newest long-form videos the first sync takes. Set it before the first sync. |
| `discoveryWindow` | How many recent uploads each sync checks. Must be at least `bootstrapItems`. |
| `scopeNote` | Instructions to the model for this source. |

## Collect and process

```sh
node .engine/src/cli.mjs update huberman-lab
```

This syncs the newest videos, lists the items ready for processing, and asks
`Process these N items now? [y/N]`. Answer `y` to start. Each item takes one extraction call;
each batch of 5 items adds synthesis and comparison calls. Start small and read the first
report in `huberman-lab/reports/` before you add more.

After processing, the source folder contains:

```text
huberman-lab/
  index.md          topic map and episode list
  cheatsheet.md     quick reference
  patterns.md       recurring methods the speaker teaches
  glossary.md       terms
  concepts/         one page per topic, with cited evidence
  episodes/         one page per video, with verified quotations
  reports/          dated reports: new, refined, repeated, contradicted
  raw/              timestamped transcripts
```

The root `index.md` lists every source and its topics. The updater commits each finished
batch to your local Git repository.

Useful commands:

```sh
node .engine/src/cli.mjs status                        # queue and last run for each source
node .engine/src/cli.mjs update --yes                  # all sources, no prompt
node .engine/src/cli.mjs update --limit 10             # at most 10 items
node .engine/src/cli.mjs backfill huberman-lab --limit 10   # queue 10 older videos
node .engine/src/cli.mjs search sleep caffeine         # find pages that contain all the words
node .engine/src/cli.mjs validate                      # check links and citations
node .engine/src/cli.mjs help
```

If the run stops because the model is not available (for example, you reached a usage
limit), the status is `paused`. Run `update` again later. It continues from where it
stopped and does not repeat finished work.

## Ask questions

Open Claude Code in the repository root and ask, for example:

> What do the sources say about caffeine timing and sleep?

The agent reads `CLAUDE.md` and `AGENTS.md`, searches the collection, and answers with
verbatim quotations and timestamp links. Before it answers, it runs
`node .engine/src/cli.mjs quotes <draft>` to confirm that each quotation is in a transcript.
If the collection does not cover the question, it says so.

Other agents can use the same rules: point them at `AGENTS.md`.

## Keep it current

On macOS, install an hourly job that syncs transcripts and writes reports:

```sh
node .engine/src/cli.mjs schedule install
node .engine/src/cli.mjs schedule status
node .engine/src/cli.mjs schedule remove
```

The scheduled job syncs new transcripts and processes them with the model, at most 10 items
a run and \$10 of model spend a day, and never overlaps a manual `update`. Set these guards,
or turn scheduled processing off, in `.engine/settings.json` under `scheduledProcessing`;
`.engine/README.md` explains them. On Linux, add a cron entry that runs
`node /path/to/collected-wisdom/.engine/src/cli.mjs due` every hour. Run the schedule on one
machine only.

## Plan more sources with experts.json

`experts.json` is a list of channels you want to collect later. The updater does not read
it. The agent reads it when the collection cannot answer a question and suggests a listed
source that could. Set `selection_status` to `selected` or `candidate`, and change
`scrape_status` when you add the source folder. Replace the examples with your own channels.

## Notes

- **Your data stays local.** Transcripts and knowledge are committed to your clone. If you
  push your clone, use a private repository unless you want to publish that content.
- **YouTube rate limits.** If sync reports `HTTP Error 429: Too Many Requests`, wait and run
  it again, or increase `downloadDelaySeconds` in `.engine/settings.json`.
- **Models.** `.engine/settings.json` sets the extraction model (`sonnet`), the comparison
  model (`opus`), and the batch size.
- **Source claims.** Answers report what the speakers say. They are not fact-checked.

For the engine design, recovery behavior, and how to add a new source type, read
[.engine/README.md](.engine/README.md).

## License

[MIT](LICENSE)
