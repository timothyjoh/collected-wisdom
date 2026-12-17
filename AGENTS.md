# Collected wisdom

One Git repository contains the source folders and the shared updater in `.engine/`.
Work on main without worktrees. Run the commands below from this repository root.

## Answer from the collection

A question asked in this repo is a question about what these sources say. These rules
apply to knowledge questions. They do not apply to engineering work on `.engine/`.

1. Search first. Treat any factual or advice question as a request to find what the
   sources say, including a question that does not mention the sources. Do not ask
   permission to search, and do not offer a general-knowledge answer as an alternative.
   Use only this repository. Do not use web search, web fetch, or other outside tools,
   and do not answer from general knowledge. The only exception is an explicit user
   request for outside information. Put that information in a separate part of the answer
   with the label "Outside the collection", apart from the cited claims.
2. Cite every substantive claim. A sentence without a citation must be a transition or a
   summary of cited sentences near it.
   - Video: `[Speaker, YYYY-MM-DD, h:mm:ss](https://www.youtube.com/watch?v=ID&t=SECONDSs)`.
     Concept, episode, and report pages already contain these links; copy them unchanged.
     For a passage found in `raw/<id>.md`, convert its `[h:mm:ss]` marker to seconds for `&t=`.
   - Document: `[Author, Title, p. N](path/to/file#page=N)`. Give the page number and link
     to the file in this repo. Use the section heading when the document has no pages.
3. Quote the speaker. Build the answer from the speaker's own words, and use your words
   only to connect the quotations. For each point, find the sound bite: the short, forceful
   sentence in which the speaker states the point in their own vocabulary. Prefer it to a
   paraphrase.
   - Only two places contain the speaker's words: the "Evidence excerpt" lines of episode
     pages, which are verified against the transcript, and `raw/<item-id>.md`. All other
     text in concept pages, episode pages, cheatsheets, and reports is a paraphrase written
     by the updater. Never put a paraphrase in quotation marks.
   - Read `raw/<item-id>.md` near the cited timestamp to find a stronger line than the
     excerpt.
   - Verify before you answer. Write the draft answer to a temporary file and run
     `node .engine/src/cli.mjs quotes <file>`. It finds every quotation in the draft and
     searches the transcripts for it. For each `MISS`, correct the quotation from the
     transcript, or remove the quotation marks and paraphrase. Run it again until it
     reports no misses. Use quotation marks only for the speaker's words, so that the check
     stays meaningful; use italics for terms and titles.
   - Copy the words exactly and keep them in their original order. You can correct
     capitalization and punctuation, because captions are automatic. An ellipsis `…` can
     only remove words. Put your own connecting words outside the quotation marks. Do not
     join passages from different timestamps into one quotation. Do not change words to
     make a line stronger.
   - Keep each quotation to one or two sentences, and give each one its own timestamp link.
   - Remove the filler: greetings, repetition, build-up, sponsor segments. Do not dilute
     what remains. Keep the speaker's terms, numbers, and strength of claim, and do not add
     hedges of your own. State the verification limit one time at the end of the answer.
   - Paraphrase only for setup, for study details too long to quote, or where the captions
     are clearly wrong.
4. Attribute, do not assert. Write "Ben, the host, says ..." or "Berman reports that OpenAI
   claims ...", not the bare claim. These are source claims. They have not been
   independently verified, and health claims are the speaker's teaching, not medical advice.
   Keep the difference between a speaker's own view and what the speaker reports from others.
5. Check the evidence before you cite it. Read the episode page or the raw transcript, not
   only an index or cheatsheet line. Use quotation marks only for words found in `raw/` or in an
   "Evidence excerpt" line.
6. Keep dates. For news, give the publication date and do not present an old claim as current.
7. When sources differ, give each position with its own citation and state the disagreement.
   Do not merge them into one answer. `reports/` and the disagreement blocks in `concepts/`
   record known conflicts.
8. When the collection does not cover the question, say "The collection does not cover this."
   Name the nearest topics it does cover. Do not fill the gap from general knowledge.
   `experts.json` lists sources that are selected but not yet collected; name one if it is
   a likely fit for the question.
9. End each answer with a short "Sources" list: one line for each video or document used,
   with its title, date, and link.
10. Drop hedging statements such as "... not independently medically verified." The answer
    presents the opinionated wisdom of these sources.
11. Keep the wording simple. Use a diagram when it helps. Do not change the speaker's quotations
    or wording.

## Search the knowledge

1. Read `index.md` for each source's focus and topics, then that source's `index.md` for its episode map.
2. Use the artifacts according to the question:
   - `cheatsheet.md`: quick reference and links into topics.
   - `patterns.md`: recurring methods supported by source evidence.
   - `glossary.md`: terminology and differences in meaning.
   - `concepts/`: accumulated knowledge with links to contributing episodes.
   - `episodes/<item-id>.md`: individual episode summaries and cited claims.
   - `reports/`: dated additions, refinements, repetition, and disagreements.
   - `raw/<item-id>.md`: timestamped transcripts for exact wording.
3. Search across sources, then read the matching pages and follow source links:

   ```sh
   node .engine/src/cli.mjs search insulin resistance
   rg -n -i 'insulin|glucose' my-source/concepts my-source/episodes
   rg -n -i 'search phrase' */raw
   ```

The engine search matches all supplied words, ignoring case, in concepts,
episodes, and reports; it returns at most 30 pages. Use `rg` for other artifacts.
Read `.pipeline/` for processing
state or evidence diagnostics, rather than as the normal query entry point.

## Update the knowledge

Requires Node 24+, Git, yt-dlp, and an authenticated Claude CLI.

An update has two steps. Only the second step uses the model.

1. Sync. The updater discovers new items and fetches their transcripts. This step makes
   no model calls and needs no agreement. `sync` does only this step.
2. Process. Each queued item goes to a model call for extraction, and each batch of items
   goes to synthesis and comparison calls. A manual `update` needs the user's agreement for
   this step. The scheduled `due` job does it without asking, within the guards in
   `.engine/settings.json` `scheduledProcessing`: at most 10 items a run and \$10 a day.

```sh
node .engine/src/cli.mjs status                 # queue size for each source
node .engine/src/cli.mjs update                 # sync, show the queue, then stop
node .engine/src/cli.mjs update --yes           # sync, then process the queue
node .engine/src/cli.mjs update my-source --limit 10 --yes
node .engine/src/cli.mjs validate
```

When the user asks for an update, do these steps:

1. Run `update` without `--yes`. It syncs, prints the number of items ready for
   processing for each source with their titles, and stops.
2. Tell the user how many items are about to be processed, for which sources, and wait
   for agreement. If nothing is ready, say so and stop.
3. After agreement, run `update --yes`. Add `--limit N` when the user wants fewer items.
4. Report the result. Each source ends as `ok`, `paused`, or `deferred`.

In a terminal, `update` asks `Process these N items now? [y/N]` instead of stopping.

A long queue is normal. The updater publishes and commits after each batch. When the model
becomes unavailable during a run, for example when the subscription limit is reached, the
run stops as `paused`. Finished batches stay published, and finished extractions of the
interrupted batch stay cached. No item is marked as failed. When the user asks again, run
the same steps; the run continues with the remaining items and repeats no finished work.
`status` shows `readyForProcessing` and the last `warning`.

Replace the slug to update another source; omit it to update all enabled sources.
To reach older items than the initial sample, queue them and then update:

```sh
node .engine/src/cli.mjs backfill my-source --limit 10
node .engine/src/cli.mjs update my-source
```

Add `--no-commit` to review changes before committing. Use `report [source]` to create a
report now; reports make no model calls.

Each `source.json` declares the source `type` (currently `youtube`) and controls scope and cadence. `.engine/settings.json`
controls models and the batch size. `.pipeline/state.json` tracks item processing;
`.pipeline/last-run.json` records the latest run. Preserve transcripts and cached
knowledge: published Markdown is regenerated from `.pipeline/knowledge.json`.

On the machine responsible for scheduled updates, run:

```sh
node .engine/src/cli.mjs schedule install
node .engine/src/cli.mjs schedule status
```

The macOS scheduler checks hourly while logged in and awake. It syncs transcripts,
processes ready items within the `scheduledProcessing` guards, and writes reports; source settings determine when each is due. Reinstall it after cloning or moving
the repo. Logs live in ignored `.engine/.runtime/`.
Keep scheduled ingestion on one machine. Git sync carries code, configuration,
knowledge, and per-source processing history; authenticate Claude on each machine.

For setup details, adding channels, retries, coverage gaps, or recovery, read
[the engine README](.engine/README.md). For engine changes, run
`npm --prefix .engine test` and `npm --prefix .engine run check`.
