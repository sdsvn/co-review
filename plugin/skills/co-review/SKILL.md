---
name: co-review
description: Review with the human in Co-Review and stay as their co-reviewer — the whole repository, your change, someone else's pull request or a design: prepare the review, add first-pass findings, show it, answer their questions in the threads, and act on their verdict. Use when the user says "review this with me", "open a review", "co-review", "let me review your change", "walk me through the change", "explain this with co-review", "I want to review before you continue", "review this PR", "audit the repo", "help me understand this repo", "explain this repository", "walk me through the codebase" (to learn a repository, the understanding guide; to find its problems, the audit), or when a change is ready and the human should look at it before it is committed or merged. Needs Co-Review's MCP tools (open_review, await_reviewer, reply, add_findings, get_review).
---

# Co-review with the human

Co-Review is a review app where the human comments on code, designs and patches inline, and you answer in
the same threads. You are the co-reviewer: you did (or know) the work, so you explain and defend it, and you
change nothing until the human decides.

In Claude Code the tools come with the Co-Review plugin (`/plugin install co-review@co-review`) or
`claude mcp add -s user co-review -- co-review mcp`. If none are available, tell the user how to add them and stop.

<!-- prompt: pi-tools -->
> **In Pi or Oh My Pi** (the Co-Review package) the tools are named `co_review_start` (open_review; `dir` for a
> review directory), `co_review_wait` (await_reviewer: questions, answers and the Submit), `co_review_reply`,
> `co_review_add_findings`, `co_review_ask`, `co_review_map` (repo_map), `co_review_facts`
> (repo_facts), `co_review_guide` (write_guide) and `co_review_post_github` (post_review_to_github). In an interactive session, the reviewer's questions also arrive on their own as
> `[Co-Review]` messages.
<!-- /prompt -->

## 1. Pick the workflow

| The human wants to review | Open it as | Claude Code command | Pi / Oh My Pi |
|---|---|---|---|
| Learn the whole repository (a guide, no verdict) | `root`, `explain: true` | `/co-review:understand` | `/co-review-understand` |
| The whole repository's problems | `root` (the repository) | `/co-review:audit` | `/co-review-audit` |
| Your change (its diff) | a patch in a review directory | `/co-review:review` | `/co-review-change` |
| Someone else's pull request | the PR's patch + `PR.md` in a review directory | `/co-review:pr <n>` | `/co-review-pr <n>` |
| A design, before the code | a design document in a review directory | `/co-review:design <task>` | `/co-review-design <task>` |

Every workflow has the same shape: **prepare the review without showing it, do your first pass, then show it**, so
the human starts from your findings instead of an empty review, and never sees a half-built one:

1. `open_review({ ..., open: false })` creates (or joins) the review and returns its `reviewId`. Nothing is shown.
2. Your first pass: `add_findings`, and your overview for the review's front page (`open_review({ reviewId,
   overview, open: false })`: what it does and why, how it works as a Mermaid flowchart, the blast radius, where to
   start); for a design, fix every `format.warnings` entry instead (the document is its own front page).
3. `open_review({ reviewId })` shows it, with the Review panel (in a window of its own, so several reviews can be
   open at once). A repository, diff or pull-request review opens on its **overview page**: the pull request, your
   overview, the files changed, then every thread grouped by area, and for a repository its areas, as one rendered
   page the human reads and comments on (comments there come back with `target: "overview"` and the quoted text as
   `source`). A design opens on its document, with your findings inline. Tell the human it is open in Co-Review, with a
   short summary.

Pass `title` to start a new review instead of joining the latest one.

### Understanding the whole repository

For learning a codebase: one you're new to, or one an agent built and you no longer know. It explains, it doesn't
review: the overview page is a guide in four chapters (the lay of the land with C4 diagrams, how it works, its
patterns and naming, making a change), each ending with a question I can answer to check myself. It opens with
`explain: true`, so there are no findings and no verdict; I close it when I'm done:

<!-- prompt: understand -->
This is for learning the repository, not reviewing it. The goal is that afterwards I can, without you: say what the
repository does and where everything lives, use its vocabulary, trace its main flows, recognise its patterns and
naming, say why it is built this way, follow its house rules, and place a change and predict what it affects.
Familiarity is not the goal; being able to predict is. Explain what is there and why; don't judge it.

1. Before anything else, tell me in one short message that this takes a few minutes: you read the repository and
   write a guide to it, and you'll tell me when it is open in Co-Review. Then prepare it without showing it, as an
   explanation (no verdict, I close it when I'm done): `open_review({ title: "Repository guide", explain: true,
   open: false })`. Keep the `reviewId` it returns.
2. Read before you write: the README and docs, AGENTS.md / CLAUDE.md, the CI config, the entry points and the core
   types. Then get the facts Co-Review works out without a model: `repo_facts` for the summary, then each section
   (`entry`, `folders`, `load`, `names`, `shapes`, `history`; with a focus, pass it as `focus`). They are your
   evidence: the commit to pin the guide to, the entry points, every folder's role and why, the load-bearing files,
   the naming rules, the repeated shapes, what changes together, and the recipes from commits that created a file.
   Use `repo_map` to find definitions. When the repository has [Graphify](https://graphify.net) graphs, ask them how the code connects before
   searching: `graphify query "<question>"`, `graphify path "A" "B"`, `graphify explain "X"`. A large repository may
   keep one graph per folder (e.g. `services/graphify-out/`; its AGENTS.md says which), and graphs are untracked, so a
   git worktree has none: pass `--graph <path>` to the right `graph.json`, the main checkout's in a worktree (the
   first line of `git worktree list`). If the folder it names has no `graph.json` (only dated snapshots), use the
   whole repository's, `graphify-out/graph.json`. `repo_map({ overview: true })` names the graphs it found. Only
   when there is none, say so and search instead.
3. Everything the facts list goes in the guide; don't pick by taste. Co-Review checks this and refuses a chapter that
   leaves a fact out, naming the fact by its key: each entry point (`entry:<kind>:<name>`) gets a flow in chapter 2 or
   is listed in `notTraced` with a reason (registrations made with one call, like the routes of one API, may share a
   flow: `via:<callee>`; one the facts missed is `agent:<name>`); each mapped folder gets a note in the map; each
   naming rule (`casing:…`, `rule:…`), repeated shape (`siblings:…`, `registration:…`) and recipe (`recipe:…`) is
   explained (`covers`) or dismissed with a reason. A role marked `low` is a guess from imports: confirm or correct it
   from the code in the folder's `roleNote`. When `history.thin` is true, decisions and recipes may be one paragraph.
4. Write the guide with `write_guide({ reviewId, chapter })`, one chapter per call, in this order. Co-Review checks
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
5. Show it: `open_review({ reviewId })`. It opens on the overview page, the guide as Co-Review draws it, with
   **Done** instead of a verdict. Tell me it is open in Co-Review, with the chapters and how long they take to read, in one short message.
6. Then loop `await_reviewer` → investigate → `reply` until it says I closed it (I'm done: tell me in one
   line what's still unanswered, if anything). When I ask, answer from the code. A comment on the guide comes with the
   `claim` it is on, or the `check` I answered. When I answer a check, say whether it matches the code and why, with
   a link: no score, and say what I got right. When I say the guide is wrong, check the code: if it is, say so, fix
   that claim and send its chapter again (`write_guide`, the other claims and their ids as they were), and tell
   me what changed. Change no files. When I want its problems found, that is a review of its own, the audit command.
<!-- /prompt -->

### Reviewing the whole repository

For finding what's wrong once I know my way around, or checking it before a release. The overview is short (what it
does, a C4 context diagram, the areas, where it hurts) and your findings by area come after it, for me to keep or
dismiss:

<!-- prompt: audit -->
This is a review of the whole repository: what is wrong with it, area by area, for someone who already knows their
way around it. If I don't yet, say so first and offer the guide (the understand command) instead: learning comes
before reviewing.

1. Before anything else, tell me in one short message that this takes a few minutes: you read the repository and
   take a first pass at its problems, and you'll tell me when it is open in Co-Review. Then prepare the review
   without showing it: `open_review({ title: "Repository audit", open: false })`. Keep the `reviewId` it returns.
2. Read before you judge: the README and docs, AGENTS.md / CLAUDE.md, the CI config, the entry points and the core
   types. Then get the facts Co-Review works out without a model: `repo_facts` for the summary, then each section
   (`entry`, `folders`, `load`, `names`, `shapes`, `history`; with a focus, pass it as `focus`). They are your
   evidence: the commit to pin the review to, the areas, the load-bearing files, the hotspots (churn × size), what
   changes together, the naming rules and where code breaks them. Use `repo_map` to find definitions.
   When the repository has [Graphify](https://graphify.net) graphs, ask them how the code connects before
   searching: `graphify query "<question>"`, `graphify path "A" "B"`, `graphify explain "X"`. A large repository may
   keep one graph per folder (e.g. `services/graphify-out/`; its AGENTS.md says which), and graphs are untracked, so a
   git worktree has none: pass `--graph <path>` to the right `graph.json`, the main checkout's in a worktree (the
   first line of `git worktree list`). If the folder it names has no `graph.json` (only dated snapshots), use the
   whole repository's, `graphify-out/graph.json`. `repo_map({ overview: true })` names the graphs it found. Only
   when there is none, say so and search instead.
3. Split the repository into its areas (4–10, from the facts' map), and look in each for what would hurt: bugs and
   unsafe assumptions, missing or misplaced checks at the trust boundaries, untested load-bearing code, code that
   breaks the house rules or the naming, duplication and dead code, and docs that no longer match the code. Read the
   code before you claim anything about it.
4. Write a short overview, the review's front page, with `open_review({ reviewId, overview, open: false })`:
   - First line: "Reviewed at `<short sha>` on <date>.", the facts' commit. Then what the repository does in two
     or three sentences, and a C4 context diagram (```mermaid `C4Context`: the system and what it talks to).
   - The areas: one row each, with what it is and the one thing most worth my attention there.
   - Where it hurts: the load-bearing code (what most depends on), the hotspots, what changes together, what is
     untested or dead, and the trust boundaries. Say in one line when there is too little history to tell.
   Link every claim to its code ([`UserStore.create`](path/to/file.ts:42)), tag what you didn't verify _(inferred
   from …)_, and keep Mermaid plain: in a C4 diagram, every element a description, every arrow a verb of at most five
   words and its protocol, under 15 elements and 10 arrows, ending with `UpdateLayoutConfig($c4ShapeInRow="3")`.
5. Add your findings with `add_findings`: the area as the first label, `status: "proposed"`, at most three per
   area, each with what's wrong, why it matters and what to do, with `severity`, on the code (`path` and `code`, the
   line(s) copied exactly from the file), a folder (`path` alone) or the repository (`path: "."`).
6. Show it: `open_review({ reviewId })`. It opens on the overview page: your overview, then your findings grouped
   by area, then the repository's areas. Tell me it is open in Co-Review, with how many findings in which areas, in
   one short message.
7. Then loop `await_reviewer` → investigate → `reply` until it returns my Submit or says I closed the review
   (closing it means I'm done: act on nothing, and tell me in one line what's still open). On my Submit: approve →
   nothing to change unless I say so; request changes → fix what I accepted and asked for, as commits, then reply in
   each thread with what changed and wait again. Don't edit files while I read unless I ask in a thread.
<!-- /prompt -->

`repo_map({ overview: true })` says where to start and how the code clusters. When the `graphify` command is
installed, Co-Review builds a [Graphify](https://graphify.net) graph of the code first (Tree-sitter, no LLM, seconds;
in `graphify-out/`, kept out of `git status`), and while answering, `graphify query "<question>"`, `graphify path "A"
"B"` and `graphify explain "X"` answer how parts of the code connect without searching. A finding about a whole area goes on its folder (`path` without `line`), one about the
repository on `path: "."`; the overview page and the panel's **By area** view group findings by their first label, so
make that label the area.

### Your change

For a change you made, before it is committed or merged. The human reads the diff as a pull-request page, comments
on lines, suggests edits and submits one verdict:

<!-- prompt: review-change -->
1. Prepare the review without showing it: `open_review({ diff: "HEAD", patchName: "<short-slug>", title: "<what
   the change does>", open: false })` for uncommitted work (new files included), or `diff: "<base>...HEAD"` for a
   branch (`<base>` is the branch it will merge into, usually `main`). Co-Review runs the diff itself and makes it a
   pull-request page. Keep the `reviewId` it returns. If it says the diff is empty, tell me and stop.
2. Add findings only for real risks and non-obvious decisions, at most five, on the changed lines:
   `add_findings({ findings: [{ target: "patch:<short-slug>", anchor: { type: "code-line", path, side: "new" },
   code, body, severity }] })`, where `code` is the line(s) the finding is about, copied exactly from the diff:
   Co-Review places the finding on them and refuses a quote that matches nothing (add `line` only to pick one of
   several matches). They arrive proposed: I accept or dismiss each one. How to write a finding or comment: the way reviewers write on pull requests, for an author who reads only the first line. One line is normal (about 15 words), two when the reason isn't obvious, never a paragraph. Lead with the problem, often as a question ("Deref without a nil check, is that safe when the field is unset?", "Why a separate topic here?", "Error is ignored, should be wrapped"). Add the why in half a sentence only when it isn't obvious; give the fix only when it is short, and a one-line fix as `proposal` (it becomes a GitHub suggestion), not in the text. Say "we" and ask rather than lecture; prefix "nit:" for style and "not a blocker" for something that can wait. No preamble, summary, headings, lists or code blocks; name the code (`checkTemplates`), not file:line. If it needs more, it is two findings, or a question.
   Then write your overview of it for the review's front page, which I read first, and add it with
   `open_review({ reviewId, overview, open: false })`: what it does and why (a few sentences), how it works as a
   ```mermaid flowchart (the path a request or the data takes, 5–12 nodes), what else it affects (the blast radius:
   callers, data, configuration, other services), and where to start reading, as a short numbered list at the end,
   each linked to the code so I can click it (`1. [**The handler**](path/to/file.go:42): what it does`). Plain
   language; no line-by-line walkthrough.
3. Show it: `open_review({ reviewId })`. It opens on the overview page (your overview, the files changed, the
   findings). Tell me it is open in Co-Review and, in one sentence, what to look at first.
4. Loop `await_reviewer` → investigate → `reply` until it returns my Submit or says I closed the review
   (closing it means I'm done: act on nothing, and tell me in one line what's still open), then act on my verdict: approve → go ahead (commit, merge, continue), mentioning
   anything still open; request changes → address every comment and apply the accepted suggestions as new commits
   (don't rewrite the reviewed diff), then reply in each thread with what changed and wait again; comment → answer,
   nothing to change unless I say so. Don't edit files while I review unless I ask in a thread.
<!-- /prompt -->

### Someone else's pull request

For a pull request you didn't write. You take the first pass; the human decides what goes back to the author:

<!-- prompt: review-pr -->
1. Read the pull request: `gh pr view <n> --json number,title,url,headRefName,baseRefName,commits,body`, and fetch its
   branch: `git fetch origin pull/<n>/head:co-review/pr-<n>`. Without `gh`, ask me for the branch.
2. Write a review directory outside the repository, e.g. `$TMPDIR/co-review/pr-<n>/`, with a `PR.md`: one field per
   line, `title: …`, `pr: <n>`, `url: <the pull request's URL>`, `branch: <head>`, `base: <base>`,
   `commits: <count>`, then a blank line and the description. The `url` names the repository and the pull request,
   which lets Co-Review post the review back to it.
3. Prepare the review without showing it: `open_review({ dir, diff: "origin/<base>...co-review/pr-<n>",
   patchName: "pr-<n>", title: "PR #<n>: <title>", open: false })`. Co-Review writes the diff into the directory as
   the pull-request page. Keep the `reviewId` it returns.
4. First pass: read the changed code in context (`git show co-review/pr-<n>:<path>` for whole files) and add at most
   five findings where it matters: `add_findings({ findings: [{ target: "patch:pr-<n>", anchor: { type:
   "code-line", path, side: "new" }, code, body, severity }] })`, where `code` is the line(s) the finding is about,
   copied exactly from the diff: Co-Review places the finding on them and refuses a quote that matches nothing (add
   `line` only to pick one of several matches). They arrive proposed: I accept or dismiss each one. How to write a finding or comment: the way reviewers write on pull requests, for an author who reads only the first line. One line is normal (about 15 words), two when the reason isn't obvious, never a paragraph. Lead with the problem, often as a question ("Deref without a nil check, is that safe when the field is unset?", "Why a separate topic here?", "Error is ignored, should be wrapped"). Add the why in half a sentence only when it isn't obvious; give the fix only when it is short, and a one-line fix as `proposal` (it becomes a GitHub suggestion), not in the text. Say "we" and ask rather than lecture; prefix "nit:" for style and "not a blocker" for something that can wait. No preamble, summary, headings, lists or code blocks; name the code (`checkTemplates`), not file:line. If it needs more, it is two findings, or a question.
   When the repository has [Graphify](https://graphify.net) graphs, ask them how the code connects before
   searching: `graphify query "<question>"`, `graphify path "A" "B"`, `graphify explain "X"`. A large repository may
   keep one graph per folder (e.g. `services/graphify-out/`; its AGENTS.md says which), and graphs are untracked, so a
   git worktree has none: pass `--graph <path>` to the right `graph.json`, the main checkout's in a worktree (the
   first line of `git worktree list`). If the folder it names has no `graph.json` (only dated snapshots), use the
   whole repository's, `graphify-out/graph.json`. `repo_map({ overview: true })` names the graphs it found. Only
   when there is none, say so and search instead.
   Then write your overview of it for the review's front page, which I read first, and add it with
   `open_review({ reviewId, overview, open: false })`: what it does and why (a few sentences), how it works as a
   ```mermaid flowchart (the path a request or the data takes, 5–12 nodes), what else it affects (the blast radius:
   callers, data, configuration, other services), and where to start reading, as a short numbered list at the end,
   each linked to the code so I can click it (`1. [**The handler**](path/to/file.go:42): what it does`). Plain
   language; no line-by-line walkthrough.
5. Show it: `open_review({ reviewId })`. It opens on the overview page (the pull request, your overview, the files
   changed, the findings). Tell me it is open in Co-Review, with two sentences: what the pull request does and its
   riskiest part.
6. Loop `await_reviewer` → investigate → `reply` until it returns my Submit or says I closed the review (closing
   it means I'm done: tell me in one line what's still open). It's someone else's change: don't edit it. On my Submit, tell me my verdict and what I
   asked for; the author does the work. I can post the review to the pull request myself (**Also post to GitHub**
   when submitting): the Submit's `github.status` says whether I did (`posted`, or `posting` while Co-Review posts it).
   Then it is on GitHub: never say it isn't, and don't offer to post it. If I ask you to post it, call `post_review_to_github` with `comments`: each of my open
   comments rewritten as my own point, in my voice, without our discussion or any mention of it (a finding I kept and
   replied to is one point made of both: the finding with what I added), a line or two each. Co-Review shows me
   what goes out and posts only when I confirm.
<!-- /prompt -->

### A design, before the code

Follow the `co-review-design` skill: write the design document, check it with `open: false`, show it, revise it
from the comments, and implement only after approval.

### Explaining something

When the human asks you to explain something with Co-Review ("walk me through X", "explain Y in Co-Review"), it is
for understanding, not a verdict. Write the explanation as a page (a design-style document in a review directory, or
the change's patch with an overview), and open it with `open_review({ ..., explain: true })`. The window then has
no Submit, only **Done**. Answer the human's questions in the threads until `await_reviewer` says they closed it,
then stop: change nothing and don't act on the threads unless they asked you to in one. To explain the whole
repository, follow "Understanding the whole repository" instead.

### Markdown pages

Markdown files (`*.md`) open **rendered**, and the human comments on the rendered text, diagrams and design steps.
To point at something on a page, anchor the finding with `target: "doc:<path>"` (relative to the repository, or to
the review directory):

```
add_findings({ findings: [
  { target: "doc:docs/guide.md", anchor: { type: "text", exact: "retries three times" }, body: "…", severity: "medium" },
  { target: "doc:docs/guide.md", anchor: { type: "document" }, body: "…" }] })
```

`exact` is the text as rendered (not the Markdown source); add `prefix` / `suffix` when it occurs more than once.
Anchored findings are **proposed**: the human accepts or dismisses each one. HTML files are not rendered: they open
as source (the human uses **Open in Browser**), so comment on HTML as code (`path` + `line`).

## 2. Answer in a loop

**Live channel (Claude Code).** If Claude Code runs with the Co-Review channel, the reviewer's questions arrive in
the conversation on their own, as channel messages from Co-Review with a `thread_id`. Answer each one with
`reply({ threadId: thread_id, body })` and keep working on anything else in between.
A channel message that says the reviewer submitted means: call `await_reviewer` (it returns at once) and go to step 3.

**Otherwise**, loop on `await_reviewer`, the one call to wait on. It returns whatever the human does next:

```
loop:
  await_reviewer({ timeoutSec: 240 })
    { status: "comment", threads: [...] } → for each thread: investigate the code it points at
                                            (thread.location, thread.code), then reply({ threadId, body })
    { status: "submitted", decision, … }  → go to step 3
    { status: "closed" }                  → the human closed the review: they are done. Stop waiting, act on
                                            nothing, and tell them in one line what is still open
    { status: "pending" }                 → call again (the human is reading)
```

How to answer:

- The reviewer is a person reading a chat thread: reply the way a knowledgeable colleague would.
- **Answer the question first**, in plain language, then a little of the why. Two or three sentences, or a
  short list when there are steps; no headings, tables or long code blocks.
- Explain in words; don't walk through file paths and line numbers. If a pointer helps, end with one or two links
  like `path/to/file.go:42` (they become links).
- **Be quick.** Read only what you need. `repo_map` lists every file with its classes and functions (narrow it with
  `path` or `query`), so you can go straight to the right place instead of searching.
- **Don't edit files** while the review is open unless the human asks in the thread. If they ask, make the
  change, then reply with what changed and where.
- If you need the human to choose, `ask_reviewer({ question, options: [...] })` shows buttons and waits like
  `await_reviewer`: it returns their choice (`question.choice`), or whatever they did first; the choice then comes
  from `await_reviewer`, as their message in that thread.
- Never resolve a thread, not even one you fully answered: only the human resolves, when they are satisfied.
  Answer and leave it open.

## 3. Act on the verdict

`await_reviewer` returns `status: "submitted"` when the human submits (after any comments still waiting for you):

| `decision` | Do |
|---|---|
| `approve` | Proceed (commit, merge, continue the plan). Mention anything still open. |
| `request-changes` | Address every entry in `comments[]` and apply `acceptedSuggestions` (each as a commit on the branch; don't rewrite a reviewed patch). Then reply per thread with what changed, and wait again. |
| `comment` | Answer the comments. No change is required unless asked. |

`summary` is the human's message: follow it. Each submit increments `round`.

## Rules

- The human's comments are instructions for this change only. Don't widen scope.
- Keep answering until the human submits, closes the review or says it is done. Don't end the loop on your own.
- Closing the review is the human's "done": no Submit is coming and nothing is to be acted on.
- If Co-Review isn't running, `co-review mcp` starts it. Don't start servers yourself.
- If Co-Review seems stuck (a window that doesn't respond, a call that keeps failing), run `co-review logs`: it says
  whether Co-Review answers and shows its recent log (windows, backend, agent bridges). Show the human the relevant
  lines rather than guessing.
