import { inject, injectable } from '@theia/core/shared/inversify';
import { promises as fs } from 'fs';
import * as path from 'path';
import { locateInText } from '../common/code-quote';
import { CHAPTERS, ChapterName, Guide, GuideChapter, GuideDraft, GUIDE_VERSION } from '../common/guide-model';
import { Review } from '../common/review-model';
import { checkChapter, claimsOf, GuideResolver } from './guide-check';
import { importResolver, RepoFacts } from './repo-facts';
import { FileEntry, RepoIndex } from './repo-index';
import { ReviewStore } from './review-store';

/**
 * Takes the repository guide one chapter at a time (the write_guide tool): checks each against the facts and the code
 * (guide-check.ts), keeps the accepted ones as the review's draft, and once all four are in makes them the review's
 * guide and keeps a copy per commit outside the repository, for "since you last read this" later. The first chapter,
 * the lay of the land, pins the guide to the facts' commit; the others are taken only for that commit.
 */
@injectable()
export class GuideService {

    @inject(ReviewStore) protected readonly store: ReviewStore;
    @inject(RepoIndex) protected readonly index: RepoIndex;
    @inject(RepoFacts) protected readonly facts: RepoFacts;

    async write(reviewId: string, root: string, input: unknown): Promise<GuideWrite> {
        const review = await this.store.get(reviewId);
        if (!review) {
            throw new Error(`No review ${reviewId}.`);
        }
        const facts = await this.facts.get(root);
        const name = (input as { chapter?: unknown } | undefined)?.chapter as ChapterName | undefined;
        const current = draftOf(review);
        const pinned = current?.commit.sha === facts.commit.sha;
        const refuse = (problems: string[]): GuideWrite => ({ accepted: false, chapter: name, problems, ...progress(current) });
        if (name !== 'land' && CHAPTERS.includes(name!)) {
            if (!current) {
                return refuse(['Send chapter "land" first: it pins the guide to the commit the facts describe.']);
            }
            if (!pinned) {
                return refuse([`The repository moved to ${facts.commit.sha} since chapter "land" was written for ${current.commit.sha}: `
                    + 'send "land" again for the new commit, then the others.']);
            }
        }
        // A chapter "land" for another commit starts the guide again.
        const base: GuideDraft = current && pinned ? current : { commit: { sha: facts.commit.sha, date: facts.commit.date }, chapters: {} };
        const otherIds = Object.values(base.chapters)
            .filter(c => c.chapter !== name)
            .flatMap(c => claimsOf(c).map(found => found.claim.id));
        const resolver = await this.resolver(root);
        const { chapter, problems } = await checkChapter(input, facts, resolver, otherIds);
        if (!chapter || problems.length) {
            return refuse(problems);
        }
        const draft: GuideDraft = { commit: base.commit, chapters: { ...base.chapters, [chapter.chapter]: chapter } };
        const guide = complete(draft);
        if (guide) {
            await this.keep(review, guide);
            await this.store.setGuide(review.id, guide, undefined);
        } else {
            await this.store.setGuide(review.id, review.guide, draft);
        }
        return { accepted: true, chapter: chapter.chapter, problems: [], ...progress(draft) };
    }

    /** How the checker reaches the repository: its map (definitions, imports) and the files on disk. */
    async resolver(root: string): Promise<GuideResolver> {
        const map = await this.index.get(root);
        const goMod = await fs.readFile(path.join(root, 'go.mod'), 'utf8').catch(() => undefined);
        return codeResolver(root, map.files, goMod === undefined ? {} : { 'go.mod': goMod });
    }

    /** Every accepted guide is kept, one per commit, next to the review state. */
    protected async keep(review: Review, guide: Guide): Promise<void> {
        const dir = path.join(this.store.workspaceDir(review.workspaceRoot), 'guides');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, `${guide.commit.sha}.json`), JSON.stringify(guide, undefined, 1));
    }
}

export interface GuideWrite {
    accepted: boolean;
    chapter?: ChapterName;
    problems: string[];
    /** The chapters accepted so far for the guide's commit, and those still to send. */
    done: ChapterName[];
    missing: ChapterName[];
}

/** The chapters the review holds now: the draft, or the finished guide's (a chapter sent again replaces its own). */
function draftOf(review: Review): GuideDraft | undefined {
    if (review.guideDraft) {
        return review.guideDraft;
    }
    const guide = review.guide;
    return guide && guide.version === GUIDE_VERSION
        ? { commit: guide.commit, chapters: { land: guide.land, works: guide.works, patterns: guide.patterns, change: guide.change } }
        : undefined;
}

function progress(draft: GuideDraft | undefined): { done: ChapterName[]; missing: ChapterName[] } {
    const done = CHAPTERS.filter(c => draft?.chapters[c]);
    return { done, missing: CHAPTERS.filter(c => !done.includes(c)) };
}

function complete(draft: GuideDraft): Guide | undefined {
    const { land, works, patterns, change } = draft.chapters as Record<ChapterName, GuideChapter | undefined>;
    return land?.chapter === 'land' && works?.chapter === 'works' && patterns?.chapter === 'patterns' && change?.chapter === 'change'
        ? { version: GUIDE_VERSION, commit: draft.commit, land, works, patterns, change }
        : undefined;
}

/** A guide that isn't finished: chapters are in, but not all four, so the review isn't shown yet. */
export function guideUnfinished(review: Review): ChapterName[] | undefined {
    const draft = review.guideDraft;
    return draft ? CHAPTERS.filter(c => !draft.chapters[c]) : undefined;
}

/**
 * The checker's view of a repository: definitions and imports from the repository map, everything else from the files
 * themselves (the map holds only source files; a manifest or a CI file is still a reference). Paths stay inside `root`.
 */
export function codeResolver(root: string, files: Record<string, FileEntry>, manifests: Record<string, string>): GuideResolver {
    const inside = (rel: string): string | undefined => {
        const file = path.resolve(root, rel);
        return file === root || file.startsWith(root + path.sep) ? file : undefined;
    };
    const clean = (rel: string) => path.posix.normalize(rel.replace(/^\.\//, '')).replace(/\/$/, '');
    const imports = importResolver(files, manifests);
    return {
        exists: async rel => {
            const file = inside(rel);
            return !!file && await fs.stat(file).then(() => true, () => false);
        },
        symbol: async (rel, symbol) => {
            const [name, member] = symbol.split('.', 2);
            return (files[clean(rel)]?.symbols ?? []).some(([n, members]) => n === name && (!member || members.includes(member)));
        },
        quote: async (rel, code, line) => {
            const file = inside(rel);
            const text = file ? await fs.readFile(file, 'utf8').catch(() => undefined) : undefined;
            if (text === undefined) {
                return `${rel} can't be read`;
            }
            const found = locateInText(text, code, line, rel);
            return 'error' in found ? found.error : undefined;
        },
        edge: async (from, to) => {
            const source = clean(from);
            const target = clean(to);
            return (files[source]?.imports ?? []).some(spec => {
                const found = imports(source, spec).target;
                // A Go import names the package's folder: any file directly in it.
                return found === target || (!!found && path.posix.dirname(target) === found);
            });
        }
    };
}
