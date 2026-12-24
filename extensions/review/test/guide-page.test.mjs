// The guide on the overview page (src/node/guide-page.ts, src/node/overview-page.ts): Co-Review draws the four chapters
// in a fixed order and layout, never the checks' answers, and a comment on the page comes back as the claim it is on.
// Run after `tsc` (lib/): `node --test extensions/review/test` (make test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { land, works, patterns, change, claim } from './guide-fixtures.mjs';

const require = createRequire(import.meta.url);
const lib = process.env.CO_REVIEW_LIB ?? '../lib';
const { renderGuide, guideSpot } = require(`${lib}/node/guide-page.js`);
const { overviewPage } = require(`${lib}/node/overview-page.js`);

function guide() {
    const w = works();
    w.flows[0].entryPoints.push('agent:worker');
    return { version: 1, commit: { sha: 'abc1234def', date: '2026-12-01' }, land: land(), works: w, patterns: patterns(), change: change() };
}

const review = g => ({
    id: 'r1', title: 'Repository guide', workspaceRoot: 'file:///repo', scope: { kind: 'repository' }, purpose: 'explain',
    participants: [], threads: [], activity: [], nextThreadNumber: 1, createdAt: 0, overview: 'The agent\'s own overview.', guide: g
});
const overviewUri = 'file:///home/.co-review/workspaces/x/pages/r1/overview.md';
const commentOn = exact => ({ location: { kind: 'document', uri: overviewUri, docAnchor: { type: 'text', exact } } });

test('the four chapters are drawn in order, each ending in its question, never its answer', () => {
    const g = guide();
    g.land.check = { question: 'Where would you add a route?', answer: 'In the route table, SECRET-ANSWER.' };
    const page = renderGuide(g).join('\n');
    const at = ['## 1. The lay of the land', '## 2. How it works', '## 3. Patterns, naming, and why', '## 4. Making a change'].map(h => page.indexOf(h));
    assert.ok(at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1])), `chapters in order: ${at}`);
    assert.equal(page.match(/> \*\*Check:\*\*/g).length, 4);
    assert.match(page, /> \*\*Check:\*\* Where would you add a route\? Select this question and comment your answer\./);
    assert.doesNotMatch(page, /SECRET-ANSWER/);
    assert.match(page, /Written for `abc1234` on 2026-12-01\./);
});

test('claims show their evidence, or how sure they are', () => {
    const page = renderGuide(guide()).join('\n');
    // Verified: links to the code; inferred and unknown: marked.
    assert.match(page, /Someone with an account\. \(\[`User`\]\(src\/model\/user\.ts\)\)/);
    assert.match(page, /It stores users\. _\(inferred from the code\)_/);
    assert.match(page, /Why classes\? I found no record\? _\(unknown\)_/);
    // The map is a table; a role the agent corrected says why.
    assert.match(page, /\| \[`src\/store`\]\(src\/store\) \| Persistence\. _\(inferred from the code\)_ \| infra: Only the API uses it\./);
    // Diagrams render as Mermaid; a flow's stops are numbered links into the code.
    assert.match(page, /```mermaid\nC4Context/);
    assert.match(page, /```mermaid\nsequenceDiagram/);
    assert.match(page, /1\. \[`UserStore\.create`\]\(src\/store\/user-store\.ts\): It saves the user\./);
    // An entry point the facts missed says the agent found it.
    assert.match(page, /`worker` \(found by the agent, not in the facts\)/);
});

test('table cells can\'t be broken by a claim\'s own pipes', () => {
    const g = guide();
    g.patterns.naming[0].rule = claim('Files are a | b.');
    assert.match(renderGuide(g).join('\n'), /Files are a \\\| b\./);
});

test('on the overview page the guide replaces the overview, and a guide without comments lists no findings', () => {
    const page = overviewPage(review(guide()), '/repo', { patches: [], repository: '# Overview\n\nStart in src/.' });
    assert.match(page, /## 1\. The lay of the land/);
    assert.doesNotMatch(page, /## Overview|The agent's own overview/);
    assert.doesNotMatch(page, /## Findings and comments/);
    assert.doesNotMatch(page, /## The repository/, 'the guide\'s map is the repository section');
    // Without a guide, the overview as before.
    const plain = overviewPage(review(undefined), '/repo', { patches: [] });
    assert.match(plain, /## Overview\n\nThe agent's own overview\./);
    assert.match(plain, /## Findings and comments \(0\)\n\nNone yet\./);
});

test('a comment on the guide comes back as the claim it is on, or the check it answers', () => {
    const g = guide();
    const r = review(g);
    const saves = g.works.flows[0].stops[0].what;
    assert.deepEqual(guideSpot(r, commentOn('saves the user')), { claim: saves.id, chapter: 'works' });
    // A selection wider than the sentence (its links too) is still that claim.
    assert.deepEqual(guideSpot(r, commentOn('UserStore.create: It saves the user.')), { claim: saves.id, chapter: 'works' });
    assert.deepEqual(guideSpot(r, commentOn('Where would you add a route?')), { check: 'land' });
    assert.equal(guideSpot(r, commentOn('nothing like this is drawn')), undefined);
    // Not on the overview page, or no guide: nothing.
    assert.equal(guideSpot(r, { location: { kind: 'document', uri: 'file:///r/index.md', docAnchor: { type: 'text', exact: 'saves the user' } } }), undefined);
    assert.equal(guideSpot(review(undefined), commentOn('saves the user')), undefined);
});
