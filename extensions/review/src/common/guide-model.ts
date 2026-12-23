import { z } from 'zod';

/**
 * The repository guide (/co-review:understand) as a fixed structure: four chapters with set sections, each a list of
 * typed items whose sentences are claims. Co-Review checks each chapter against the repository facts before taking it
 * (node/guide-check.ts) and draws the guide itself, so a guide is only as loose as this schema lets it be. The design is
 * docs/proposals/understanding-engine.md; the chapters are ADR 0003's (the guide explains, it doesn't judge).
 */

/** Bumped when the shape of the guide changes; a stored guide of another version is not drawn. */
export const GUIDE_VERSION = 1;

/** Where a claim's evidence is: a file, optionally a symbol in it or lines quoted from it. */
export const GuideRef = z.object({
    path: z.string().describe('Repository-relative file'),
    symbol: z.string().optional().describe('A definition in the file, as the repository map names it: `UserStore` or `UserStore.create`'),
    quote: z.string().optional().describe('One or a few consecutive lines copied exactly from the file'),
    line: z.number().int().positive().optional().describe('Picks the quote when it is in the file more than once')
});
export type GuideRef = z.infer<typeof GuideRef>;

/**
 * One sentence about the repository and how sure it is. `verified`: read in the code, with references that resolve.
 * `inferred`: reasoned from code or history, saying from what. `unknown`: no evidence, so the sentence is a question
 * to the reader ("Why X? I found no record.").
 */
export const Claim = z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe('Stable id, unique in the guide (kebab-case): a comment on the claim comes back with it'),
    text: z.string().min(1).describe('One sentence, no line breaks'),
    tag: z.enum(['verified', 'inferred', 'unknown']),
    from: z.string().optional().describe('For inferred: what it is inferred from'),
    refs: z.array(GuideRef).optional().describe('The code it is about; at least one when verified'),
    edge: z.object({ from: z.string(), to: z.string() }).optional()
        .describe('For a structural claim ("A uses B"): the import it relies on, file `from` importing file `to`')
});
export type Claim = z.infer<typeof Claim>;

/** A short real excerpt from a file. */
export const Snippet = z.object({ path: z.string(), code: z.string().min(1) });
export type Snippet = z.infer<typeof Snippet>;

/** A fact the guide doesn't explain, and why: e.g. a naming rule that is only a coincidence of a few files. */
export const Dismissal = z.object({ fact: z.string().describe('The fact\'s key'), reason: z.string().min(1) });

/** A prediction the reader answers before reading on. The answer is kept for checking theirs and never drawn. */
export const Check = z.object({ question: z.string().min(1), answer: z.string().min(1) });

export const FOLDER_ROLES = ['core', 'infra', 'glue', 'tooling', 'tests', 'generated', 'vendored', 'unclear'] as const;

export const FolderNote = z.object({
    path: z.string().describe('A folder of the facts\' map, as it is there'),
    job: Claim.describe('Its job, in one line'),
    role: z.enum(FOLDER_ROLES),
    roleNote: Claim.optional().describe('Required when the role differs from the facts\' or the facts\' is low confidence: '
        + 'why it is this role, confirmed or corrected from the code'),
    keyFiles: z.array(z.string()).min(1)
});

export const LandChapter = z.object({
    chapter: z.literal('land'),
    commit: z.object({ sha: z.string(), date: z.string() }).describe('The facts\' commit: the guide is true as of it'),
    purpose: z.array(Claim).min(1).describe('What it does and for whom'),
    boundary: z.array(Claim).min(1).describe('What it does not do'),
    context: z.object({ diagram: z.string().describe('```mermaid C4Context, without the fence'), claims: z.array(Claim) }),
    containers: z.object({ diagram: z.string().describe('C4Container, without the fence'), claims: z.array(Claim) }).optional()
        .describe('When it builds more than one running part'),
    commands: z.array(z.object({ task: z.string().describe('build, run, test, deploy, …'), command: z.string(), source: GuideRef }))
        .min(1).describe('The actual commands, from the build files and CI'),
    map: z.array(FolderNote).min(1),
    ignore: z.array(z.string()).optional().describe('What the reader can ignore (generated, vendored)'),
    check: Check
});

export const WorksChapter = z.object({
    chapter: z.literal('works'),
    glossary: z.array(z.object({ term: z.string(), meaning: Claim })).min(1),
    cast: z.array(z.object({
        names: z.array(z.object({ name: z.string(), path: z.string(), job: Claim })).min(2)
    })).describe('Names that are easy to confuse, side by side'),
    entities: z.array(z.object({
        name: z.string(),
        lifecycle: z.string().optional().describe('stateDiagram, without the fence'),
        sample: Snippet.describe('What one looks like on disk or in the database'),
        claims: z.array(Claim).min(1)
    })).min(1),
    flows: z.array(z.object({
        title: z.string(),
        entryPoints: z.array(z.string()).min(1).describe('The keys of the entry points it traces'),
        diagram: z.string().describe('sequenceDiagram, without the fence'),
        stops: z.array(z.object({ at: GuideRef, what: Claim })).min(1),
        failures: z.array(Claim).min(1)
    })).min(1),
    notTraced: z.array(z.object({ entry: z.string(), reason: z.string().min(1) })).optional(),
    check: Check
});

export const PatternsChapter = z.object({
    chapter: z.literal('patterns'),
    patterns: z.array(z.object({
        name: z.string().describe('In the code\'s own terms'),
        looksLike: Snippet,
        where: z.array(GuideRef).min(1),
        why: Claim,
        howToAdd: Claim,
        covers: z.array(z.string()).optional().describe('Keys of the repeated shapes it explains')
    })),
    naming: z.array(z.object({
        kind: z.string().describe('folders, files, types, functions, tests, config'),
        rule: Claim,
        examples: z.array(z.string()).min(1),
        covers: z.array(z.string()).optional().describe('Keys of the naming rules it explains')
    })).min(1),
    decisions: z.union([
        z.array(z.object({ decision: Claim, why: Claim })).min(1),
        z.object({ paragraph: Claim }).describe('Only when the history is thin')
    ]),
    dismissed: z.array(Dismissal).optional(),
    check: Check
});

export const ChangeChapter = z.object({
    chapter: z.literal('change'),
    whereToLook: z.array(z.object({ task: z.string(), look: Claim, namedLike: z.string().optional() })).min(1),
    recipes: z.union([
        z.array(z.object({ add: z.string(), steps: z.array(Claim).min(1), covers: z.array(z.string()).optional() })),
        z.object({ paragraph: Claim }).describe('Only when the history is thin')
    ]),
    houseRules: z.array(z.object({ rule: Claim, example: Snippet, enforcedBy: Claim.describe('A script, a lint, a CI step, or nothing'), breaks: Claim })).min(1),
    ripple: z.object({
        loadBearing: z.array(z.object({ path: z.string(), why: Claim })).min(1),
        coupling: z.array(z.object({ a: z.string(), b: z.string(), why: Claim })),
        trustBoundaries: z.array(z.object({ at: GuideRef, keeps: Claim }))
    }),
    dismissed: z.array(Dismissal).optional(),
    check: Check
});

export const GuideChapter = z.discriminatedUnion('chapter', [LandChapter, WorksChapter, PatternsChapter, ChangeChapter]);
export type GuideChapter = z.infer<typeof GuideChapter>;
export type LandChapter = z.infer<typeof LandChapter>;
export type WorksChapter = z.infer<typeof WorksChapter>;
export type PatternsChapter = z.infer<typeof PatternsChapter>;
export type ChangeChapter = z.infer<typeof ChangeChapter>;
export type ChapterName = GuideChapter['chapter'];

/** The chapters in the order they are drawn and written. */
export const CHAPTERS: ChapterName[] = ['land', 'works', 'patterns', 'change'];

export interface Guide {
    version: number;
    commit: { sha: string; date: string };
    land: LandChapter;
    works: WorksChapter;
    patterns: PatternsChapter;
    change: ChangeChapter;
}

/** The chapters accepted so far, for the commit the first one (land) pinned. */
export interface GuideDraft {
    commit: { sha: string; date: string };
    chapters: Partial<Record<ChapterName, GuideChapter>>;
}
