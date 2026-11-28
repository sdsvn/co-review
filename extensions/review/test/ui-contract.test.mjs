// What the review UI promises, checked on its source (the browser code needs Theia to run): everything clickable is
// reachable by keyboard, a note stays a comment unless the reviewer asks, and the panel, the cards and the docs use
// the same words. Run with `node --test extensions/review/test` (make test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = path => readFileSync(join(here, '../src/browser', path), 'utf8');
const repo = path => readFileSync(join(here, '../../..', path), 'utf8');
const UI = ['review-widget.tsx', 'review-components.tsx', 'patch/patch-review-widget.tsx'];

test('no span or div is clickable without being a button for the keyboard', () => {
    for (const file of UI) {
        // An opening tag of a span or div up to its end, possibly across lines.
        for (const [tag] of src(file).matchAll(/<(span|div)\b(?:=>|[^<>])*>/gs)) {
            if (!/\bonClick=/.test(tag)) {
                continue;
            }
            // Allowed: a backdrop or a click that only stops propagation, and elements that take keys themselves.
            const stopsOnly = /onClick=\{e => e\.stopPropagation\(\)\}/.test(tag) || /onClick=\{\(\) => this\.closeSheet\(\)\}/.test(tag);
            const keyed = /onKeyDown=|role='(tab|radio|listitem)'|className='co-review-patch-code'|co-review-patch-no|codicon\('add'\)/.test(tag)
                || /co-review-message-body|co-review-thread inline|co-review-thread co-review-card/.test(tag);
            assert.ok(stopsOnly || keyed, `${file}: clickable without keyboard access:\n${tag.slice(0, 200)}`);
        }
    }
});

test('the verdict and the tabs can be chosen from the keyboard', () => {
    const widget = src('review-widget.tsx');
    assert.match(widget, /role='radiogroup'/);
    assert.match(widget, /role='radio' aria-checked=/);
    assert.match(widget, /role='tab' aria-selected=\{active\} aria-controls='co-review-tabpanel' tabIndex=\{active \? 0 : -1\}/);
    assert.match(widget, /id='co-review-tabpanel' role='tabpanel'/);
});

test('the shortcut sheet is a dialog, and keys do nothing behind it', () => {
    const widget = src('review-widget.tsx');
    assert.match(widget, /role='dialog' aria-modal='true'/);
    const guard = widget.indexOf('if (this.sheetOpen) {');
    const firstAction = widget.indexOf("case 'a':");
    assert.ok(guard > 0 && guard < firstAction, 'the sheet guard comes before the finding shortcuts');
});

test('a new note is a comment unless the reviewer chooses to ask', () => {
    assert.match(src('review-manager.ts'), /addDraft\(location: CodeLocation, defaultIntent: ThreadIntent = 'comment'/);
    assert.match(src('review-contribution.ts'), /const defaultIntent = intent \?\? 'comment';/);
});

test('the card, the shortcut sheet and the docs say Accept and New, not the old words', () => {
    const components = src('review-components.tsx');
    assert.match(components, />Accept<\/button>/);
    assert.doesNotMatch(components, />Keep<\/button>|>to triage</);
    assert.match(src('review-widget.tsx'), /'Accept the finding/);
    for (const doc of ['README.md', 'docs/workflows.md', 'site/src/content/docs/docs/start/using.md']) {
        assert.doesNotMatch(repo(doc), /\*\*Proposed\*\*|Open \/ Proposed|To triage/, `${doc} names a tab that is gone`);
    }
});

test('no browser source still shows the retired words', () => {
    // Every file under src/browser, not just the panel: the briefing tile and the quick-pick detail drifted last time.
    const root = join(here, '../src/browser');
    const walk = dir => readdirSync(dir, { withFileTypes: true })
        .flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
    const retired = /to triage|Proposed finding|>Keep</i;
    for (const file of walk(root).filter(f => /\.tsx?$/.test(f))) {
        const text = readFileSync(file, 'utf8');
        const hit = retired.exec(text);
        assert.ok(!hit, `${file.slice(root.length + 1)} still shows "${hit?.[0]}"`);
    }
});

test('the copy button still works where navigator.clipboard does not exist', () => {
    // navigator.clipboard is missing over plain HTTP, so the old code threw and copied nothing without saying so.
    const widget = src('review-widget.tsx');
    assert.match(widget, /navigator\.clipboard\?\.writeText/);
    assert.match(widget, /document\.execCommand\('copy'\)/);
    assert.match(widget, /this\.copyFailed = !copied/);
    assert.match(widget, /co-review-copy-failed/);
    // A placeholder is dropped, not replaced by a space the reviewer has to delete.
    assert.doesNotMatch(widget, /replace\(\/ <\.\*>\$\/, ' '\)/);
});

test('the shortcut sheet keeps Tab inside it while it is open', () => {
    const widget = src('review-widget.tsx');
    assert.match(widget, /onKeyDown=\{e => this\.trapTab\(e\)\}/);
    const trap = widget.slice(widget.indexOf('protected trapTab('));
    assert.match(trap.slice(0, 400), /e\.preventDefault\(\)/);
    assert.match(trap.slice(0, 400), /\.focus\(\)/);
});

test('a thread group is a list of its cards, named by a header outside it', () => {
    const widget = src('review-widget.tsx');
    const header = widget.indexOf('id={headerId}');
    const list = widget.indexOf("role='list' aria-labelledby={headerId}");
    assert.ok(header > 0, 'the group header has an id to name the list');
    assert.ok(list > header, 'the header comes before the list, not inside it');
    assert.doesNotMatch(widget, /role='list' aria-label=\{key\}/);
});

test('light-theme colours used as small text pass 4.5:1 on white', () => {
    const css = src('style/rich.css');
    const root = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')));
    const luminance = hex => {
        const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
            .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const name of ['sev-high', 'sev-medium', 'sev-low', 'ok', 'del']) {
        const hex = new RegExp(`--co-review-${name}: #([0-9A-Fa-f]{6})`).exec(root)?.[1];
        assert.ok(hex, `--co-review-${name} is set`);
        const ratio = 1.05 / (luminance(hex) + 0.05);
        assert.ok(ratio >= 4.5, `--co-review-${name} #${hex} is ${ratio.toFixed(2)}:1 on white`);
    }
    assert.match(css, /prefers-reduced-motion/);
    assert.match(css, /:focus-visible/);
});
