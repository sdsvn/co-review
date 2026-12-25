// The guide checker (src/node/guide-check.ts): a chapter of the repository guide is taken only when it has the set
// shape, covers the facts and its verified claims resolve in the code.
// Run after `tsc` (lib/): `node --test extensions/review/test` (make test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, facts, claim, verified, land, works, patterns, change } from './guide-fixtures.mjs';

const require = createRequire(import.meta.url);
const lib = process.env.CO_REVIEW_LIB ?? '../lib';
const { checkChapter, factKeys, claimsOf } = require(`${lib}/node/guide-check.js`);

test('the facts are named by stable keys', () => {
    assert.deepEqual(factKeys(facts), {
        entry: ['entry:main:src/cli.ts', 'entry:registration:/users', 'entry:registration:/orders'],
        naming: ['casing:file', 'rule:src/store:file-suffix:store'],
        shapes: ['registration:app.get'],
        recipes: ['recipe:store']
    });
});

test('a chapter that fits the facts and the code is taken', async () => {
    for (const chapter of [land(), works(), patterns(), change()]) {
        const result = await checkChapter(chapter, facts, resolve);
        assert.deepEqual(result.problems, [], chapter.chapter);
        assert.equal(result.chapter.chapter, chapter.chapter);
    }
});

test('a wrong shape is refused with every problem, by path', async () => {
    const chapter = land();
    delete chapter.boundary;
    chapter.map[0].role = 'important';
    const { problems, chapter: parsed } = await checkChapter(chapter, facts, resolve);
    assert.equal(parsed, undefined);
    assert.ok(problems.some(p => p.startsWith('boundary:')), problems.join('\n'));
    assert.ok(problems.some(p => p.startsWith('map.0.role:')), problems.join('\n'));
});

test('every mapped folder needs a note, and a role the facts doubt needs a reason', async () => {
    const chapter = land();
    chapter.map = [{ ...chapter.map[1], roleNote: undefined }];
    const { problems } = await checkChapter(chapter, facts, resolve);
    assert.ok(problems.some(p => p.startsWith('map.0.roleNote:') && p.includes('the facts say glue')), problems.join('\n'));
    assert.ok(problems.some(p => p.startsWith('Folders of the map not covered (1): src/model')), problems.join('\n'));
});

test('the guide is pinned to the facts\' commit', async () => {
    const chapter = land();
    chapter.commit.sha = 'fff0000';
    const { problems } = await checkChapter(chapter, facts, resolve);
    assert.ok(problems.some(p => p.startsWith('commit:') && p.includes('abc1234')), problems.join('\n'));
});

test('every entry point is traced or said not to be; via: covers a kind of registration', async () => {
    const chapter = works();
    chapter.flows[0].entryPoints = ['entry:registration:/users', 'entry:nope'];
    delete chapter.notTraced;
    const { problems } = await checkChapter(chapter, facts, resolve);
    assert.ok(problems.some(p => p.includes('"entry:nope" isn\'t a key of the facts')), problems.join('\n'));
    assert.ok(problems.some(p => p.startsWith('Entry points not covered (2): entry:main:src/cli.ts, entry:registration:/orders')), problems.join('\n'));
    // An entry point the facts missed may be added by the agent.
    chapter.flows[0].entryPoints = ['via:app.get', 'agent:worker'];
    chapter.notTraced = [{ entry: 'entry:main:src/cli.ts', reason: 'Version only.' }];
    assert.deepEqual((await checkChapter(chapter, facts, resolve)).problems, []);
});

test('a verified claim must resolve: its file, symbol, quote and import', async () => {
    const chapter = change();
    chapter.whereToLook[0].look.refs = [{ path: 'src/api/nope.ts' }];
    chapter.ripple.loadBearing[0].why.edge = { from: 'src/model/user.ts', to: 'src/store/user-store.ts' };
    chapter.houseRules[0].rule = verified('Stores are classes.', [{ path: 'src/store/user-store.ts', symbol: 'OrderStore' }]);
    chapter.houseRules[0].breaks = verified('It breaks.', []);
    const { problems } = await checkChapter(chapter, facts, resolve);
    const has = (start, text) => assert.ok(problems.some(p => p.startsWith(start) && p.includes(text)), `${start} ${text}\n${problems.join('\n')}`);
    has('whereToLook.0.look.refs.0:', 'src/api/nope.ts doesn\'t exist');
    has('ripple.loadBearing.0.why.edge:', 'doesn\'t import');
    has('houseRules.0.rule.refs.0:', 'doesn\'t define OrderStore');
    has('houseRules.0.breaks:', 'needs a reference');
    // Tagged inferred, the same claim is taken: it says it wasn't verified.
    chapter.whereToLook[0].look = claim('The route table.', { refs: [{ path: 'src/api/nope.ts' }] });
    assert.ok(!(await checkChapter(chapter, facts, resolve)).problems.some(p => p.startsWith('whereToLook')));
});

test('inferred says from what, unknown asks, a claim is one sentence, and ids are unique in the guide', async () => {
    const chapter = patterns();
    chapter.naming[0].rule = { id: 'naming', text: 'Files are\nkebab-case.', tag: 'inferred' };
    chapter.decisions[0].why = { id: 'why', text: 'Nobody knows.', tag: 'unknown' };
    const { problems } = await checkChapter(chapter, facts, resolve, ['why']);
    const has = (start, text) => assert.ok(problems.some(p => p.startsWith(start) && p.includes(text)), `${start} ${text}\n${problems.join('\n')}`);
    has('naming.0.rule:', 'one sentence');
    has('naming.0.rule:', 'inferred from');
    has('decisions.0.why:', 'as a question');
    has('decisions.0.why:', 'already used');
});

test('snippets and stops are copied from the code', async () => {
    const chapter = works();
    chapter.entities[0].sample.code = 'id: number;';
    chapter.flows[0].stops[0].at = { path: 'src/store/user-store.ts', symbol: 'UserStore.remove' };
    chapter.flows[0].diagram = 'flowchart LR\n  a --> b';
    const { problems } = await checkChapter(chapter, facts, resolve);
    assert.ok(problems.some(p => p.startsWith('entities.0.sample:')), problems.join('\n'));
    assert.ok(problems.some(p => p.startsWith('flows.0.stops.0.at:') && p.includes('UserStore.remove')), problems.join('\n'));
    assert.ok(problems.some(p => p.startsWith('flows.0.diagram:') && p.includes('sequenceDiagram')), problems.join('\n'));
});

test('naming rules, shapes and recipes are each explained or dismissed', async () => {
    const p = patterns();
    p.naming[0].covers = [];
    p.dismissed = [];
    const { problems } = await checkChapter(p, facts, resolve);
    assert.ok(problems.some(x => x.startsWith('Naming rules not covered (2)')), problems.join('\n'));
    const c = change();
    c.recipes[0].covers = [];
    assert.ok((await checkChapter(c, facts, resolve)).problems.some(x => x.startsWith('Recipes not covered (1): recipe:store')));
});

test('only a thin history may shrink decisions and recipes to a paragraph', async () => {
    const p = patterns();
    p.decisions = { paragraph: claim('There are few commits.') };
    const c = change();
    c.recipes = { paragraph: claim('There are few commits.') };
    assert.ok((await checkChapter(p, facts, resolve)).problems.some(x => x.startsWith('decisions:')));
    assert.ok((await checkChapter(c, facts, resolve)).problems.some(x => x.startsWith('recipes:')));
    const thin = { ...facts, history: { ...facts.history, thin: true } };
    assert.deepEqual((await checkChapter(p, thin, resolve)).problems, []);
    assert.deepEqual((await checkChapter(c, thin, resolve)).problems, []);
});

test('claims are found wherever they are in a chapter', () => {
    const at = claimsOf(works()).map(c => c.at);
    assert.ok(at.includes('glossary.0.meaning') && at.includes('flows.0.stops.0.what') && at.includes('flows.0.failures.0'));
});
