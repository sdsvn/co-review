import { FileUri } from '@theia/core/lib/common/file-uri';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { promises as fs } from 'fs';
import * as path from 'path';
import { DocAnchor, isOverviewPage, Review, ReviewThread } from '../common/review-model';
import { changedLines, isRoutineFile, parsePatch, parsePatchMeta, PatchFile, PatchMeta, PatchRow } from '../common/patch';
import { BlastRadius, blastRadius, buildGraph, GraphNode } from './graphify';
import { BundleService } from './bundle-service';
import { renderGuide } from './guide-page';
import { RepoIndex } from './repo-index';
import { ReviewStore } from './review-store';

const STATUS: Record<string, string> = { proposed: 'proposed — accept or dismiss it', open: 'open', resolved: 'resolved' };

/** Where a thread is, as a link the rendered page opens (code at a line, a file, a folder or the repository). */
function where(thread: ReviewThread, root: string): { label: string; href?: string } {
    const l = thread.location;
    if (l.patchAnchor) {
        const a = l.patchAnchor;
        const line = a.line ?? a.startLine;
        return { label: `${a.path ?? path.basename(l.uri ? FileUri.fsPath(l.uri) : 'patch')}${line ? `:${line}` : ''}` };
    }
    if (l.docAnchor) {
        return { label: `the document, ${DocAnchor.describe(l.docAnchor)}` };
    }
    const file = l.uri?.startsWith('file:') ? path.relative(root, FileUri.fsPath(l.uri)).split(path.sep).join('/') : undefined;
    if (!file || file.startsWith('..')) {
        return { label: 'the repository' };
    }
    const line = l.range ? l.range.start.line + 1 : undefined;
    const end = l.range && l.range.end.line + 1 !== line ? l.range.end.line + 1 : undefined;
    const label = `${file}${line ? `:${line}${end ? `-${end}` : ''}` : ''}`;
    return { label, href: label };
}

/** `code` as a fenced block, its fence longer than any run of backticks in it (so nothing in it can close the block). */
function fence(code: string): string {
    const lines = code.replace(/\s+$/, '').split('\n');
    const shown = lines.length > 12 ? [...lines.slice(0, 12), `… ${lines.length - 12} more lines`] : lines;
    const longest = Math.max(2, ...(shown.join('\n').match(/`+/g) ?? []).map(run => run.length));
    const ticks = '`'.repeat(longest + 1);
    return `${ticks}\n${shown.join('\n')}\n${ticks}`;
}

/** A section written elsewhere, under this page's `##`: its title dropped, its headings one level down. */
function nest(markdown: string): string[] {
    // The fence that opened the current code block (CommonMark: closed by the same character, at least as long).
    let open: string | undefined;
    return markdown.replace(/^#\s+.*\n+/, '').split('\n').map(line => {
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (marker && !open) {
            open = marker;
            return line;
        }
        if (marker && open && marker[0] === open[0] && marker.length >= open.length && !line.trim().slice(marker.length).trim()) {
            open = undefined;
            return line;
        }
        return !open && /^#{1,5}\s/.test(line) ? `#${line}` : line;
    });
}

/** What goes on a review's overview page besides the review itself. */
export interface OverviewParts {
    /** The pull request, from the review directory's `PR.md`. */
    pr?: PatchMeta;
    /** The reviewed patches: name, and per file the lines added and removed. */
    patches: { name: string; files: { path: string; added: number; removed: number; rows?: PatchRow[] }[] }[];
    /** A repository review: the repository overview (where to start, the areas and how they connect). */
    repository?: string;
    /** A change review with a repository: its blast radius ('no graph': Graphify isn't installed or has no graph). */
    radius?: BlastRadius | 'no graph';
    /** The slow section (`repository` or `radius`) is still being built: the page is written again when it is. */
    building?: boolean;
}

/**
 * The change's files for the front page, as a tree: one line per folder with its totals, its files under it as
 * `path` +added −removed (the page draws them with a bar, their viewed state and comments, and opens their diff), and
 * generated, lock and version-only files on one line at the end, as they are rarely read.
 */
function changedFiles(files: { path: string; added: number; removed: number; rows?: PatchRow[] }[]): string[] {
    const rest = files.filter(isRoutineFile);
    const read = files.filter(f => !rest.includes(f));
    const folders = new Map<string, typeof files>();
    for (const file of read) {
        const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
        folders.set(dir, [...folders.get(dir) ?? [], file]);
    }
    const lines: string[] = [''];
    for (const [dir, list] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
        const added = list.reduce((n, f) => n + f.added, 0);
        const removed = list.reduce((n, f) => n + f.removed, 0);
        lines.push(`- **${dir ? `${dir}/` : '(root)'}** ${list.length} file${list.length === 1 ? '' : 's'} · +${added} −${removed}`);
        for (const file of list) {
            lines.push(`  - \`${file.path}\` +${file.added} −${file.removed}`);
        }
    }
    if (rest.length) {
        lines.push('', `Also changed, generated or version only (${rest.length}): ${rest.map(f => `\`${f.path}\``).join(', ')}.`);
    }
    return lines;
}

/** A definition as a link into the code (the window's folder is the code). */
function def(node: GraphNode): string {
    return `[\`${node.label.replace(/`/g, "'")}\`](${node.file}${node.line ? `:${node.line}` : ''})`;
}

/** The blast radius section: what the change touches, what depends on it, as lists and a chart. */
function radiusSection(radius: BlastRadius | 'no graph'): string[] {
    if (radius === 'no graph') {
        return ['', '## Blast radius', '', '_With [Graphify](https://graphify.net) installed, this lists what else the change affects: '
            + 'what calls, imports or implements the code it changes._'];
    }
    const lines = ['', '## Blast radius', ''];
    if (!radius.changed.length) {
        return [...lines, 'The repository\'s code graph has no definitions in the changed lines.'];
    }
    const files = new Set(radius.changed.map(n => n.file));
    lines.push(`The change touches ${radius.changed.length} definition${radius.changed.length === 1 ? '' : 's'} in ${files.size} file${files.size === 1 ? '' : 's'}.`);
    if (!radius.affected.length) {
        lines[lines.length - 1] += ' Nothing else in the repository\'s code graph calls, imports or implements them.';
        return lines;
    }
    const areas = new Map<string, typeof radius.affected>();
    for (const node of radius.affected) {
        areas.set(node.area ?? 'Other', [...areas.get(node.area ?? 'Other') ?? [], node]);
    }
    lines.push('', `**What else it affects** (${radius.affected.length} definitions, up to two steps away), by area:`, '');
    // The areas most affected first, each with a few of its definitions: the names say where to look, not everything.
    // Past six areas, the rest is one line of names and counts.
    const sorted = [...areas].sort(([, a], [, b]) => b.length - a.length);
    for (const [area, list] of sorted.slice(0, 6)) {
        const shown = [...list].sort((a, b) => a.hops - b.hops).slice(0, 3).map(def).join(', ');
        lines.push(`- **${area}** (${list.length}): ${shown}${list.length > 3 ? `, and ${list.length - 3} more` : ''}`);
    }
    if (sorted.length > 6) {
        lines.push(`- ${sorted.length - 6} more areas: ${sorted.slice(6).map(([area, list]) => `${area} (${list.length})`).join(', ')}`);
    }
    // A chart only while it can be read: past about a dozen nodes the lists above say it better.
    const shown = [...radius.changed, ...radius.affected];
    const ids = new Map(shown.map((n, i) => [n.id, `n${i}`]));
    const edges = radius.edges.filter(e => ids.has(e.from) && ids.has(e.to)).slice(0, 40);
    if (edges.length && shown.length <= 12) {
        lines.push('', '```mermaid', '%% id: blast-radius', 'flowchart LR');
        for (const node of shown) {
            const changed = radius.changed.includes(node);
            lines.push(`    ${ids.get(node.id)}["${node.label.replace(/"/g, "'")}"]${changed ? ':::changed' : ''}`);
        }
        for (const e of edges) {
            lines.push(`    ${ids.get(e.from)} --> ${ids.get(e.to)}`);
        }
        lines.push('    classDef changed stroke-width:3px', '```');
    }
    return lines;
}

/**
 * A review's front page, the first thing the reviewer reads, for every kind of review: the pull request, the agent's
 * overview of the change or repository (what it does, how it works as a Mermaid chart, what else it affects), the
 * change itself (files, lines), then every finding and comment grouped by area, each with its severity, status, a
 * link to the code, the code and the conversation so far, and for a repository review the repository's areas.
 */
export function overviewPage(review: Review, root: string, parts: OverviewParts): string {
    const threads = review.threads.filter(t => !(t.location.kind === 'document' && isOverviewPage(t.location.uri)));
    // A thread's area: its first label, else the file it is on in a patch, else its top-level folder.
    const areaOf = (t: ReviewThread) => t.labels?.[0] ?? t.location.patchAnchor?.path
        ?? (t.location.docAnchor ? 'The document' : where(t, root).label.includes('/') ? where(t, root).label.split('/')[0] : 'Repository');
    const areas = new Map<string, ReviewThread[]>();
    for (const thread of [...threads].sort((a, b) => a.number - b.number)) {
        areas.set(areaOf(thread), [...areas.get(areaOf(thread)) ?? [], thread]);
    }
    const agent = review.agent?.name;
    // The counts, the agent and what to do first are drawn above the page by the app (the briefing); the page says
    // only what that can't: a submitted round.
    const lines = [`# ${review.title}`];
    if (review.verdict) {
        lines.push('', `Round ${review.verdict.count} submitted: ${review.verdict.decision}.`);
    }

    if (parts.pr) {
        const pr = parts.pr;
        lines.push('', '## The pull request', '', [
            pr.url ? `[${pr.title ?? `#${pr.number ?? ''}`}](${pr.url})` : pr.title,
            pr.branch && pr.base ? `\`${pr.branch}\` into \`${pr.base}\`` : undefined,
            pr.commits ? `${pr.commits} commit${pr.commits === 1 ? '' : 's'}` : undefined
        ].filter(Boolean).join(' · '));
        if (pr.body.trim()) {
            lines.push('', ...nest(pr.body.trim()));
        }
    }

    // A repository guide (write_guide) is drawn by Co-Review in its fixed chapters, in place of the agent's overview.
    const guide = !review.bundle && review.guide ? review.guide : undefined;
    if (guide) {
        lines.push(...renderGuide(guide));
    } else {
        lines.push('', review.bundle && parts.patches.length ? '## What the change does' : '## Overview', '');
        lines.push(...review.overview?.trim()
            ? nest(review.overview.trim())
            : [`_${agent ?? 'The agent'} has not written an overview${agent ? '' : ' yet'}: `
                + 'what this does, how it works (a flow chart) and what else it affects._']);
    }

    for (const patch of parts.patches) {
        const added = patch.files.reduce((n, f) => n + f.added, 0);
        const removed = patch.files.reduce((n, f) => n + f.removed, 0);
        lines.push('', parts.patches.length > 1 ? `## The change: ${patch.name}` : '## The change', '',
            `${patch.files.length} file${patch.files.length === 1 ? '' : 's'}, +${added} −${removed}.`, ...changedFiles(patch.files));
    }

    if (parts.radius) {
        lines.push(...radiusSection(parts.radius));
    } else if (parts.building && review.bundle?.repo) {
        lines.push('', '## Blast radius', '', '_Co-Review is building the code graph of the repository (Graphify). '
            + 'What else the change affects appears here when it is ready._');
    }

    // A guide explains and holds no findings (ADR 0003): its page doesn't list an empty findings section.
    if (!guide || threads.length) {
        lines.push('', `## Findings and comments (${threads.length})`);
        if (!threads.length) {
            lines.push('', 'None yet.');
        }
    }
    for (const [area, list] of areas) {
        lines.push('', `### ${area} (${list.length})`);
        for (const thread of list) {
            const at = where(thread, root);
            // `#/thread/<n>` opens the thread where it is (the file, its diff or the patch page) and shows the comment.
            const href = thread.location.uri || thread.location.patchAnchor ? `#/thread/${thread.number}` : at.href;
            const first = thread.messages[0];
            lines.push('', `#### #${thread.number} ${first?.body.split('\n')[0].replace(/^#+\s*/, '').slice(0, 90) ?? ''}`, '');
            lines.push([
                thread.severity ? `**${thread.severity}**` : undefined,
                STATUS[thread.status] ?? thread.status,
                href ? `[${at.label}](${href})` : at.label,
                thread.location.symbol ? `\`${thread.location.symbol}\`` : undefined
            ].filter(Boolean).join(' · '));
            if (thread.location.anchor?.text?.trim()) {
                lines.push('', fence(thread.location.anchor.text));
            }
            // Quoted, so a message's own headings don't break the page's sections.
            for (const message of thread.messages.filter(m => m.body.trim())) {
                lines.push('', ...`**${message.author.name}:** ${message.body.trim()}`.split('\n').map(line => `> ${line}`));
            }
        }
    }

    // The guide's map is the repository section, checked against the facts; the index's own would repeat it.
    if (!guide && parts.repository) {
        lines.push('', '## The repository', '', ...nest(parts.repository));
    } else if (!guide && parts.building && !review.bundle) {
        lines.push('', '## The repository', '', '_Co-Review is indexing the repository. Where to start, the areas of the code and how '
            + 'they connect appear here when it is ready._');
    }
    return lines.join('\n') + '\n';
}

/** Writes review overview pages and keeps every written one up to date as its review changes. */
@injectable()
export class OverviewPages {

    @inject(ReviewStore) protected readonly store: ReviewStore;
    @inject(BundleService) protected readonly bundles: BundleService;
    @inject(RepoIndex) protected readonly index: RepoIndex;

    protected readonly timers = new Map<string, NodeJS.Timeout>();
    /** Repository sections by review: built when the page is opened, reused when the review changes (it is slow). */
    protected readonly repositories = new Map<string, string>();
    /** Blast radii by review, the same way. */
    protected readonly radii = new Map<string, BlastRadius | 'no graph'>();
    /**
     * The slow section being built, by review. Building it (a Graphify run, the Tree-sitter index of the repository)
     * takes seconds on a small repository and half a minute on a large one, so the page never waits for it: it is
     * written with what is cheap and written again when the section is ready.
     */
    protected readonly building = new Map<string, Promise<void>>();

    @postConstruct()
    protected init(): void {
        this.store.onDidChange(change => {
            if (change.kind === 'deleted') {
                clearTimeout(this.timers.get(change.reviewId));
                this.timers.delete(change.reviewId);
                this.repositories.delete(change.reviewId);
                this.radii.delete(change.reviewId);
                fs.rm(path.dirname(this.fileOf(change.workspaceRoot, change.reviewId)), { recursive: true, force: true }).catch(() => undefined);
            } else {
                // A page that was written (in this run or an earlier one) follows the review. Changes come in bursts
                // (an agent streaming a reply): write once per burst.
                const id = change.review.id;
                clearTimeout(this.timers.get(id));
                this.timers.set(id, setTimeout(() => {
                    this.timers.delete(id);
                    fs.access(this.fileOf(change.review.workspaceRoot, id))
                        .then(() => this.write(id, false), () => undefined)
                        .catch(e => console.error('[co-review] overview page failed', e));
                }, 500));
            }
        });
    }

    protected fileOf(workspaceRoot: string, reviewId: string): string {
        return path.join(this.store.workspaceDir(workspaceRoot), 'pages', reviewId, 'overview.md');
    }

    /**
     * Writes the review's overview page; returns its file URI. Undefined for a review directory without patches (a
     * design or a knowledge bundle): its document is its front page. `fresh`: rebuild the slow section (the
     * repository overview, or a change's blast radius) in the background; until it is ready the page shows the one
     * built before, or says it is being built.
     */
    async write(reviewId: string, fresh = true): Promise<string | undefined> {
        const review = await this.store.get(reviewId);
        const dir = review?.bundle?.dir;
        const patches = dir ? this.bundles.patchesOf(dir) : [];
        if (!review || (dir && !patches.length)) {
            return undefined;
        }
        const parts: OverviewParts = { patches: [] };
        if (dir) {
            const meta = await fs.readFile(path.join(dir, 'PR.md'), 'utf8').then(parsePatchMeta, () => undefined);
            parts.pr = meta && (meta.title || meta.url || meta.number) ? meta : undefined;
            const all: PatchFile[] = [];
            for (const file of patches) {
                const text = await fs.readFile(file, 'utf8').catch(() => '');
                const files = parsePatch(text);
                all.push(...files);
                parts.patches.push({ name: path.basename(file).replace(/\.(patch|diff)$/, ''), files });
            }
            const repo = review.bundle?.repo;
            if (repo) {
                // The graph is built or refreshed when the page is opened; rewrites after review changes reuse it.
                if (fresh || !this.radii.has(review.id)) {
                    this.build(review.id, () => this.radii.set(review.id, 'no graph'), async () => {
                        const state = await buildGraph(repo).catch(() => 'failed' as const);
                        const radius = state === 'built' ? await blastRadius(repo, changedLines(all)).catch(() => undefined) : undefined;
                        this.radii.set(review.id, radius ?? 'no graph');
                        // The Related files follow the graph, e.g. once Graphify built one the open didn't have.
                        const current = await this.store.get(review.id);
                        if (radius && current?.bundle && JSON.stringify(radius.files) !== JSON.stringify(current.bundle.related ?? [])) {
                            await this.store.setBundle(review.id, { ...current.bundle, related: radius.files });
                        }
                    });
                }
                parts.radius = this.radii.get(review.id);
            }
        } else {
            const root = FileUri.fsPath(review.workspaceRoot);
            if (fresh || !this.repositories.has(review.id)) {
                this.build(review.id, () => this.repositories.set(review.id, ''), async () => {
                    this.repositories.set(review.id, await this.index.overview(root, review.viewed, review.skipped));
                });
            }
            parts.repository = this.repositories.get(review.id) || undefined;
        }
        parts.building = this.building.has(review.id);
        const file = this.fileOf(review.workspaceRoot, review.id);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, overviewPage(review, dir ?? FileUri.fsPath(review.workspaceRoot), parts));
        return FileUri.create(file).toString();
    }

    /**
     * Builds a review's slow section in the background, one build per review at a time (a page opened again while
     * one runs waits for that one), then writes the page again so the section shows. The window opens meanwhile.
     * `fallback` settles the section when the build fails, so the page stops saying it is being built.
     */
    protected build(reviewId: string, fallback: () => void, section: () => Promise<void>): void {
        if (this.building.has(reviewId)) {
            return;
        }
        const done = section()
            .catch(e => {
                console.error('[co-review] overview section failed', e);
                fallback();
            })
            .finally(() => this.building.delete(reviewId))
            // A deleted review is not written again: write returns before writing when the store has no review.
            .then(() => this.write(reviewId, false))
            .then(() => undefined, e => console.error('[co-review] overview page failed', e));
        this.building.set(reviewId, done);
    }
}
