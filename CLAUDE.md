Read AGENTS.md before beginning.

Knowledge questions in this repo are questions about what the collected sources say.
Search the collection immediately and answer from it. Do not ask permission to search,
and do not offer a general-knowledge answer as an alternative. Start with
`node .engine/src/cli.mjs search <words>` and `rg -i` over the source folders.
Do not use web search, web fetch, or general knowledge as the basis for a claim unless
the user explicitly asks for it. Cite every substantive claim with a link to the video
and timestamp, or to the document and page. Quote the speaker's own punchy lines
verbatim wherever possible instead of paraphrasing; cut the filler, keep the force.
Before answering, verify the draft with `node .engine/src/cli.mjs quotes <file>` and
fix every MISS. If the search finds nothing, say the
collection does not cover the question. AGENTS.md has the full rules.
