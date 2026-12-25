import { ChapterName, Claim, Guide, GuideChapter, GuideRef, Snippet } from '../common/guide-model';
import { isOverviewPage, Review, ReviewThread } from '../common/review-model';
import { claimsOf } from './guide-check';

/**
 * The repository guide as the overview page draws it: four chapters in a fixed order and layout, every claim with
 * its evidence (links to the code) or how sure it is (inferred, unknown), each chapter ending in its check. The
 * check's answer is never drawn. The page is Markdown, so the review's document view draws it like any overview, and
 * a comment on a sentence comes back to the agent as the claim it is (`guideSpot`).
 */

const TITLES: Record<ChapterName, string> = {
    land: '1. The lay of the land: what it is, where everything lives',
    works: '2. How it works: its words, its things, its flows',
    patterns: '3. Patterns, naming, and why',
    change: '4. Making a change: where to look, the recipes and the rules'
};

/** A label for a reference: the symbol, else the file, as code. */
function label(ref: GuideRef): string {
    return `\`${(ref.symbol ?? ref.path).replace(/`/g, '\'')}\``;
}

/** A reference as a link into the code (the window's folder is the code): `path` or `path:line`. */
export function link(ref: GuideRef): string {
    return `[${label(ref)}](${ref.path}${ref.line ? `:${ref.line}` : ''})`;
}

/** Text that sits in a table cell or a list item on one line. */
function cell(text: string): string {
    return text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
}

/** A claim as one line: the sentence, then its evidence, or how sure it is when it wasn't verified. */
export function claim(c: Claim): string {
    const text = cell(c.text.trim());
    if (c.tag === 'inferred') {
        return `${text} _(inferred from ${cell(c.from ?? 'the code')})_`;
    }
    if (c.tag === 'unknown') {
        return `${text} _(unknown)_`;
    }
    return c.refs?.length ? `${text} (${c.refs.map(link).join(', ')})` : text;
}

/** `code` as a fenced block whose fence no run of backticks in it can close. */
function fenced(code: string, info = ''): string[] {
    const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map(run => run.length));
    const ticks = '`'.repeat(longest + 1);
    return [`${ticks}${info}`, ...code.replace(/\s+$/, '').split('\n'), ticks];
}

function snippet(s: Snippet): string[] {
    const ext = /\.([a-z0-9]+)$/i.exec(s.path)?.[1] ?? '';
    return [...fenced(s.code, ext), `_From [\`${s.path}\`](${s.path})._`];
}

function mermaid(diagram: string): string[] {
    return fenced(diagram.trim(), 'mermaid');
}

function list(claims: Claim[]): string[] {
    return claims.map(c => `- ${claim(c)}`);
}

function table(head: string[], rows: string[][]): string[] {
    return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.join(' | ')} |`)];
}

/** Each chapter's check, its own block so the reader can select it and comment their answer. */
function check(question: string): string[] {
    return ['', `> **Check:** ${cell(question.trim())} Select this question and comment your answer.`];
}

function land(c: Extract<GuideChapter, { chapter: 'land' }>): string[] {
    const lines = [`Written for \`${c.commit.sha.slice(0, 7)}\` on ${c.commit.date}.`, '', '### What it does, and for whom', '', ...list(c.purpose),
        '', '### What it doesn\'t do', '', ...list(c.boundary),
        '', '### What it talks to', '', ...mermaid(c.context.diagram)];
    if (c.context.claims.length) {
        lines.push('', ...list(c.context.claims));
    }
    if (c.containers) {
        lines.push('', '### The parts that run', '', ...mermaid(c.containers.diagram));
        if (c.containers.claims.length) {
            lines.push('', ...list(c.containers.claims));
        }
    }
    lines.push('', '### Build, run, test', '', ...table(['Task', 'Command', 'From'],
        c.commands.map(cmd => [cell(cmd.task), `\`${cell(cmd.command).replace(/`/g, '\'')}\``, link(cmd.source)])));
    lines.push('', '### Where everything lives', '', ...table(['Folder', 'Its job', 'Role', 'Key files'],
        c.map.map(note => [
            `[\`${note.path}\`](${note.path})`,
            claim(note.job),
            note.roleNote ? `${note.role}: ${claim(note.roleNote)}` : note.role,
            note.keyFiles.map(f => `[\`${f.split('/').pop()}\`](${f})`).join(', ')
        ])));
    if (c.ignore?.length) {
        lines.push('', `You can ignore: ${c.ignore.map(p => `\`${p}\``).join(', ')}.`);
    }
    return lines;
}

function works(c: Extract<GuideChapter, { chapter: 'works' }>): string[] {
    const lines = ['### Its words', '', ...table(['Term', 'What it means here'], c.glossary.map(g => [`**${cell(g.term)}**`, claim(g.meaning)]))];
    if (c.cast.length) {
        lines.push('', '### Names that are easy to confuse');
        for (const group of c.cast) {
            lines.push('', ...table(['Name', 'What it is for'], group.names.map(n => [`[\`${n.name}\`](${n.path})`, claim(n.job)])));
        }
    }
    lines.push('', '### Its things');
    for (const entity of c.entities) {
        lines.push('', `#### ${cell(entity.name)}`, '');
        if (entity.lifecycle) {
            lines.push(...mermaid(entity.lifecycle), '');
        }
        lines.push(...list(entity.claims), '', 'What one looks like:', '', ...snippet(entity.sample));
    }
    lines.push('', '### Its flows');
    for (const flow of c.flows) {
        const entries = flow.entryPoints.map(key => key.startsWith('agent:')
            ? `\`${key.slice('agent:'.length)}\` (found by the agent, not in the facts)`
            : `\`${key.replace(/^(entry:[^:]+:|via:)/, '')}\``);
        lines.push('', `#### ${cell(flow.title)}`, '', `Starts at ${entries.join(', ')}.`, '', ...mermaid(flow.diagram), '');
        flow.stops.forEach((stop, i) => lines.push(`${i + 1}. ${link(stop.at)}: ${claim(stop.what)}`));
        lines.push('', 'When it fails:', '', ...list(flow.failures));
    }
    if (c.notTraced?.length) {
        lines.push('', '### Not traced', '', ...c.notTraced.map(n => `- \`${n.entry.replace(/^entry:[^:]+:/, '')}\`: ${cell(n.reason)}`));
    }
    return lines;
}

function patterns(c: Extract<GuideChapter, { chapter: 'patterns' }>): string[] {
    const lines: string[] = [];
    if (c.patterns.length) {
        lines.push('### The shapes it repeats');
        for (const p of c.patterns) {
            lines.push('', `#### ${cell(p.name)}`, '', ...snippet(p.looksLike), '',
                `Used in ${p.where.map(link).join(', ')}.`, '', `- **Why:** ${claim(p.why)}`, `- **To add one:** ${claim(p.howToAdd)}`);
        }
        lines.push('');
    }
    lines.push('### How things are named', '', ...table(['Kind', 'The rule', 'Examples'],
        c.naming.map(n => [cell(n.kind), claim(n.rule), n.examples.map(e => `\`${cell(e)}\``).join(', ')])));
    lines.push('', '### Why it is built this way', '');
    if (Array.isArray(c.decisions)) {
        lines.push(...c.decisions.map(d => `- **${claim(d.decision)}** ${claim(d.why)}`));
    } else {
        lines.push(claim(c.decisions.paragraph));
    }
    return lines;
}

function change(c: Extract<GuideChapter, { chapter: 'change' }>): string[] {
    const lines = ['### Where to look', '', ...table(['To find or change', 'Look in', 'Named like'],
        c.whereToLook.map(w => [cell(w.task), claim(w.look), w.namedLike ? `\`${cell(w.namedLike)}\`` : ''])), '', '### Recipes'];
    if (Array.isArray(c.recipes)) {
        for (const recipe of c.recipes) {
            lines.push('', `#### Add ${cell(recipe.add)}`, '', ...recipe.steps.map((s, i) => `${i + 1}. ${claim(s)}`));
        }
        if (!c.recipes.length) {
            lines.push('', 'The history shows no recurring "add a new …" change.');
        }
    } else {
        lines.push('', claim(c.recipes.paragraph));
    }
    lines.push('', '### The house rules');
    for (const rule of c.houseRules) {
        lines.push('', `- **${claim(rule.rule)}**`, `  - Enforced by: ${claim(rule.enforcedBy)}`, `  - Without it: ${claim(rule.breaks)}`, '',
            ...snippet(rule.example).map(l => l ? `  ${l}` : l));
    }
    lines.push('', '### What a change ripples into', '', '**What most of the rest depends on:**', '',
        ...c.ripple.loadBearing.map(l => `- [\`${l.path}\`](${l.path}): ${claim(l.why)}`));
    if (c.ripple.coupling.length) {
        lines.push('', '**What changes together:**', '', ...c.ripple.coupling.map(p => `- [\`${p.a}\`](${p.a}) and [\`${p.b}\`](${p.b}): ${claim(p.why)}`));
    }
    if (c.ripple.trustBoundaries.length) {
        lines.push('', '**The trust boundaries a change must keep:**', '', ...c.ripple.trustBoundaries.map(t => `- ${link(t.at)}: ${claim(t.keeps)}`));
    }
    return lines;
}

/** The guide's chapters as `##` sections of the overview page. */
export function renderGuide(guide: Guide): string[] {
    const lines: string[] = [];
    const sections: [ChapterName, string[]][] = [
        ['land', land(guide.land)], ['works', works(guide.works)], ['patterns', patterns(guide.patterns)], ['change', change(guide.change)]
    ];
    for (const [name, body] of sections) {
        lines.push('', `## ${TITLES[name]}`, '', ...body, ...check(guide[name].check.question));
    }
    return lines;
}

/** Whitespace-folded, for comparing a quoted selection with what was drawn. */
function folded(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/**
 * What a comment on the overview page is on, in the guide: the claim whose sentence it quotes (the shortest that
 * holds the quote, or the one the quote holds), or a chapter's check. Undefined when it isn't on the guide.
 */
export function guideSpot(review: Review, thread: ReviewThread): { claim: string; chapter: ChapterName } | { check: ChapterName } | undefined {
    const quote = folded(thread.location.docAnchor?.exact ?? '');
    const guide = review.guide;
    if (!guide || !quote || thread.location.kind !== 'document' || !isOverviewPage(thread.location.uri)) {
        return undefined;
    }
    const chapters: ChapterName[] = ['land', 'works', 'patterns', 'change'];
    let best: { claim: string; chapter: ChapterName; length: number } | undefined;
    for (const chapter of chapters) {
        for (const { claim: c } of claimsOf(guide[chapter])) {
            const text = folded(c.text);
            if (text.includes(quote) || (text.length >= 12 && quote.includes(text))) {
                if (!best || text.length < best.length) {
                    best = { claim: c.id, chapter, length: text.length };
                }
            }
        }
    }
    if (best) {
        return { claim: best.claim, chapter: best.chapter };
    }
    const asked = chapters.find(chapter => folded(guide[chapter].check.question).includes(quote) || quote.includes(folded(guide[chapter].check.question)));
    return asked ? { check: asked } : undefined;
}
