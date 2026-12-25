import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { FileUri } from '@theia/core/lib/common/file-uri';
import * as express from '@theia/core/shared/express';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import type { McpServer as McpServerType } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StreamableHTTPServerTransport as TransportType } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { execFile, spawn } from 'child_process';
import * as http from 'http';
import { randomUUID } from 'crypto';
import * as fsSync from 'fs';
import { promises as fs } from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { CodeLocation, Participant, Review, ReviewThread, Severity, waitsForAgent } from '../common/review-model';
import { SyntaxSymbol } from '../common/syntax-protocol';
import { AgentPresenceTracker, ReviewWindow, ReviewWindows, HumanDecisions } from './agent-coordination';
import { coReviewHome, realPath, ReviewStore } from './review-store';
import { SyntaxServiceImpl } from './syntax-service-impl';
import { BundleService } from './bundle-service';
import { GitHubReviews, previewMarkdown } from './github';
import { documentFormat, DocumentFormat } from '../common/design-format';
import { acceptedSuggestions, commentOf, findThread, patchFile, threadRef } from './review-payloads';
import { locateInPatch, locateInText } from '../common/code-quote';
import { ANSWER_STYLE, ANSWER_STYLE_SHORT, COMMENT_STYLE, DESIGN_PROMPT } from './prompts.gen';
import { LANGUAGE_BY_EXTENSION, RepoIndex } from './repo-index';
import { FACTS_SECTIONS, RepoFacts, renderFacts } from './repo-facts';
import { GuideChapter } from '../common/guide-model';
import { guideUnfinished, GuideService } from './guide-service';
import { guideSpot } from './guide-page';
import { CodeFolders } from './code-folders';
import { AnchorTracker } from './anchor-tracker';
import { changedLines, parsePatch, parsePatchMeta } from '../common/patch';
import { blastRadius } from './graphify';
import { currentUser } from './participants';

/* eslint-disable @typescript-eslint/no-require-imports */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js') as typeof import('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js') as typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { isInitializeRequest } = require('@modelcontextprotocol/sdk/types.js') as typeof import('@modelcontextprotocol/sdk/types.js');

interface Session {
    transport: TransportType;
    server: McpServerType;
    /** Human message ids already handed to this agent, so each question is delivered once. */
    delivered: Set<string>;
    /** Per review (id): the submissions already returned by await_reviewer, or known when the session took it up. */
    consumedSubmit: Map<string, number>;
    /** Threads handed to this agent and not answered yet (thread id -> review id): given back if the session ends. */
    working: Map<string, string>;
    /** The close (`Review.closed.at`) this session was told about, so it is told once. */
    toldClosed?: number;
    /** Pushes review events into a Claude Code session (channels); see startChannel. */
    channel?: { dispose(): void };
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** The parts of an add_findings finding that `code` places. */
interface QuotedFinding {
    code?: string;
    path?: string;
    line?: number;
    endLine?: number;
    target?: string;
    anchor?: Record<string, any>;
}

function json(value: unknown): ToolResult {
    return { content: [{ type: 'text', text: JSON.stringify(value, undefined, 2) }] };
}

function fail(message: string): ToolResult {
    return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * MCP endpoint (`/mcp`, Streamable HTTP) for agents that run in their own harness
 * (Claude Code, Codex, Cursor, …). The agent opens a review, then acts as a co-reviewer:
 * it blocks on `await_reviewer` until the reviewer asks something or submits, answers with `reply`,
 * and can add findings or ask the reviewer to decide. The ACP integration is the other
 * direction: there Co-Review launches the agent itself.
 */
@injectable()
export class CoReviewerMcp implements BackendApplicationContribution {

    @inject(ReviewStore) protected readonly store: ReviewStore;
    @inject(SyntaxServiceImpl) protected readonly syntax: SyntaxServiceImpl;
    @inject(HumanDecisions) protected readonly decisions: HumanDecisions;
    @inject(AgentPresenceTracker) protected readonly presence: AgentPresenceTracker;
    @inject(ReviewWindows) protected readonly windows: ReviewWindows;
    @inject(BundleService) protected readonly bundles: BundleService;
    @inject(GitHubReviews) protected readonly github: GitHubReviews;
    @inject(RepoIndex) protected readonly index: RepoIndex;
    @inject(RepoFacts) protected readonly facts: RepoFacts;
    @inject(GuideService) protected readonly guides: GuideService;
    @inject(CodeFolders) protected readonly codes: CodeFolders;
    @inject(AnchorTracker) protected readonly tracker: AnchorTracker;

    protected readonly sessions = new Map<string, Session>();
    /** Workspace the backend was started with; the default `root`. */
    protected defaultRoot: string | undefined = process.argv.slice(2).filter(a => !a.startsWith('-')).map(a => realPath(a)).pop();

    protected get registryFile(): string {
        return path.join(coReviewHome(), 'server.json');
    }

    /** Records where this instance listens, so `co-review mcp` can find a running app (desktop or browser). */
    async onStart(server: http.Server | import('https').Server): Promise<void> {
        const address = server.address();
        if (address && typeof address === 'object') {
            const host = address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
            await fs.mkdir(path.dirname(this.registryFile), { recursive: true });
            await fs.writeFile(this.registryFile, JSON.stringify({ url: `http://${host}:${address.port}`, pid: process.pid }, undefined, 2));
        }
    }

    /** Pending work of windows closing or opening, which quitting waits for. */
    protected readonly closing = new Set<Promise<void>>();

    @postConstruct()
    protected init(): void {
        // The reviewer closed a review's window: its agents are told (await_reviewer), also after Co-Review restarts.
        this.windows.onDidClose(({ by, ...window }) => by === 'reviewer' && this.markClosed(window));
        // Open again: not closed any more (and nothing to tell if no agent heard yet).
        this.windows.onDidOpen(window => this.markClosed(window, false));
    }

    protected markClosed(window: ReviewWindow, closed = true): void {
        const work = this.doMarkClosed(window, closed).catch(error => console.error('[co-review] recording a closed window failed', error));
        this.closing.add(work);
        work.finally(() => this.closing.delete(work));
    }

    protected async doMarkClosed({ workspaceRoot, reviewId }: ReviewWindow, closed: boolean): Promise<void> {
        // A window opened for a review closes that review. One the reviewer opened shows a workspace (a repository, or
        // a review directory, whose reviews are its own workspace's): its reviews, but those with a window of their own.
        const reviews = (reviewId ? [await this.store.get(reviewId)].filter((r): r is Review => !!r)
            : (await this.store.listForWindow(workspaceRoot)).filter(r => !this.windows.hasWindowOf(r.id)))
            .filter(r => r.agent?.transport === 'mcp');
        for (const review of reviews) {
            if (closed) {
                await this.store.setClosed(review.id, { at: Date.now() });
            } else if (review.closed) {
                await this.store.setClosed(review.id, undefined);
            }
        }
    }

    /** What an agent waiting on a review hears when the reviewer closed it. */
    protected closedNotice(review: Review): Record<string, unknown> {
        return {
            status: 'closed', reviewId: review.id, by: 'reviewer',
            hint: (review.purpose === 'explain'
                ? 'The reviewer closed the explanation: they are done with it. '
                : 'The reviewer closed the review window (or quit Co-Review): they are done with the review, and no Submit is coming. ')
                + 'Stop waiting on it and treat it as finished: do not act on the review or change anything because of it. In one '
                + 'line, tell the user it is closed and what is still open, if anything. The review and its threads are saved; '
                + 'open_review({ reviewId }) shows it again, only if the user asks.'
        };
    }

    async onStop(): Promise<void> {
        // Quitting: every window closes. Record it and let the agents' waits answer before the process exits.
        this.windows.shutdown();
        await Promise.all(this.closing);
        await new Promise(resolve => setTimeout(resolve, 500));
        try {
            // Only remove our own registration.
            const current = JSON.parse(require('fs').readFileSync(this.registryFile, 'utf8'));
            if (current.pid === process.pid) {
                require('fs').unlinkSync(this.registryFile);
            }
        } catch {
            /* nothing registered */
        }
    }

    configure(app: express.Application): void {
        app.all('/mcp', express.json({ limit: '4mb' }), (req, res) => this.handle(req, res).catch(error => {
            console.error('[co-review] MCP request failed', error);
            if (!res.headersSent) {
                res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: String(error) }, id: null });
            }
        }));
    }

    protected async handle(req: express.Request, res: express.Response): Promise<void> {
        // Only local clients: the endpoint is unauthenticated.
        const host = (req.headers.host ?? '').replace(/:\d+$/, '');
        // Web pages cannot drive it either: browsers send an Origin, agents do not.
        const origin = req.headers.origin === undefined ? undefined : URL.canParse(req.headers.origin) ? new URL(req.headers.origin).hostname : 'invalid';
        if (![host, ...(origin !== undefined ? [origin] : [])].every(h => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(h))) {
            res.status(403).send('Co-Review MCP only accepts local connections');
            return;
        }
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        let session = sessionId ? this.sessions.get(sessionId) : undefined;
        if (!session) {
            if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
                res.status(sessionId ? 404 : 400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid MCP session' }, id: null });
                return;
            }
            const root = typeof req.query.root === 'string' ? realPath(req.query.root) : this.defaultRoot;
            const baseUrl = `http://${req.headers.host}`;
            const created: Session = {
                delivered: new Set(),
                consumedSubmit: new Map(),
                working: new Map(),
                server: undefined!,
                transport: new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => randomUUID(),
                    onsessioninitialized: id => { this.sessions.set(id, created); }
                })
            };
            created.server = this.createServer(created, root, baseUrl);
            created.transport.onclose = () => {
                created.channel?.dispose();
                const id = created.transport.sessionId;
                if (id) {
                    this.sessions.delete(id);
                    this.windows.done(id, `${this.agentOf(created).name} ended its session.`);
                }
                // What it took and never answered waits for the next agent again, instead of showing "on it" forever.
                for (const [threadId, reviewId] of created.working) {
                    this.store.get(reviewId).then(async review => {
                        if (review?.threads.find(t => t.id === threadId)?.agentState === 'working') {
                            await this.store.setAgentState(reviewId, threadId, 'queued');
                        }
                    }).catch(() => undefined);
                }
            };
            await created.server.connect(created.transport);
            session = created;
        }
        await session.transport.handleRequest(req, res, req.body);
    }

    protected agentOf(session: Session): Participant {
        const name = session.server.server.getClientVersion()?.name ?? 'Agent';
        return { id: `agent:mcp:${name}`, kind: 'agent', name };
    }

    protected createServer(session: Session, defaultRoot: string | undefined, baseUrl: string): McpServerType {
        const server = new McpServer({ name: 'co-review', version: '0.1.0' }, {
            // Claude Code channels: review events are pushed into the session (see startChannel).
            capabilities: { experimental: { 'claude/channel': {} } },
            instructions: 'Co-Review is a repository review app. Workflows: the whole repository (open_review with root), your change '
                + '(its diff as a .patch in a review directory: open_review with dir), someone else\'s pull request (its patch and a PR.md in a '
                + 'review directory), or a design document (open_review with dir). In each, prepare the review without showing it '
                + '(open_review with open: false), add your first-pass findings, then show it with open_review({ reviewId }) and tell the '
                + 'reviewer it is open in Co-Review. Then loop: '
                + 'await_reviewer → investigate the repository → reply, until it returns the reviewer\'s Submit or says they closed it (then they are '
                + 'done: act on nothing); await_reviewer is the only call to wait on. To explain something to the reviewer, open it with '
                + 'explain: true: they never submit, they close it when done. Use add_findings for issues you find, '
                + 'ask_reviewer when you need a decision, and repo_map to find where things live before searching. '
                + 'To help the reviewer understand the whole repository (/co-review:understand): prepare it with explain: true, start '
                + 'from repo_facts, and write the guide with write_guide, one checked chapter at a time (the lay of the land with C4 '
                + 'diagrams, how it works, patterns and naming, making a change), with no findings; Co-Review draws it. To review the whole repository for problems (/co-review:audit): '
                + 'a short overview, then add_findings with the area as the first label and status "proposed" (at most three per area). '
                + 'get_review returns `coverage`, the files the reviewer has viewed per area. A knowledge bundle (e.g. OKF) opens with '
                + 'open_review({ dir }); '
                + 'its pages come back as target "doc:<path>". '
                + 'To have a design reviewed before you implement, follow the design-document rules in open_review\'s description. '
                + 'In Claude Code with channels on, the reviewer\'s questions and submissions also arrive as <channel source="co-review"> '
                + 'messages (thread_id attribute): answer each with reply({ threadId: thread_id }) instead of looping await_reviewer, '
                + 'and on a submission call await_reviewer (it returns immediately).\n\n' + ANSWER_STYLE
        });
        const rootArg = z.string().optional().describe('Absolute path of the repository (defaults to the one Co-Review was started for)');
        const reviewArg = z.string().optional().describe('Review id (defaults to the review opened with open_review)');
        let currentReviewId: string | undefined;

        const resolveReview = async (reviewId?: string, root?: string): Promise<Review | undefined> => {
            const id = reviewId ?? currentReviewId;
            if (id) {
                return this.store.get(id);
            }
            const workspace = root ?? defaultRoot;
            return workspace ? (await this.store.list(FileUri.create(workspace).toString()))[0] : undefined;
        };

        server.registerTool('open_review', {
            description: 'Open a review and join it as co-reviewer; shows it to the reviewer in Co-Review, in a window of its own. Either a repository (`root`, '
                + 'default: the one Co-Review was started for) or a review directory / inline content: `dir` (index.markdown + assets + *.patch), '
                + '`markdown` and/or `patch` strings. A `dir` can also be a knowledge bundle such as OKF (`<repo>/okf`): every Markdown page '
                + 'is a review page, `/x.md` links resolve from the bundle root and `path:line` links open the code. '
                + 'To explain something to the reviewer (a walkthrough, "explain X with Co-Review"), pass `explain: true`: there is no '
                + 'verdict, so they never have to submit; answer their questions until await_reviewer says they closed it, and act on nothing. '
                + 'To have the reviewer start from your findings, prepare it first: open_review({ ..., open: false }), add_findings, '
                + 'then open_review({ reviewId }) shows it. '
                + 'Then loop await_reviewer → reply until the reviewer submits.\n\n'
                + 'Design documents: to have a design reviewed before implementing, write the smallest document that lets the reviewer '
                + 'understand, challenge and approve the change:\n' + DESIGN_PROMPT,
            inputSchema: {
                reviewId: z.string().optional().describe('An existing review to join and show (e.g. the one you prepared with open: false); '
                    + 'the other arguments except open and overview are then ignored'),
                root: rootArg,
                dir: z.string().optional().describe('Review directory (index.markdown or *.pseudocode.md, *.patch, PR.md, <patch>.comments.json). '
                    + 'With patches, the window opens on the repository they change (`root`), so the reviewer has its code too'),
                markdown: z.string().optional().describe('Inline Markdown document (```mermaid fences render as diagrams)'),
                patch: z.string().optional().describe('Inline unified diff / git patch'),
                diff: z.string().optional().describe('Review a git diff of the repository (`root`), run by Co-Review: "HEAD" for uncommitted changes, '
                    + '"main...HEAD" for a branch, any revision range. It becomes the patch page (named `patchName`, default "change"); '
                    + 'with `dir`, it is written into that directory (e.g. next to a PR.md)'),
                patchName: z.string().optional().describe('Slug for the inline patch page (default "change")'),
                explain: z.boolean().optional().describe('The review explains something to the reviewer (a walkthrough), not for a verdict: '
                    + 'they ask questions and close it when done, with nothing to submit; you act on nothing'),
                storePath: z.string().optional().describe('Where to write the review state file (default <dir>/review.json)'),
                title: z.string().optional(),
                open: z.boolean().optional().describe('Show the review to the reviewer: the browser, or the desktop app\'s window (default true). '
                    + 'false prepares it without showing it (e.g. while you add first-pass findings); call again to show it'),
                openspec: z.string().optional().describe('OpenSpec change directory (…/changes/<id>) shown with the document'),
                overview: z.string().optional().describe('Your overview for the review\'s front page (Markdown), which the reviewer reads first: '
                    + 'what the change (or repository) does and why, how it works as a ```mermaid flowchart, what else it affects (the blast '
                    + 'radius: callers, data, config, other services), and where to start. Written in the prepare step; pass it again '
                    + '(with reviewId) to update it. Not for a design document, which is its own front page')
            }
        }, async ({ reviewId, root, dir, markdown, patch: inlinePatch, diff, patchName, storePath, title, open, openspec, overview, explain }) => {
            const agent = this.agentOf(session);
            let patch = inlinePatch;
            // A diff Co-Review ran: the repository and the diff give the review its code folder (see CodeFolders).
            let change: { repo: string; text: string } | undefined;
            if (diff && !reviewId) {
                const repo = root ? realPath(root) : defaultRoot;
                if (!repo) {
                    return fail('`diff` needs the repository: pass `root`.');
                }
                const text = await this.gitDiff(repo, diff);
                if (text === undefined) {
                    return fail(`git diff ${diff} failed in ${repo}: is it a git repository, and is "${diff}" a valid revision range?`);
                }
                if (!text.trim()) {
                    return fail(`git diff ${diff} is empty: there is nothing to review.`);
                }
                change = { repo, text };
                if (dir) {
                    await fs.mkdir(path.resolve(dir), { recursive: true });
                    await fs.writeFile(path.join(path.resolve(dir), `${patchName || 'change'}.patch`), text);
                } else {
                    patch = text;
                }
            }
            let review: Review;
            let workspace: string;
            let extra: Record<string, unknown> = {};
            const existing = reviewId ? await this.store.get(reviewId) : undefined;
            if (reviewId && !existing) {
                return fail(`No review ${reviewId}.`);
            }
            if (existing) {
                review = existing;
                workspace = this.windowRoot(existing);
                if (existing.bundle) {
                    const docFile = this.bundles.documentOf(existing.bundle.dir);
                    extra = { hasDoc: !!docFile, patches: this.bundles.patchesOf(existing.bundle.dir).length, dir: existing.bundle.dir, ...this.formatOf(docFile) };
                }
            } else if (dir || markdown || patch) {
                const opened = await this.bundles.open({
                    dir, markdown, patch, patchName, title, storePath, openspec, author: agent,
                    repo: root ? realPath(root) : change?.repo, defaultRepo: defaultRoot
                });
                review = opened.review;
                workspace = opened.dir;
                if (change) {
                    // The window opens on the code; the diff page stays the front page. Without it, the review directory.
                    try {
                        // Its blast radius from the repository's Graphify graph, when it has one: those files come first too.
                        const files = parsePatch(change.text);
                        const radius = await blastRadius(change.repo, changedLines(files)).catch(() => undefined);
                        workspace = await this.codes.prepare(review, change.repo, diff!, files.map(f => f.path), radius?.files ?? []);
                        review = (await this.store.get(review.id)) ?? review;
                    } catch (e) {
                        console.error('[co-review] preparing the code of the review failed', e);
                    }
                } else if (opened.patches.length) {
                    // A patch the agent wrote: the window opens on the repository it is about, so the reviewer has the code too.
                    try {
                        const code = await this.codeOfPatches(review, root ? realPath(root) : defaultRoot, opened.dir, opened.patches);
                        if (code) {
                            workspace = code;
                            review = (await this.store.get(review.id)) ?? review;
                        }
                    } catch (e) {
                        console.error('[co-review] preparing the code of the review failed', e);
                    }
                }
                extra = { hasDoc: !!opened.docFile, patches: opened.patches.length, dir: opened.dir, ...this.formatOf(opened.docFile) };
            } else {
                workspace = root ? realPath(root) : defaultRoot!;
                if (!workspace) {
                    return fail('No repository: pass `root` (absolute path), or `dir` / `markdown` / `patch`.');
                }
                const workspaceRoot = FileUri.create(workspace).toString();
                // Called again without a title (e.g. to show the review once findings are in): the same review.
                const current = currentReviewId ? await this.store.get(currentReviewId) : undefined;
                review = !title && current?.workspaceRoot === workspaceRoot ? current : (await this.store.list(workspaceRoot))[0];
                if (!review || title) {
                    review = await this.store.create({ workspaceRoot, title: title ?? `Review with ${agent.name}`, scope: { kind: 'repository' }, author: agent });
                }
            }
            review = await this.store.setAgent(review.id, { id: agent.id, name: agent.name, transport: 'mcp' });
            if (overview?.trim()) {
                review = await this.store.setOverview(review.id, overview.trim());
            }
            if (explain !== undefined && explain !== (review.purpose === 'explain')) {
                review = await this.store.setPurpose(review.id, explain ? 'explain' : undefined);
            }
            currentReviewId = review.id;
            this.startChannel(session, review, agent);
            // A round no agent has picked up yet (submitted while none was connected) is still delivered.
            session.consumedSubmit.set(review.id, this.submitsHandled(review));
            this.presence.seen(review.id);
            // Every review shows in a window of its own, so several can be open at once: the desktop app opens it (or
            // focuses it, if open) when launched with the workspace and `--review`; a browser opens a tab with
            // `?review=`. A browser cannot attach to the Electron backend.
            const desktop = !!process.versions.electron;
            const url = desktop ? undefined : `${baseUrl}/?review=${review.id}#${workspace}`;
            const unfinished = open !== false ? guideUnfinished(review) : undefined;
            if (unfinished?.length) {
                return fail(`The guide isn't finished: send chapter${unfinished.length === 1 ? '' : 's'} ${unfinished.map(c => `"${c}"`).join(', ')} `
                    + `with write_guide({ reviewId: "${review.id}", chapter }) first. Nothing is shown until all four are accepted.`);
            }
            if (open !== false) {
                if (review.closed) {
                    review = await this.store.setClosed(review.id, undefined);
                }
                if (url) {
                    execFile(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [url], () => undefined);
                } else if (process.env.CO_REVIEW_APP_LAUNCH) {
                    const [exe, ...args] = JSON.parse(process.env.CO_REVIEW_APP_LAUNCH) as string[];
                    const env = { ...process.env };
                    delete env.ELECTRON_RUN_AS_NODE;
                    spawn(exe, [...args, workspace, `--review=${review.id}`], { detached: true, stdio: 'ignore', env }).on('error', () => undefined).unref();
                    if (session.transport.sessionId) {
                        this.windows.shown({ workspaceRoot: FileUri.create(workspace).toString(), reviewId: review.id }, session.transport.sessionId);
                    }
                }
            }
            return json({
                reviewId: review.id, title: review.title, openThreads: review.threads.filter(t => t.status === 'open').length,
                proposedFindings: review.threads.filter(t => t.status === 'proposed').length, ...extra,
                // An explanation has no verdict: nothing to find first, and no Submit to wait for.
                ...(open === false ? { note: review.purpose === 'explain'
                    ? `Prepared, not shown to the reader yet. Write your explanation (overview), then call open_review({ reviewId: "${review.id}" }) to show it.`
                    : `Prepared, not shown to the reviewer yet. Add your first-pass findings, then call open_review({ reviewId: "${review.id}" }) to show it.` }
                    : { note: 'Open in Co-Review, in its own window.' }),
                hint: review.purpose === 'explain'
                    ? 'Tell the reader it is open in Co-Review, then loop await_reviewer → reply until it says they closed it: there is no Submit.'
                    : 'Tell the reviewer it is open in Co-Review, then loop await_reviewer → reply until it returns their Submit.'
            });
        });

        server.registerTool('await_reviewer', {
            description: 'Wait for the reviewer\'s next move; the one call to wait on, whatever you are waiting for. Returns '
                + '{status:"comment", threads[] (the ones to answer, with code and conversation), comments[] (unresolved threads), needsReply} '
                + 'when they ask you something, reply in a thread you are part of (in a review directory: any comment, including on '
                + 'proposed findings) or answer an ask_reviewer question; {status:"submitted", decision, summary, comments[], '
                + 'acceptedSuggestions[]} when they click Submit; {status:"closed", hint} when they closed the review window or quit '
                + 'Co-Review (they are done: stop waiting, act on nothing, tell the user in one line); {status:"pending"} on timeout. Answer comments with reply, act on a '
                + 'Submit, and call it again until the review is done.',
            inputSchema: { reviewId: reviewArg, timeoutSec: z.number().int().min(1).max(3600).optional() }
        }, async ({ reviewId, timeoutSec }, extra) =>
            this.awaitReviewer(session, await resolveReview(reviewId), (timeoutSec ?? 240) * 1000, extra.signal));

        server.registerTool('reply', {
            description: `Answer in a review thread (markdown). ${ANSWER_STYLE_SHORT} threadId: the thread id or its short id ("t2"). `
                + 'The thread stays open: only the reviewer resolves a thread.',
            // No `resolve`: whether a question is answered is the reviewer's call, never the agent's.
            inputSchema: { threadId: z.string(), body: z.string(), reviewId: reviewArg }
        }, async ({ threadId, body, reviewId }) => {
            const review = await resolveReview(reviewId);
            const thread = review && findThread(review, threadId.trim());
            if (!review || !thread) {
                return fail(`No thread "${threadId}".`);
            }
            const agent = this.agentOf(session);
            const { thread: updated, pending } = await this.store.answer(review.id, thread.id, body, agent, id => session.delivered.has(id));
            session.working.delete(thread.id);
            this.presence.seen(review.id);
            return json({
                ok: true, thread: threadRef(updated), threadId: updated.id, messages: updated.messages.length,
                ...pending ? { hint: 'The reviewer wrote again while you answered: their new message comes with the next await_reviewer.' } : {}
            });
        });

        server.registerTool('add_findings', {
            description: 'Add findings. Give `code` (the line(s) the finding is about, copied exactly) and Co-Review places the finding on them, '
                + 'instead of trusting line numbers; if a quote matches nothing, or several places without a `line` to choose, no finding of the call is added. '
                + 'Two shapes: {path, code?, line?, endLine?, body, severity?, labels?, status?} creates threads on repository code '
                + '(without `line`, on the file or folder; `labels` group them in the panel, e.g. the area of the repository; '
                + '`status: "proposed"` lets the reviewer Keep or Dismiss each one, as for a first-pass audit); '
                + 'anchored findings {id, target ("doc" | "doc:<path>" | "patch:<slug>"), anchor, severity, labels, body, verdict?} are PROPOSED '
                + '(the reviewer Accepts or Dismisses; only accepted ones come back in the submitted batch). A Markdown page takes '
                + 'target "doc:<path>" and anchor {type: "text", exact} | {type: "document"}.\n\n' + COMMENT_STYLE,
            inputSchema: {
                reviewId: reviewArg,
                findings: z.array(z.object({
                    path: z.string().optional().describe('File path relative to the repository'),
                    line: z.number().int().min(1).optional(),
                    endLine: z.number().int().min(1).optional(),
                    body: z.string().describe('Markdown'),
                    severity: z.enum(['low', 'medium', 'high']).optional(),
                    id: z.string().optional(),
                    target: z.string().optional(),
                    anchor: z.record(z.string(), z.any()).optional(),
                    labels: z.array(z.string()).optional(),
                    verdict: z.string().optional(),
                    code: z.string().optional().describe('The line(s) the finding is about, copied exactly from the file or the patch. '
                        + 'Co-Review finds them and sets the lines itself (`line` then only picks one when they appear more than once); '
                        + 'a quote that matches nothing is refused'),
                    status: z.enum(['open', 'proposed']).optional().describe('Code findings: "proposed" to have the reviewer triage them (default "open")'),
                    proposal: z.object({ before: z.string(), after: z.string(), path: z.string().optional(), startLine: z.number().optional() }).passthrough().optional()
                }).passthrough())
            }
        }, async ({ reviewId, findings }) => {
            const review = await resolveReview(reviewId);
            if (!review) {
                return fail('No review. Call open_review first.');
            }
            const agent = this.agentOf(session);
            const dir = review.bundle?.dir ?? FileUri.fsPath(review.workspaceRoot);
            // Quotes are resolved before anything is created, so a finding that misses its code adds none of the batch.
            const misses: string[] = [];
            const root = this.codeRoot(review);
            for (const [i, finding] of findings.entries()) {
                const miss = this.unplaceable(finding, root) ?? (finding.code !== undefined ? await this.placeQuote(review, dir, finding) : undefined);
                if (miss) {
                    misses.push(`findings[${i}] (${finding.anchor?.path ?? finding.path ?? finding.target ?? 'no path'}): ${miss}`);
                }
            }
            if (misses.length) {
                return fail(`No findings were added. ${misses.join('\n')}`);
            }
            // A finding with an `id` that the review already has (the call retried) is the same thread, not a new one.
            const ids: string[] = [];
            for (const finding of findings) {
                let thread: ReviewThread;
                if (finding.anchor) {
                    thread = await this.bundles.addFinding(review.id, dir, this.bundles.documentOf(dir), {
                        id: finding.id ?? randomUUID(), target: finding.target, anchor: finding.anchor, body: finding.body,
                        severity: finding.severity as Severity | undefined, labels: finding.labels, verdict: finding.verdict, proposal: finding.proposal
                    }, agent);
                } else {
                    const location = finding.line
                        ? await this.locationFor(review, finding.path!, finding.line, finding.endLine)
                        : await this.pathLocation(review, finding.path!);
                    thread = await this.store.createThread(review.id, location, finding.body, agent, {
                        intent: 'comment', severity: finding.severity as Severity | undefined, labels: finding.labels,
                        origin: 'finding', status: finding.status, sourceId: finding.id
                    });
                }
                ids.push(threadRef(thread));
            }
            return json({ created: ids.length, ids, hint: 'Findings with an anchor are proposed: only the ones the reviewer accepts come back when they submit.' });
        });

        server.registerTool('ask_reviewer', {
            description: 'Ask the reviewer to decide between options (shown as buttons in the thread), then wait as await_reviewer does. '
                + 'Their choice comes back as their message in that thread ({status:"comment"}, `question.choice` set); if they comment '
                + 'elsewhere, reply in the thread or submit first, you get that instead, and the choice comes later from await_reviewer.',
            inputSchema: {
                reviewId: reviewArg,
                question: z.string(),
                options: z.array(z.string()).min(1).max(6),
                threadId: z.string().optional().describe('Ask inside this thread; otherwise a repository-level thread is created'),
                timeoutSec: z.number().int().min(1).max(3600).optional()
            }
        }, async ({ reviewId, question, options, threadId, timeoutSec }, extra) => {
            const review = await resolveReview(reviewId);
            const inThread = review && threadId ? findThread(review, threadId.trim()) : undefined;
            if (!review) {
                return fail('No review. Call open_review first.');
            }
            if (threadId && !inThread) {
                return fail(`No thread "${threadId}".`);
            }
            const agent = this.agentOf(session);
            const thread = inThread ?? await this.store.createThread(review.id, { kind: 'repository' }, question, agent);
            const request = { id: randomUUID(), title: question, options: options.map((name, i) => ({ id: String(i), name, kind: 'allow_once' })) };
            const messageId = await this.store.startMessage(review.id, thread.id, agent, { body: inThread ? question : '', permission: request, status: 'done' });
            await this.store.setAgentState(review.id, thread.id, 'waiting_for_human');
            // The answer can come at any time, also after this call returned: it lands in the thread as the reviewer's
            // message, which await_reviewer delivers like any other.
            let choice: string | undefined;
            // A day, so an unanswered question isn't kept for the life of the app; then the buttons show it was cancelled.
            const recorded = this.decisions.wait(request.id, 24 * 60 * 60 * 1000).then(async optionId => {
                choice = optionId === undefined ? undefined : options[Number(optionId)];
                await this.store.updateMessage(review.id, thread.id, messageId, { permission: { ...request, outcome: optionId ?? 'cancelled' } });
                if (choice === undefined) {
                    await this.store.setAgentState(review.id, thread.id, 'idle');
                    return;
                }
                const answered = await this.store.addMessage(review.id, thread.id, `Chose: **${choice}**`, await currentUser(review.workspaceRoot), { choice });
                return answered.messages[answered.messages.length - 1].id;
            });
            recorded.catch(error => console.error('[co-review] recording the reviewer\'s choice failed', error));
            const result = await this.awaitReviewer(session, review, (timeoutSec ?? 900) * 1000, extra.signal);
            if (result.isError) {
                return result;
            }
            const payload = JSON.parse(result.content[0].text);
            if (choice !== undefined) {
                // This call returns the choice: it is delivered, not something to wait for again.
                const choiceMessage = await recorded.catch(() => undefined);
                if (choiceMessage) {
                    session.delivered.add(choiceMessage);
                    await this.store.setAgentState(review.id, thread.id, 'idle');
                }
            }
            return json({ ...payload, question: { threadId: threadRef(thread), status: choice === undefined ? 'pending' : 'answered', choice } });
        });

        server.registerTool('post_review_to_github', {
            description: 'Post the review to its GitHub pull request (a review directory whose PR.md has `repo: <owner>/<name>` and '
                + '`pr: <number>`), as one GitHub review: open threads on diff lines become line comments, each the reviewer\'s point '
                + 'only, not the discussion (suggested edits become GitHub suggestions), the rest goes into the review\'s body, and the reviewer\'s latest verdict is the review\'s decision. '
                + 'Only when the reviewer asks for it: Co-Review first shows them what will be posted and posts only if they confirm.',
            inputSchema: {
                reviewId: reviewArg,
                summary: z.string().optional().describe('The review\'s message on GitHub (default: the reviewer\'s summary from Submit review)'),
                comments: z.array(z.object({ threadId: z.string(), body: z.string() })).optional().describe('Each open comment as the '
                    + 'reviewer\'s own point, in their voice (threadId: its id or short id). Only what they want changed, as one comment '
                    + 'of theirs: not the discussion, not your replies, no mention of talking it over with you. A finding they kept and '
                    + 'replied to is one point made of both: the finding with what they added. A thread left out is posted as its finding '
                    + '(if it is one) followed by the discussion as it is: the reviewer\'s messages and your answers to them. ' + COMMENT_STYLE)
            }
        }, async ({ reviewId, summary, comments }) => {
            const review = await resolveReview(reviewId);
            const target = await this.github.target(review);
            if (!review || !target) {
                return fail('This review is not a GitHub pull request: its review directory needs a PR.md with `repo: <owner>/<name>` and `pr: <number>`.');
            }
            const reworded = new Map<string, string>();
            for (const c of comments ?? []) {
                const thread = findThread(review, c.threadId.trim());
                if (!thread) {
                    return fail(`No thread "${c.threadId}".`);
                }
                if (c.body.trim()) {
                    reworded.set(thread.id, c.body.trim());
                }
            }
            const decision = review.verdict?.decision ?? 'comment';
            const composed = this.github.compose(review, decision, summary ?? review.verdict?.summary ?? '', reworded);
            const again = target.postedRound !== undefined && target.postedRound === (review.verdict?.count ?? 0)
                ? ` This round was already posted (${target.postedUrl}).` : '';
            const question = `Post this review to GitHub, ${target.repo}#${target.number}? As "${decision}", with ${composed.comments.length} line `
                + `comment${composed.comments.length === 1 ? '' : 's'}${composed.elsewhere ? ` and ${composed.elsewhere} in the review's body` : ''}.${again}`;
            const agent = this.agentOf(session);
            const thread = await this.store.createThread(review.id, { kind: 'repository' }, question, agent);
            const request = { id: randomUUID(), title: question, options: [{ id: 'post', name: 'Post to GitHub', kind: 'allow_once' }, { id: 'skip', name: 'Don\'t post', kind: 'reject_once' }] };
            // Exactly what goes out, so the reviewer confirms the words, not just the counts.
            const preview = previewMarkdown(await this.github.preview(review.id, decision, summary, reworded));
            const messageId = await this.store.startMessage(review.id, thread.id, agent, { body: `This is what will be posted:\n\n${preview}`, permission: request, status: 'done' });
            await this.store.setAgentState(review.id, thread.id, 'waiting_for_human');
            const choice = await this.decisions.wait(request.id, 15 * 60 * 1000);
            await this.store.updateMessage(review.id, thread.id, messageId, { permission: { ...request, outcome: choice ?? 'cancelled' } });
            await this.store.setAgentState(review.id, thread.id, 'idle');
            if (choice !== 'post') {
                await this.store.setThreadStatus(review.id, thread.id, 'resolved', agent).catch(() => undefined);
                return json({ status: choice === undefined ? 'pending' : 'declined', hint: 'Nothing was posted. Don\'t post unless the reviewer asks again.' });
            }
            try {
                const posted = await this.github.publish(review.id, decision, summary, reworded);
                await this.store.addMessage(review.id, thread.id, `Posted to GitHub: ${posted.url}`, agent);
                await this.store.setThreadStatus(review.id, thread.id, 'resolved', agent).catch(() => undefined);
                return json({ status: 'posted', ...posted });
            } catch (e) {
                await this.store.addMessage(review.id, thread.id, `Posting to GitHub failed: ${e instanceof Error ? e.message : e}`, agent);
                return fail(e instanceof Error ? e.message : String(e));
            }
        });

        server.registerTool('repo_map', {
            description: 'Outline of the repository: every source file with the classes, functions and methods it defines (Tree-sitter). '
                + 'Built on demand, cached, and refreshed for changed files. Use it to find where something lives before reading or '
                + 'searching files; narrow it with `path` (a folder or file) or `query` (a name or word).',
            inputSchema: {
                root: rootArg,
                path: z.string().optional().describe('Only files under this repository-relative folder (or this file)'),
                query: z.string().optional().describe('Only files whose path or symbol names contain this (case-insensitive)'),
                refresh: z.boolean().optional().describe('Re-check every file now instead of reusing a map from the last few seconds'),
                overview: z.boolean().optional().describe('Instead of the file list: the repository overview (where to start, the areas of '
                    + 'the code and how they connect; from the repository\'s Graphify graphs when it has any, naming them: graphify-out/, '
                    + 'per-folder ones like services/graphify-out/, or in a git worktree the main checkout\'s)')
            }
        }, async ({ root, path: under, query, refresh, overview }) => {
            const review = await resolveReview(undefined, root ? realPath(root) : undefined);
            const workspace = root ? realPath(root) : review && (!review.bundle || review.bundle.code) ? this.codeRoot(review) : defaultRoot;
            if (!workspace) {
                return fail('No repository: pass `root` (absolute path).');
            }
            if (refresh) {
                await this.index.get(workspace, true);
            }
            if (overview) {
                return { content: [{ type: 'text', text: await this.index.overview(workspace, review && !review.bundle ? review.viewed : undefined, review && !review.bundle ? review.skipped : undefined) }] };
            }
            return { content: [{ type: 'text', text: await this.index.render(workspace, { path: under, query }) }] };
        });

        server.registerTool('repo_facts', {
            description: 'What can be worked out about the repository without a model, pinned to its commit: the evidence a guide to the '
                + 'repository (/co-review:understand) and its audit (/co-review:audit) are written from. Without `section`: the commit and what each section holds. Sections: '
                + '`entry` (entry points from manifests, main functions and registration calls; outbound calls; environment variables; '
                + 'external modules), `folders` (the map: each folder\'s role, why, key files, what it depends on and what uses it; what to '
                + 'ignore), `load` (the most depended-on files), `names` (casing rules, per-folder naming rules, verbs, type suffixes, '
                + 'vocabulary, look-alike names), `shapes` (sibling-file sets and registration calls repeated across folders), `history` '
                + '(churn, hotspots, files that change together, authors per folder, candidate recipes from past "add X" commits; `thin` '
                + 'when there are too few commits to infer from). Roles marked `low` confidence come from imports alone: confirm them.',
            inputSchema: {
                root: rootArg,
                section: z.enum(FACTS_SECTIONS as [string, ...string[]]).optional().describe('The section to return; omit for the summary'),
                focus: z.string().optional().describe('Only this repository-relative folder')
            }
        }, async ({ root, section, focus }) => {
            const review = await resolveReview(undefined, root ? realPath(root) : undefined);
            const workspace = root ? realPath(root) : review && (!review.bundle || review.bundle.code) ? this.codeRoot(review) : defaultRoot;
            if (!workspace) {
                return fail('No repository: pass `root` (absolute path).');
            }
            const facts = await this.facts.get(workspace, focus);
            return { content: [{ type: 'text', text: renderFacts(facts, section as Parameters<typeof renderFacts>[1]) }] };
        });

        server.registerTool('write_guide', {
            description: 'Write one chapter of the repository guide (/co-review:understand) on a review prepared with open_review({ explain: true, '
                + 'open: false }). Co-Review checks it against the facts (repo_facts) and the code and takes it only when there is no problem; '
                + 'otherwise it lists every problem by path: fix them all and send the chapter again. Send "land" first (it pins the guide '
                + 'to the facts\' commit), then "works", "patterns" and "change", one per call, so a problem is caught before the next '
                + 'chapter builds on it. The review isn\'t shown until all four are accepted. Sending a chapter again replaces it. '
                + 'Facts are named by key: entry points `entry:<kind>:<name>` (or `via:<callee>` for all registrations made with it, '
                + '`agent:<name>` for one the facts missed), naming rules `casing:<kind>` and `rule:<folder>:<kind>-<position>:<word>`, '
                + 'repeated shapes `siblings:<parent>` and `registration:<via>`, recipes `recipe:<adds>`. A claim tagged verified needs '
                + 'refs that resolve (the file, its symbol, an exact quote) and, for "A imports B", an `edge` that is a real import; '
                + 'when you can\'t give them, tag it inferred and say from what. Co-Review draws the guide on the overview page; a comment on '
                + 'it comes with `claim` (the id of the claim it is on, and its `chapter`) or `check` (the chapter whose check the reader answered).',
            inputSchema: {
                reviewId: reviewArg,
                root: rootArg,
                chapter: GuideChapter
            }
        }, async ({ reviewId, root, chapter }) => {
            const review = await resolveReview(reviewId, root ? realPath(root) : undefined);
            if (!review) {
                return fail('No review. Prepare one first: open_review({ title: "Repository guide", explain: true, open: false }).');
            }
            if (review.bundle && !review.bundle.code) {
                return fail('A guide is written on a repository review, not on a review directory.');
            }
            const workspace = root ? realPath(root) : this.codeRoot(review);
            const result = await this.guides.write(review.id, workspace, chapter);
            const next = !result.accepted
                ? 'Fix every problem and send the chapter again.'
                : result.missing.length
                    ? `Send chapter "${result.missing[0]}" next.`
                    : `The guide is complete. Show it: open_review({ reviewId: "${review.id}" }).`;
            return json({ ...result, next });
        });

        server.registerTool('get_review', {
            description: 'Non-blocking snapshot: the latest verdict, open comments (the submitted batch), all threads with location and messages, '
                + 'and `coverage` (repository reviews): source files the reviewer is done with, overall and per area (`viewed` counts those viewed '
                + 'or marked "don\'t care"; `skipped` the "don\'t care" ones, not read), or `files` (change reviews): the paths viewed and skipped.',
            inputSchema: { reviewId: reviewArg, root: rootArg }
        }, async ({ reviewId, root }) => {
            const found = await resolveReview(reviewId, root ? realPath(root) : undefined);
            if (!found) {
                return fail('No review found.');
            }
            await this.tracker.resolve(found.id);
            const review = (await this.store.get(found.id)) ?? found;
            // Which parts of the repository the reviewer has looked at, so the agent can point at what's left.
            const coverage = review.bundle ? undefined : await this.index.coverage(FileUri.fsPath(review.workspaceRoot), review.viewed, review.skipped).catch(() => undefined);
            // A change review's files the reviewer read, and those they marked "don't care" (not read).
            const files = review.bundle ? { viewed: Object.keys(review.viewed ?? {}), skipped: Object.keys(review.skipped ?? {}) } : undefined;
            return json({ ...this.batch(review), coverage, files, threads: review.threads.map(t => this.describe(review, t)) });
        });

        return server;
    }

    /** Why an add_findings finding (after its quote, if any, is placed) can't be added, so none of the batch is. */
    protected unplaceable(finding: { anchor?: unknown; target?: string; path?: string }, root: string): string | undefined {
        if (finding.anchor) {
            return finding.target?.startsWith('doc:') && !/\.(md|markdown)$/i.test(finding.target)
                ? 'only Markdown pages take a doc: target; comment on other files with path and line.' : undefined;
        }
        if (!finding.path) {
            return 'each finding needs either `anchor` (with `target`) or `path`.';
        }
        const file = path.resolve(root, finding.path);
        return file !== root && !file.startsWith(root + path.sep) ? `outside the repository (${root}).` : undefined;
    }

    /** Submissions a session taking up `review` doesn't return: all but a round no agent has picked up yet. */
    protected submitsHandled(review: Review): number {
        return (review.verdict?.count ?? 0) - (review.verdict?.toAgent === 'waiting' ? 1 : 0);
    }

    /**
     * Waits for the reviewer's next move in `initial`: threads waiting for this agent, or a Submit not yet returned to
     * this session (comments first: the submitted batch then has the answers in it). Every call that waits goes through
     * here, so none of them can miss what the others would return.
     */
    protected async awaitReviewer(session: Session, initial: Review | undefined, timeoutMs: number, signal: AbortSignal): Promise<ToolResult> {
        if (!initial) {
            return fail('No review. Call open_review first.');
        }
        const agent = this.agentOf(session);
        const stopListening = this.presence.listen(initial.id);
        // Listening before each read, so a change written while it is read is not slept through.
        const changes = this.watchChanges(initial.id);
        try {
            const deadline = Date.now() + timeoutMs;
            for (;;) {
                await this.tracker.resolve(initial.id);
                const review = await this.store.get(initial.id);
                if (!review) {
                    return fail(`Review ${initial.id} was deleted.`);
                }
                if (!session.consumedSubmit.has(review.id)) {
                    session.consumedSubmit.set(review.id, this.submitsHandled(review));
                }
                const submitted = !!review.verdict && review.verdict.count > session.consumedSubmit.get(review.id)!;
                const waiting = this.waitingThreads(review, agent, session);
                if (submitted && !waiting.length) {
                    session.consumedSubmit.set(review.id, review.verdict!.count);
                    if (review.verdict!.toAgent === 'waiting') {
                        await this.store.verdictDelivered(review.id, review.verdict!.count);
                    }
                    const settled = await this.settleGitHubPost(review, signal);
                    // Submitted: this agent has the review, and a window it showed can close (after the GitHub post).
                    if (session.transport.sessionId) {
                        const verb = settled.verdict!.decision === 'approve' ? 'approved' : 'submitted';
                        const posted = this.githubState(settled).github as { status?: string } | undefined;
                        this.windows.done(session.transport.sessionId,
                            `You ${verb} the review${posted?.status === 'posted' ? ' and posted it to GitHub' : ''}, and ${agent.name} has it.`, review.id);
                    }
                    return json({ ...this.batch(settled), hint: 'The reviewer submitted: act on the decision and the open comments.' });
                }
                if (waiting.length) {
                    // All marked delivered before any write: each write wakes the channel, which must not push them too.
                    for (const thread of waiting) {
                        session.delivered.add(thread.messages[thread.messages.length - 1].id);
                    }
                    for (const thread of waiting) {
                        // A choice is the answer to the agent's own question: handed over, nothing to reply to.
                        const choice = thread.messages[thread.messages.length - 1].choice !== undefined;
                        if (!choice) {
                            session.working.set(thread.id, review.id);
                        }
                        await this.store.setAgentState(review.id, thread.id, choice ? 'idle' : 'working');
                    }
                    return json(this.commentBatch(review, waiting));
                }
                // Told once per session: every agent on the review hears it, also a new session after a restart.
                if (review.closed && session.toldClosed !== review.closed.at) {
                    session.toldClosed = review.closed.at;
                    return json(this.closedNotice(review));
                }
                if (Date.now() >= deadline || signal.aborted) {
                    return json({ status: 'pending', hint: 'Nothing from the reviewer yet. Call it again to keep waiting.' });
                }
                await changes.next(deadline - Date.now(), signal);
            }
        } finally {
            changes.dispose();
            stopListening();
        }
    }

    /**
     * Claude Code channels: pushes the reviewer's questions and submissions into the agent's session as they happen,
     * so it answers without polling. Only for Claude Code clients; a session not started with channels ignores the
     * notifications. Pushed questions are not marked delivered, so await_reviewer still returns them in that case.
     */
    protected startChannel(session: Session, opened: Review, agent: Participant): void {
        session.channel?.dispose();
        if (!/claude/i.test(session.server.server.getClientVersion()?.name ?? '')) {
            return;
        }
        const pushed = new Set<string>();
        let submits = opened.verdict?.count ?? 0;
        let toldClosed: number | undefined;
        const notify = (content: string, meta: Record<string, string>) =>
            session.server.server.notification({ method: 'notifications/claude/channel', params: { content, meta } });
        const push = async () => {
            const review = await this.store.get(opened.id);
            if (!review) {
                return;
            }
            for (const thread of this.waitingThreads(review, agent, session)) {
                const last = thread.messages[thread.messages.length - 1];
                if (!pushed.has(last.id)) {
                    pushed.add(last.id);
                    await notify(this.channelText(review, thread), { review_id: review.id, thread_id: threadRef(thread), event: 'comment' });
                }
            }
            if (review.closed && review.closed.at !== toldClosed) {
                toldClosed = review.closed.at;
                await notify('The reviewer closed the review window. Call await_reviewer (it returns at once) for what to do.', { review_id: review.id, event: 'closed' });
            }
            const verdict = review.verdict;
            if (verdict && verdict.count > submits) {
                submits = verdict.count;
                await notify(`The reviewer submitted round ${verdict.count}: ${verdict.decision}${verdict.summary ? ` — "${verdict.summary}"` : ''}. `
                    + 'Call await_reviewer (it returns immediately) for the open comments and accepted suggestions.', { review_id: review.id, event: 'submitted' });
            }
        };
        const run = () => push().catch(error => console.error('[co-review] channel push failed', error));
        const listener = this.store.onDidChange(change => change.kind === 'changed' && change.review.id === opened.id && run());
        session.channel = listener;
        run();
    }

    /** A thread as a channel message: where it is, the code, and the conversation. */
    protected channelText(review: Review, thread: ReviewThread): string {
        const t = this.describe(review, thread) as { location: { path?: string; startLine?: number; endLine?: number; symbol?: string }; code?: string;
            messages: { author: string; body: string }[] };
        const l = t.location;
        const where = l.path ? `${l.path}${l.startLine ? `:${l.startLine}${l.endLine && l.endLine !== l.startLine ? `-${l.endLine}` : ''}` : ''}` : 'the repository';
        return [
            `#${thread.number} on ${where}${l.symbol ? ` (${l.symbol})` : ''}${thread.intent === 'question' ? ', a question for you' : ''}`,
            t.code ? t.code.split('\n').map(line => `> ${line}`).join('\n') : '',
            ...t.messages.map(m => `${m.author}: ${m.body}`),
            `Answer with reply({ threadId: "${threadRef(thread)}" }). ${ANSWER_STYLE_SHORT}`
        ].filter(Boolean).join('\n\n');
    }

    /**
     * Unresolved threads whose latest message is from the reviewer and addressed to this agent. Proposed findings
     * count: the reviewer often asks about a finding before accepting or dismissing it.
     */
    /**
     * The threads to hand this agent: the reviewer's latest message is for it (see waitsForAgent), not yet handed to
     * this session, and not already taken (`idle`: e.g. a choice ask_reviewer returned). A thread another session took
     * (`working`) is handed again: that session may be gone, and a repeat beats a question nobody answers.
     */
    protected waitingThreads(review: Review, agent: Participant, session: Session): ReviewThread[] {
        return review.threads.filter(thread => waitsForAgent(review, thread, agent.id) && thread.agentState !== 'idle'
            && !session.delivered.has(thread.messages[thread.messages.length - 1].id));
    }

    /**
     * `git diff <range>` in `repo`, as plain text (no pager, colours or external diff tools); undefined if git fails.
     * For "HEAD" (the uncommitted work) new, untracked files are included too, without touching the index.
     */
    protected async gitDiff(repo: string, range: string): Promise<string | undefined> {
        if (range.startsWith('-') || !/^[\w./~^@{}-]+$/.test(range)) {
            return undefined;
        }
        const git = (args: string[], okCodes = [0]) => new Promise<string | undefined>(resolve =>
            execFile('git', ['-C', repo, '--no-pager', ...args], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
                resolve(!error || okCodes.includes(Number((error as { code?: number }).code)) ? stdout : undefined)));
        const tracked = await git(['diff', '--no-color', '--no-ext-diff', range, '--']);
        if (tracked === undefined || range !== 'HEAD') {
            return tracked;
        }
        const untracked = (await git(['ls-files', '--others', '--exclude-standard', '-z']))?.split('\0').filter(Boolean) ?? [];
        // `diff --no-index` exits 1 when the files differ, which they always do here.
        const added = await Promise.all(untracked.map(file => git(['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', file], [0, 1])));
        return tracked + added.filter(Boolean).join('');
    }

    /**
     * The code folder of a review of patches an agent wrote (see CodeFolders), when `repo` is the git repository they
     * are about (a file they change is there): a PR.md's `base...branch` when both are known to git, else what the
     * repository has checked out. Undefined when there is no such repository.
     */
    protected async codeOfPatches(review: Review, repo: string | undefined, dir: string, patches: string[]): Promise<string | undefined> {
        if (!repo) {
            return undefined;
        }
        const git = (args: string[]) => new Promise<string | undefined>(resolve =>
            execFile('git', ['-C', repo, ...args], (error, stdout) => resolve(error ? undefined : String(stdout).trim())));
        const top = await git(['rev-parse', '--show-toplevel']);
        if (!top) {
            return undefined;
        }
        const files = (await Promise.all(patches.map(async p => parsePatch(await fs.readFile(p, 'utf8'))))).flat();
        const about = await Promise.all(files.map(f => fs.stat(path.join(top, f.tag === 'new file' ? path.dirname(f.path) : f.path)).then(() => f.tag !== 'new file' || path.dirname(f.path) !== '.', () => false)));
        if (!about.some(Boolean)) {
            return undefined;
        }
        const meta = await fs.readFile(path.join(dir, 'PR.md'), 'utf8').then(parsePatchMeta, () => undefined);
        const known = async (ref: string | undefined) => !!ref && /^[\w./-]+$/.test(ref) && !ref.startsWith('-') && !!await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
        const range = meta?.branch && await known(meta.branch) ? `${await known(meta.base) ? meta.base : 'HEAD'}...${meta.branch}` : 'HEAD';
        return this.codes.prepare(review, top, range, files.map(f => f.path));
    }

    protected root(review: Review): string {
        return review.bundle?.dir ?? FileUri.fsPath(review.workspaceRoot);
    }

    /** Where a review's code is: a change review's code folder, else its repository (or review directory). */
    protected codeRoot(review: Review): string {
        return review.bundle?.code ?? FileUri.fsPath(review.workspaceRoot);
    }

    /** The folder a review's window shows: its code when it has some, else its review directory or repository. */
    protected windowRoot(review: Review): string {
        return review.bundle?.code ?? this.root(review);
    }

    /** The document's design-format check, so the agent learns about departures in the loop. */
    protected formatOf(docFile: string | undefined): { format?: DocumentFormat & { next?: string } } {
        if (!docFile) {
            return {};
        }
        try {
            const format = documentFormat(require('fs').readFileSync(docFile, 'utf8'), path.basename(docFile));
            if (!format.declared && format.mode === 'design') {
                format.warnings.push('Looks like a design document: add frontmatter `co-review: design` to declare (and check) the structure.');
            }
            return format.warnings.length
                ? { format: { ...format, next: 'Fix each warning in the document and call open_review({ dir, open: false }) again; when there are none, show it with open_review({ reviewId }).' } }
                : { format };
        } catch {
            return {};
        }
    }

    /** The submitted (await_reviewer) / get_review batch. */
    protected batch(review: Review): Record<string, unknown> {
        const open = review.threads.filter(t => t.status === 'open');
        const docFile = review.bundle ? this.bundles.documentOf(review.bundle.dir) : undefined;
        return {
            status: review.verdict ? 'submitted' : 'no-submit',
            reviewId: review.id,
            decision: review.verdict?.decision,
            summary: review.verdict?.summary,
            submittedAt: review.verdict && new Date(review.verdict.submittedAt).toISOString(),
            round: review.verdict?.count ?? 0,
            doc: { slug: docFile ? path.basename(docFile) : '', version: review.bundle?.docVersion ?? 1, ...this.formatOf(docFile) },
            comments: open.map(t => commentOf(t, this.root(review), { ...guideSpot(review, t) }, this.codeRoot(review))),
            acceptedSuggestions: acceptedSuggestions(review),
            openCount: open.length,
            proposedCount: review.threads.filter(t => t.status === 'proposed').length,
            ...this.githubState(review)
        };
    }

    /**
     * Whether this round is on its GitHub pull request, for a pull request's review: the reviewer posts it themselves with
     * **Also post to GitHub** (Co-Review posts it right after the Submit), so the agent must not say it isn't or offer to.
     */
    protected githubState(review: Review): Record<string, unknown> {
        const round = review.verdict?.count ?? 0;
        const posted = review.bundle?.github;
        if (posted && posted.round === round && round) {
            return { github: { status: 'posted', url: posted.url }, githubNote: `The reviewer posted this round to GitHub (${posted.url}): don't post it or offer to.` };
        }
        if (review.verdict?.github === 'posting') {
            return { github: { status: 'posting' }, githubNote: 'The reviewer is posting this round to GitHub (Co-Review posts it after the Submit): don\'t post it or offer to.' };
        }
        if (review.verdict?.github === 'failed') {
            return { github: { status: 'failed' }, githubNote: 'The reviewer chose to post this round to GitHub, but posting failed: tell them, and offer post_review_to_github.' };
        }
        const pr = review.bundle?.dir && fsSync.existsSync(path.join(review.bundle.dir, 'PR.md'));
        return pr && round ? { github: { status: 'not-posted', ...posted ? { lastPostedRound: posted.round, url: posted.url } : {} } } : {};
    }

    /** The await_reviewer comment batch, plus the threads to answer with full context. */
    protected commentBatch(review: Review, waiting: ReviewThread[]): Record<string, unknown> {
        // Proposed findings are part of the conversation too (the reviewer asks before accepting or dismissing).
        const unresolved = review.threads.filter(t => t.status !== 'resolved');
        const needs = (t: ReviewThread) => t.messages[t.messages.length - 1]?.author.kind === 'human';
        return {
            status: 'comment',
            reviewId: review.id,
            comments: unresolved.map(t => commentOf(t, this.root(review), { lastRole: t.messages[t.messages.length - 1]?.author.kind, needsReply: needs(t), ...guideSpot(review, t) }, this.codeRoot(review))),
            openCount: unresolved.filter(t => t.status === 'open').length,
            needsReply: unresolved.filter(needs).length,
            threads: waiting.map(t => this.describe(review, t)),
            hint: 'reply(threadId, body) to answer (edit the reviewed files on disk if needed — the view live-reloads), then wait again with the same call.',
            howToAnswer: ANSWER_STYLE_SHORT
        };
    }

    protected describe(review: Review, thread: ReviewThread): object {
        const location = thread.location;
        // Pages of a review directory relative to it; code relative to the code folder.
        const root = location.kind === 'document' || location.kind === 'patch' ? this.root(review) : this.codeRoot(review);
        return {
            threadId: thread.id,
            id: threadRef(thread),
            number: thread.number,
            status: thread.status,
            intent: thread.intent,
            severity: thread.severity,
            labels: thread.labels,
            anchor: location.docAnchor ?? location.patchAnchor,
            // On the repository guide: the claim it is about (send its chapter again to correct it), or a chapter's check.
            ...guideSpot(review, thread),
            location: {
                kind: location.kind,
                path: location.patchAnchor?.path ?? (location.uri ? path.relative(root, FileUri.fsPath(location.uri)) : undefined),
                startLine: location.range ? location.range.start.line + 1 : location.patchAnchor?.line ?? location.patchAnchor?.startLine,
                endLine: location.range ? location.range.end.line + 1 : location.patchAnchor?.line ?? location.patchAnchor?.endLine,
                symbol: location.symbol
            },
            code: location.kind !== 'repository' ? location.anchor?.text : undefined,
            // What happened to the commented code: active, modified (quoted as it was in `original`), removed, ambiguous.
            ...thread.location.tracked ? {
                anchorStatus: thread.location.tracked.status,
                ...thread.location.tracked.status === 'modified' ? { original: thread.location.tracked.original } : {},
                ...thread.location.tracked.status === 'ambiguous' ? { candidates: thread.location.tracked.candidates?.length } : {}
            } : {},
            messages: thread.messages.filter(m => m.body.trim()).map(m => ({ author: m.author.name, role: m.author.kind, body: m.body }))
        };
    }

    /** A file or folder of the repository (`.` or `/`: the repository itself). */
    protected async pathLocation(review: Review, relative: string): Promise<CodeLocation> {
        const root = this.codeRoot(review);
        const file = path.resolve(root, relative);
        if (file === root) {
            return { kind: 'repository' };
        }
        const stat = await fs.stat(file).catch(() => undefined);
        return { kind: stat?.isDirectory() ? 'directory' : 'file', uri: FileUri.create(file).toString() };
    }

    /**
     * Places a finding on the lines its `code` quotes: sets `line`/`endLine` (repository code) or the anchor's lines (a
     * patch page). Returns why it can't, without changing the finding.
     */
    protected async placeQuote(review: Review, dir: string, finding: QuotedFinding): Promise<string | undefined> {
        const code = finding.code ?? '';
        const near = finding.anchor?.line ?? finding.anchor?.startLine ?? finding.line;
        if (finding.anchor) {
            if (!finding.target?.startsWith('patch:')) {
                return '`code` places findings on code; a Markdown page takes anchor {type: "text", exact}.';
            }
            if (typeof finding.anchor.path !== 'string') {
                return 'a quote on a patch page needs anchor.path, the file it is in.';
            }
            const patch = await fs.readFile(patchFile(dir, finding.target.slice('patch:'.length)), 'utf8').catch(() => undefined);
            const file = patch === undefined ? undefined : parsePatch(patch).find(f => f.path === finding.anchor!.path);
            if (!file) {
                return patch === undefined ? `there is no patch ${finding.target}.` : `${finding.anchor.path} isn't in ${finding.target}.`;
            }
            const side = finding.anchor.side === 'old' ? 'old' : 'new';
            const result = locateInPatch(file, code, side, near);
            if ('error' in result) {
                return result.error;
            }
            const { start, end } = result.found;
            const { line, startLine, endLine, ...rest } = finding.anchor;
            finding.anchor = start === end
                ? { ...rest, type: 'code-line', line: start, side, source: code }
                : { ...rest, type: 'code-range', startLine: start, endLine: end, side, source: code };
            return undefined;
        }
        if (!finding.path) {
            return 'a quote needs `path`, the file it is in.';
        }
        const root = this.codeRoot(review);
        const file = path.resolve(root, finding.path);
        if (!file.startsWith(root + path.sep)) {
            return `${finding.path} is outside the repository (${root}).`;
        }
        const text = await fs.readFile(file, 'utf8').catch(() => undefined);
        if (text === undefined) {
            return `${finding.path} isn't a file of the repository.`;
        }
        const result = locateInText(text, code, near, finding.path);
        if ('error' in result) {
            return result.error;
        }
        finding.line = result.found.start;
        finding.endLine = result.found.end;
        return undefined;
    }

    /** Builds a semantic location (range, anchor, Tree-sitter tokens, symbol) from path + lines. */
    protected async locationFor(review: Review, relative: string, line: number, endLine?: number): Promise<CodeLocation> {
        const root = this.codeRoot(review);
        const file = path.resolve(root, relative);
        const uri = FileUri.create(file).toString();
        const text = await fs.readFile(file, 'utf8').catch(() => undefined);
        if (text === undefined) {
            return { kind: 'file', uri };
        }
        const lines = text.split('\n');
        const start = Math.min(Math.max(line, 1), lines.length) - 1;
        const end = Math.min(Math.max(endLine ?? line, line), lines.length) - 1;
        const range = { start: { line: start, character: 0 }, end: { line: end, character: lines[end].length } };
        const languageId = LANGUAGE_BY_EXTENSION[path.extname(file)];
        const syntax = languageId ? await this.syntax.captureAnchor(languageId, text, range).catch(() => undefined) : undefined;
        const symbols = languageId ? await this.syntax.getSymbols(languageId, text).catch(() => []) : [];
        return {
            kind: start === end ? 'line' : 'range',
            uri,
            range,
            symbol: this.enclosingSymbol(symbols, start),
            anchor: { text: lines.slice(start, end + 1).join('\n'), before: lines[start - 1], after: lines[end + 1], syntax }
        };
    }

    protected enclosingSymbol(symbols: SyntaxSymbol[], line: number, parents: string[] = []): string | undefined {
        for (const symbol of symbols) {
            if (symbol.range.start.line <= line && line <= symbol.range.end.line) {
                const path = [...parents, symbol.name];
                return this.enclosingSymbol(symbol.children, line, path) ?? path.join('.');
            }
        }
        return undefined;
    }

    /**
     * The reviewer's GitHub post of a round runs right after its Submit: waits (a minute at most) for how it went, so
     * the agent is told it was posted (or failed) rather than that it is being posted.
     */
    protected async settleGitHubPost(review: Review, signal: AbortSignal): Promise<Review> {
        const deadline = Date.now() + 60_000;
        const posting = (r: Review) => r.verdict?.github === 'posting' && r.bundle?.github?.round !== r.verdict.count;
        if (!posting(review)) {
            return review;
        }
        const changes = this.watchChanges(review.id);
        try {
            review = await this.store.get(review.id) ?? review;
            while (posting(review) && Date.now() < deadline && !signal.aborted) {
                await changes.next(deadline - Date.now(), signal);
                review = await this.store.get(review.id) ?? review;
            }
            return review;
        } finally {
            changes.dispose();
        }
    }

    /**
     * Changes to a review from now on: `next` resolves at the first one since the previous `next` (at once if one came
     * already), at the timeout, or when `signal` aborts.
     */
    protected watchChanges(reviewId: string): { next(timeoutMs: number, signal: AbortSignal): Promise<void>; dispose(): void } {
        let changed = false;
        let wake: (() => void) | undefined;
        const listener = this.store.onDidChange(change => {
            if (change.kind === 'changed' && change.review.id === reviewId) {
                changed = true;
                wake?.();
            }
        });
        return {
            next: (timeoutMs, signal) => new Promise<void>(resolve => {
                const done = () => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', done);
                    wake = undefined;
                    changed = false;
                    resolve();
                };
                const timer = setTimeout(done, Math.max(0, timeoutMs));
                signal.addEventListener('abort', done);
                wake = done;
                if (changed || signal.aborted) {
                    done();
                }
            }),
            dispose: () => listener.dispose()
        };
    }
}
