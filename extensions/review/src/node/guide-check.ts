import {
    ChangeChapter, Claim, GuideChapter, GuideRef, LandChapter, PatternsChapter, Snippet, WorksChapter
} from '../common/guide-model';
import { Facts } from './repo-facts';

/**
 * Checks one chapter of the repository guide before Co-Review takes it: its shape, that it covers the facts (every
 * entry point traced or said not to be, every mapped folder noted, every naming rule, repeated shape and recipe
 * explained or dismissed), and that what it says it verified resolves in the code. Every problem is listed, so the
 * agent fixes them all in one pass and sends the chapter again. Pure: the code is reached through `GuideResolver`, so
 * the same chapter, facts and code always give the same problems.
 */

/** How the checker reaches the code. Paths are repository-relative. */
export interface GuideResolver {
    /** The file or folder exists. */
    exists(path: string): Promise<boolean>;
    /** The file defines `symbol` (`Name`, or `Name.member`). */
    symbol(path: string, symbol: string): Promise<boolean>;
    /** Why `code` isn't found in the file (undefined: it is); `line` picks one of several places. */
    quote(path: string, code: string, line?: number): Promise<string | undefined>;
    /** File `from` imports file `to`. */
    edge(from: string, to: string): Promise<boolean>;
}

export interface ChapterCheck {
    chapter?: GuideChapter;
    problems: string[];
}

/** A key the agent adds itself, for an entry point the facts missed: the page says it came from the agent. */
const AGENT_KEY = /^agent:.+/;

/**
 * The facts a guide must account for, by key: the keys the agent names in `entryPoints`, `notTraced`, `covers` and
 * `dismissed`. A registration entry point is also covered by `via:<callee>`, which stands for all of that kind (the
 * routes of one API share a flow).
 */
export function factKeys(facts: Facts): { entry: string[]; naming: string[]; shapes: string[]; recipes: string[] } {
    return {
        entry: facts.entry.points.map(p => `entry:${p.kind}:${p.name}`),
        naming: [
            ...facts.names.casing.map(c => `casing:${c.kind}`),
            ...facts.names.folderRules.map(r => `rule:${r.folder}:${r.kind}-${r.position}:${r.word}`)
        ],
        shapes: [
            ...facts.shapes.siblingSets.map(s => `siblings:${s.parent || '.'}`),
            ...facts.shapes.registrations.map(r => `registration:${r.via}`)
        ],
        recipes: facts.history.recipes.map(r => `recipe:${r.adds}`)
    };
}

/** `otherIds`: the claim ids of the guide's other chapters, which this one's may not reuse. */
export async function checkChapter(input: unknown, facts: Facts, resolve: GuideResolver, otherIds: Iterable<string> = []): Promise<ChapterCheck> {
    const parsed = GuideChapter.safeParse(input);
    if (!parsed.success) {
        return {
            problems: parsed.error.issues.map(issue => `${issue.path.length ? issue.path.join('.') : 'chapter'}: ${issue.message}`)
        };
    }
    const chapter = parsed.data;
    const problems: string[] = [];
    await checkClaims(chapter, resolve, new Set(otherIds), problems);
    switch (chapter.chapter) {
        case 'land': await checkLand(chapter, facts, resolve, problems); break;
        case 'works': await checkWorks(chapter, facts, resolve, problems); break;
        case 'patterns': await checkPatterns(chapter, facts, resolve, problems); break;
        case 'change': await checkChange(chapter, facts, resolve, problems); break;
    }
    if (!chapter.check.question.trim().endsWith('?')) {
        problems.push('check.question: ask a question the reader can answer before reading on, ending with "?"');
    }
    return { chapter, problems };
}

function isClaim(value: unknown): value is Claim {
    return !!value && typeof value === 'object' && 'id' in value && 'text' in value && 'tag' in value;
}

/** Every claim in the chapter, with where it is (`flows.0.stops.2.what`). */
export function claimsOf(chapter: GuideChapter): { at: string; claim: Claim }[] {
    const found: { at: string; claim: Claim }[] = [];
    const walk = (value: unknown, at: string[]) => {
        if (isClaim(value)) {
            found.push({ at: at.join('.'), claim: value });
        } else if (Array.isArray(value)) {
            value.forEach((v, i) => walk(v, [...at, String(i)]));
        } else if (value && typeof value === 'object') {
            for (const [key, v] of Object.entries(value)) {
                walk(v, [...at, key]);
            }
        }
    };
    walk(chapter, []);
    return found;
}

async function checkClaims(chapter: GuideChapter, resolve: GuideResolver, taken: Set<string>, problems: string[]): Promise<void> {
    const seen = new Set<string>();
    for (const { at, claim } of claimsOf(chapter)) {
        if (taken.has(claim.id) || seen.has(claim.id)) {
            problems.push(`${at}: claim id "${claim.id}" is already used; ids are unique in the guide`);
        }
        seen.add(claim.id);
        if (/\n/.test(claim.text.trim())) {
            problems.push(`${at}: a claim is one sentence, without line breaks`);
        }
        if (claim.tag === 'verified') {
            if (!claim.refs?.length) {
                problems.push(`${at}: a verified claim needs a reference to the code it is about (refs), or tag it inferred`);
            }
            for (const [i, ref] of (claim.refs ?? []).entries()) {
                const problem = await refProblem(ref, resolve);
                if (problem) {
                    problems.push(`${at}.refs.${i}: ${problem}; fix the reference or tag the claim inferred`);
                }
            }
            if (claim.edge && !await resolve.edge(claim.edge.from, claim.edge.to)) {
                problems.push(`${at}.edge: ${claim.edge.from} doesn't import ${claim.edge.to}; name an import that is there or tag the claim inferred`);
            }
        } else if (claim.tag === 'inferred' && !claim.from?.trim()) {
            problems.push(`${at}: an inferred claim says what it is inferred from (from)`);
        } else if (claim.tag === 'unknown' && !claim.text.trim().endsWith('?')) {
            problems.push(`${at}: an unknown claim asks the reader, as a question ("Why X? I found no record.")`);
        }
    }
}

/** Why a reference doesn't resolve, or undefined. */
async function refProblem(ref: GuideRef, resolve: GuideResolver): Promise<string | undefined> {
    if (!await resolve.exists(ref.path)) {
        return `${ref.path} doesn't exist`;
    }
    if (ref.symbol && !await resolve.symbol(ref.path, ref.symbol)) {
        return `${ref.path} doesn't define ${ref.symbol}`;
    }
    return ref.quote ? resolve.quote(ref.path, ref.quote, ref.line) : undefined;
}

/** References outside claims (a flow's stops, a snippet) always resolve: they are what the page links to and shows. */
async function checkRef(ref: GuideRef, at: string, resolve: GuideResolver, problems: string[]): Promise<void> {
    const problem = await refProblem(ref, resolve);
    if (problem) {
        problems.push(`${at}: ${problem}`);
    }
}

async function checkSnippet(snippet: Snippet, at: string, resolve: GuideResolver, problems: string[]): Promise<void> {
    const problem = await refProblem({ path: snippet.path, quote: snippet.code }, resolve);
    if (problem) {
        problems.push(`${at}: a snippet is copied from the code: ${problem}`);
    }
}

function checkDiagram(diagram: string, kind: string, at: string, problems: string[]): void {
    if (!diagram.trim().startsWith(kind)) {
        problems.push(`${at}: a Mermaid ${kind}, starting with \`${kind}\` (without the \`\`\` fence)`);
    }
}

/** Keys the chapter names that aren't facts (nor the agent's own `agent:` keys). */
function unknownKeys(named: { key: string; at: string }[], known: Set<string>, problems: string[], allowAgent = false): void {
    for (const { key, at } of named) {
        if (!known.has(key) && !(allowAgent && AGENT_KEY.test(key))) {
            problems.push(`${at}: "${key}" isn't a key of the facts`);
        }
    }
}

function missing(kind: string, keys: string[], covered: Set<string>, how: string, problems: string[]): void {
    const left = keys.filter(k => !covered.has(k));
    if (left.length) {
        problems.push(`${kind} not covered (${left.length}): ${left.join(', ')}. ${how}`);
    }
}

async function checkLand(chapter: LandChapter, facts: Facts, resolve: GuideResolver, problems: string[]): Promise<void> {
    const sha = chapter.commit.sha;
    if (sha.length < 7 || !(facts.commit.sha.startsWith(sha) || sha.startsWith(facts.commit.sha))) {
        problems.push(`commit: the guide is written for the facts' commit, ${facts.commit.sha.slice(0, 7)} (${facts.commit.date}), not ${sha}`);
    }
    checkDiagram(chapter.context.diagram, 'C4Context', 'context.diagram', problems);
    if (chapter.containers) {
        checkDiagram(chapter.containers.diagram, 'C4Container', 'containers.diagram', problems);
    }
    for (const [i, command] of chapter.commands.entries()) {
        await checkRef(command.source, `commands.${i}.source`, resolve, problems);
    }
    const mapped = new Map(facts.folders.map.map(f => [f.path, f]));
    const noted = new Set<string>();
    for (const [i, note] of chapter.map.entries()) {
        const fact = mapped.get(note.path);
        if (!fact) {
            problems.push(`map.${i}: ${note.path} isn't a folder of the facts' map (${[...mapped.keys()].join(', ')})`);
            continue;
        }
        if (noted.has(note.path)) {
            problems.push(`map.${i}: ${note.path} has a note already`);
        }
        noted.add(note.path);
        if (!note.roleNote && (note.role !== fact.role || fact.confidence === 'low')) {
            problems.push(`map.${i}.roleNote: ${note.role !== fact.role ? `the facts say ${fact.role}, not ${note.role}` : `the facts' role (${fact.role}) is a low-confidence guess from imports`}: `
                + 'say why it is this role, from the code');
        }
        for (const [j, file] of note.keyFiles.entries()) {
            if (!await resolve.exists(file)) {
                problems.push(`map.${i}.keyFiles.${j}: ${file} doesn't exist`);
            }
        }
    }
    missing('Folders of the map', [...mapped.keys()], noted, 'Give each a note in map.', problems);
}

async function checkWorks(chapter: WorksChapter, facts: Facts, resolve: GuideResolver, problems: string[]): Promise<void> {
    for (const [i, group] of chapter.cast.entries()) {
        for (const [j, name] of group.names.entries()) {
            if (!await resolve.symbol(name.path, name.name)) {
                problems.push(`cast.${i}.names.${j}: ${name.path} doesn't define ${name.name}`);
            }
        }
    }
    for (const [i, entity] of chapter.entities.entries()) {
        if (entity.lifecycle !== undefined) {
            checkDiagram(entity.lifecycle, 'stateDiagram', `entities.${i}.lifecycle`, problems);
        }
        await checkSnippet(entity.sample, `entities.${i}.sample`, resolve, problems);
    }
    const keys = factKeys(facts).entry;
    const vias = new Set(facts.entry.points.filter(p => p.kind === 'registration' && p.via).map(p => `via:${p.via}`));
    const named: { key: string; at: string }[] = [];
    for (const [i, flow] of chapter.flows.entries()) {
        checkDiagram(flow.diagram, 'sequenceDiagram', `flows.${i}.diagram`, problems);
        for (const [j, stop] of flow.stops.entries()) {
            await checkRef(stop.at, `flows.${i}.stops.${j}.at`, resolve, problems);
        }
        flow.entryPoints.forEach((key, j) => named.push({ key, at: `flows.${i}.entryPoints.${j}` }));
    }
    (chapter.notTraced ?? []).forEach((n, i) => named.push({ key: n.entry, at: `notTraced.${i}.entry` }));
    unknownKeys(named, new Set([...keys, ...vias]), problems, true);
    const covered = new Set(named.map(n => n.key));
    for (const point of facts.entry.points) {
        if (point.kind === 'registration' && point.via && covered.has(`via:${point.via}`)) {
            covered.add(`entry:${point.kind}:${point.name}`);
        }
    }
    missing('Entry points', keys, covered, 'Trace each in a flow (entryPoints; `via:<callee>` covers all registrations made with it), '
        + 'or list it in notTraced with a reason.', problems);
}

async function checkPatterns(chapter: PatternsChapter, facts: Facts, resolve: GuideResolver, problems: string[]): Promise<void> {
    for (const [i, pattern] of chapter.patterns.entries()) {
        await checkSnippet(pattern.looksLike, `patterns.${i}.looksLike`, resolve, problems);
        for (const [j, ref] of pattern.where.entries()) {
            await checkRef(ref, `patterns.${i}.where.${j}`, resolve, problems);
        }
    }
    if (!Array.isArray(chapter.decisions) && !facts.history.thin) {
        problems.push('decisions: one paragraph is only for a thin history; list the decisions, each with why');
    }
    const { naming, shapes } = factKeys(facts);
    const named: { key: string; at: string }[] = [];
    chapter.naming.forEach((n, i) => (n.covers ?? []).forEach((key, j) => named.push({ key, at: `naming.${i}.covers.${j}` })));
    chapter.patterns.forEach((p, i) => (p.covers ?? []).forEach((key, j) => named.push({ key, at: `patterns.${i}.covers.${j}` })));
    (chapter.dismissed ?? []).forEach((d, i) => named.push({ key: d.fact, at: `dismissed.${i}.fact` }));
    unknownKeys(named, new Set([...naming, ...shapes]), problems);
    const covered = new Set(named.map(n => n.key));
    missing('Naming rules', naming, covered, 'Explain each in naming (covers), or dismiss it with a reason.', problems);
    missing('Repeated shapes', shapes, covered, 'Explain each in patterns (covers), or dismiss it with a reason.', problems);
}

async function checkChange(chapter: ChangeChapter, facts: Facts, resolve: GuideResolver, problems: string[]): Promise<void> {
    for (const [i, rule] of chapter.houseRules.entries()) {
        await checkSnippet(rule.example, `houseRules.${i}.example`, resolve, problems);
    }
    for (const [i, load] of chapter.ripple.loadBearing.entries()) {
        if (!await resolve.exists(load.path)) {
            problems.push(`ripple.loadBearing.${i}: ${load.path} doesn't exist`);
        }
    }
    for (const [i, pair] of chapter.ripple.coupling.entries()) {
        for (const file of [pair.a, pair.b]) {
            if (!await resolve.exists(file)) {
                problems.push(`ripple.coupling.${i}: ${file} doesn't exist`);
            }
        }
    }
    for (const [i, boundary] of chapter.ripple.trustBoundaries.entries()) {
        await checkRef(boundary.at, `ripple.trustBoundaries.${i}.at`, resolve, problems);
    }
    const { recipes } = factKeys(facts);
    const named: { key: string; at: string }[] = [];
    if (Array.isArray(chapter.recipes)) {
        chapter.recipes.forEach((r, i) => (r.covers ?? []).forEach((key, j) => named.push({ key, at: `recipes.${i}.covers.${j}` })));
    } else if (!facts.history.thin) {
        problems.push('recipes: one paragraph is only for a thin history; write a recipe per "add" the history shows');
    }
    (chapter.dismissed ?? []).forEach((d, i) => named.push({ key: d.fact, at: `dismissed.${i}.fact` }));
    unknownKeys(named, new Set(recipes), problems);
    if (Array.isArray(chapter.recipes)) {
        missing('Recipes', recipes, new Set(named.map(n => n.key)), 'Write each as a recipe (covers), or dismiss it with a reason.', problems);
    }
}
