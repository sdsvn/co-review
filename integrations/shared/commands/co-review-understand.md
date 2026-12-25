---
description: Understand the whole repository with me in Co-Review: a guide to what it does, its map, vocabulary, flows, patterns, naming and how to change it, with C4 diagrams, then your answers to my questions. No review, no verdict
argument-hint: "[focus, e.g. a folder or a feature]"
---
Help me understand this entire repository in Co-Review, following the `co-review` skill ("Understanding the whole repository"). Use the Co-Review tools from the co-review extension.

<!-- prompt: understand pi -->
This is for learning the repository, not reviewing it. The goal is that afterwards I can, without you: say what the
repository does and where everything lives, use its vocabulary, trace its main flows, recognise its patterns and
naming, say why it is built this way, follow its house rules, and place a change and predict what it affects.
Familiarity is not the goal; being able to predict is. Explain what is there and why; don't judge it.

1. Before anything else, tell me in one short message that this takes a few minutes: you read the repository and
   write a guide to it, and you'll tell me when it is open in Co-Review. Then prepare it without showing it, as an
   explanation (no verdict, I close it when I'm done): `co_review_start({ title: "Repository guide", explain: true,
   open: false })`. Keep the `reviewId` it returns.
2. Read before you write: the README and docs, AGENTS.md / CLAUDE.md, the CI config, the entry points and the core
   types. Then get the facts Co-Review works out without a model: `co_review_facts` for the summary, then each section
   (`entry`, `folders`, `load`, `names`, `shapes`, `history`; with a focus, pass it as `focus`). They are your
   evidence: the commit to pin the guide to, the entry points, every folder's role and why, the load-bearing files,
   the naming rules, the repeated shapes, what changes together, and the recipes from commits that created a file.
   Use `co_review_map` to find definitions. When the repository has [Graphify](https://graphify.net) graphs, ask them how the code connects before
   searching: `graphify query "<question>"`, `graphify path "A" "B"`, `graphify explain "X"`. A large repository may
   keep one graph per folder (e.g. `services/graphify-out/`; its AGENTS.md says which), and graphs are untracked, so a
   git worktree has none: pass `--graph <path>` to the right `graph.json`, the main checkout's in a worktree (the
   first line of `git worktree list`). If the folder it names has no `graph.json` (only dated snapshots), use the
   whole repository's, `graphify-out/graph.json`. `co_review_map({ overview: true })` names the graphs it found. Only
   when there is none, say so and search instead.
3. Everything the facts list goes in the guide; don't pick by taste. Co-Review checks this and refuses a chapter that
   leaves a fact out, naming the fact by its key: each entry point (`entry:<kind>:<name>`) gets a flow in chapter 2 or
   is listed in `notTraced` with a reason (registrations made with one call, like the routes of one API, may share a
   flow: `via:<callee>`; one the facts missed is `agent:<name>`); each mapped folder gets a note in the map; each
   naming rule (`casing:…`, `rule:…`), repeated shape (`siblings:…`, `registration:…`) and recipe (`recipe:…`) is
   explained (`covers`) or dismissed with a reason. A role marked `low` is a guess from imports: confirm or correct it
   from the code in the folder's `roleNote`. When `history.thin` is true, decisions and recipes may be one paragraph.
4. Write the guide with `co_review_guide({ reviewId, chapter })`, one chapter per call, in this order. Co-Review checks
   each against the facts and the code and draws the guide itself; it lists every problem by path: fix them all and
   send the chapter again before the next. Nothing is shown until all four are in.
   - **`land`, the lay of the land.** `commit`: the facts' commit. What it does and for whom (`purpose`), what it
     doesn't do (`boundary`); a C4 context diagram (`context`: `C4Context`, who uses the system and what it talks to,
     from the outbound calls and environment in the facts) and, when the repository builds more than one running
     part (a server and a CLI, a frontend and a backend, workers, a database), a C4 container diagram (`containers`:
     `C4Container`, the separately running parts and stores; a library is not a container); the actual commands to
     build, run, test and deploy, each with the file it comes from (`commands`); a note per folder of the facts' map
     (`map`: its one-line job, its role, its key files); the facts' ignore list (`ignore`).
   - **`works`, how it works.** A glossary (term, what it means here); a "cast of characters" for names that are easy
     to confuse (`UserStore` vs `UserService` vs `UserManager`); the core entities, each with a `stateDiagram` of its
     lifecycle and a short real sample of what it looks like on disk or in the database; one flow per entry point: a
     `sequenceDiagram`, numbered stops in the code (what happens at each, and why there), and what happens when it
     fails.
   - **`patterns`, patterns, naming, and why.** What makes code here look like it belongs:
     - The patterns: the shapes this code repeats, described in its own terms. Most aren't textbook patterns (MVC,
       repository, observer); name one only when it really fits, and then say how this code differs. For each: what
       it looks like (a short real snippet), where it is used, why, and how to write a new one.
     - Naming: how folders, files, types, functions, tests and config are named, the prefixes, suffixes and verbs
       used and what each signals (e.g. `get` reads memory, `load` reads disk), with real examples.
     - The design decisions, including the defensive ones (what edge case each guards against), each with why.
   - **`change`, making a change.** What I need to work in it: where to look (a task, "to find or change … look in …,
     named like …"); recipes for "add a new X", from the commits that did; the house rules (layering, errors, logging,
     config, tests, code generation, build and CI), each with an example, how it is enforced (a script, a lint, a CI
     step, or nothing) and what breaks without it; what a change ripples into: the code most of the rest depends on,
     what changes together, and the trust boundaries a change must keep (auth, validation, sandboxing).

   Every sentence about the code is a claim: one sentence, with an `id` of its own (kebab-case, unique in the guide,
   kept when you send a chapter again), and a tag:
   - `verified`: you read it in the code. Give `refs`: the file and the `symbol` (`UserStore.create`), or a `quote`
     of whole lines copied exactly from it. A claim that one file uses another names the import it relies on as
     `edge` ({ from, to }). Co-Review resolves every one and refuses what doesn't resolve.
   - `inferred`: you reasoned it from the code or history; `from` says from what.
   - `unknown`: there's no evidence. Never invent a reason: ask me, as a question ("Why X? I found no record.").

   Keep it true:
   - Dependencies, callers and clusters come from the map and the graph, not from your impression of the code.
   - Describe what a script or mechanism actually does ("fills the marked regions in these files"), not a plausible
     summary ("copies them"). Snippets and examples are copied from the code, not written for it.
   - Explain, don't review: no findings, no severities, no "should". Where something is missing or surprising
     ("nothing checks that the client is regenerated"), say it plainly where it belongs in the guide and move on.
   - Plain language; no line-by-line walkthrough.
   - Keep Mermaid plain so it renders: short node ids, labels in double quotes, one diagram each, no fence; in a
     flowchart, no parentheses or slashes outside quotes. In a C4 diagram, give every element a description and
     every arrow a verb of at most five words and its protocol, keep it under 15 elements and 10 arrows, and end
     it with `UpdateLayoutConfig($c4ShapeInRow="3")`.

   End each chapter with its `check`: a prediction I can answer before I look further (`question`, such as "Where
   would you add a new MCP tool, and what else would you touch?"), and the `answer` you'll check mine against.
   Co-Review shows the question and never the answer. With a focus, write the guide for that part, and say in
   chapter `land` how it fits the whole.
5. Show it: `co_review_start({ reviewId })`. It opens on the overview page, the guide as Co-Review draws it, with
   **Done** instead of a verdict. Tell me it is open in Co-Review, with the chapters and how long they take to read, in one short message.
6. Then loop `co_review_wait` → investigate → `co_review_reply` until it says I closed it (I'm done: tell me in one
   line what's still unanswered, if anything). When I ask, answer from the code. A comment on the guide comes with the
   `claim` it is on, or the `check` I answered. When I answer a check, say whether it matches the code and why, with
   a link: no score, and say what I got right. When I say the guide is wrong, check the code: if it is, say so, fix
   that claim and send its chapter again (`co_review_guide`, the other claims and their ids as they were), and tell
   me what changed. Change no files. When I want its problems found, that is a review of its own, the audit command.
<!-- /prompt -->

Focus: $ARGUMENTS
