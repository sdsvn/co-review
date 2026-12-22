// The guide checker (src/node/guide-check.ts): a chapter of the repository guide is taken only when it has the set
// shape, covers the facts and its verified claims resolve in the code.
// Run after `tsc` (lib/): `node --test extensions/review/test` (make test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = process.env.CO_REVIEW_LIB ?? '../lib';
const { checkChapter, factKeys, claimsOf } = require(`${lib}/node/guide-check.js`);

// The code: files, what each defines and imports.
const code = {
    'src/store/user-store.ts': 'import { User } from "../model/user";\nexport class UserStore {\n    create(user: User) {}\n}\n',
    'src/model/user.ts': 'export interface User {\n    id: string;\n}\n',
    'src/api/routes.ts': 'app.get("/users", list);\napp.get("/orders", orders);\n',
    'src/cli.ts': 'main();\n',
    'package.json': '{ "scripts": { "test": "node --test" } }\n'
};
const symbols = { 'src/store/user-store.ts': ['UserStore', 'UserStore.create'], 'src/model/user.ts': ['User'], 'src/cli.ts': ['main'] };
const imports = { 'src/store/user-store.ts': ['src/model/user.ts'] };
const resolve = {
    exists: async p => p in code || Object.keys(code).some(f => f.startsWith(`${p}/`)),
    symbol: async (p, s) => (symbols[p] ?? []).includes(s),
    quote: async (p, q) => (code[p] ?? '').includes(q) ? undefined : `the quote isn't in ${p}`,
    edge: async (a, b) => (imports[a] ?? []).includes(b)
};

const facts = {
    version: 1, commit: { sha: 'abc1234def', date: '2026-12-01', dirty: false }, files: 5, truncated: false, dependencies: 'imports',
    entry: {
        points: [
            { kind: 'main', name: 'src/cli.ts', path: 'src/cli.ts' },
            { kind: 'registration', name: '/users', path: 'src/api/routes.ts', line: 1, via: 'app.get' },
            { kind: 'registration', name: '/orders', path: 'src/api/routes.ts', line: 2, via: 'app.get' }
        ],
        outbound: [], env: [], external: []
    },
    folders: {
        map: [
            { path: 'src/model', files: 1, lines: 3, role: 'core', why: 'imported by many', confidence: 'high', keyFiles: [], dependsOn: [], usedBy: [] },
            { path: 'src/store', files: 1, lines: 4, role: 'glue', why: 'imports', confidence: 'low', keyFiles: [], dependsOn: [], usedBy: [] }
        ],
        ignore: []
    },
    load: [],
    names: {
        casing: [{ kind: 'file', form: 'kebab-case', share: 1, count: 5, deviations: [] }],
        folderRules: [{ folder: 'src/store', kind: 'file', position: 'suffix', word: 'store', share: 1, count: 5, examples: [] }],
        filePatterns: [], verbs: [], suffixes: [], vocabulary: [], lookalikes: []
    },
    shapes: { siblingSets: [], registrations: [{ via: 'app.get', count: 2, files: 1, examples: [] }] },
    history: {
        thin: false, commits: 80, read: 80, ignoredLarge: 0, churn: [], hotspots: [], coupling: [], authors: [],
        recipes: [{ adds: 'store', alsoTouched: [], times: 3, commits: [] }]
    }
};

let n = 0;
const claim = (text, more = {}) => ({ id: `c${++n}`, text, tag: 'inferred', from: 'the code', ...more });
const verified = (text, refs, more = {}) => claim(text, { tag: 'verified', from: undefined, refs, ...more });
const check = { question: 'Where would you add a route?', answer: 'src/api/routes.ts' };

const land = () => ({
    chapter: 'land',
    commit: { sha: 'abc1234', date: '2026-12-01' },
    purpose: [claim('It stores users.')],
    boundary: [claim('It doesn\'t bill them.')],
    context: { diagram: 'C4Context\n  Person(u, "User", "Uses it")', claims: [] },
    commands: [{ task: 'test', command: 'npm test', source: { path: 'package.json', quote: '"test": "node --test"' } }],
    map: [
        { path: 'src/model', job: claim('The types.'), role: 'core', keyFiles: ['src/model/user.ts'] },
        { path: 'src/store', job: claim('Persistence.'), role: 'infra', roleNote: verified('Only the API uses it.', [{ path: 'src/store/user-store.ts' }]), keyFiles: ['src/store/user-store.ts'] }
    ],
    check
});

const works = () => ({
    chapter: 'works',
    glossary: [{ term: 'user', meaning: verified('Someone with an account.', [{ path: 'src/model/user.ts', symbol: 'User' }]) }],
    cast: [],
    entities: [{ name: 'User', lifecycle: 'stateDiagram-v2\n  [*] --> Saved', sample: { path: 'src/model/user.ts', code: 'id: string;' }, claims: [claim('Users are never deleted.')] }],
    flows: [
        {
            title: 'Listing users', entryPoints: ['via:app.get'], diagram: 'sequenceDiagram\n  A->>B: list',
            stops: [{ at: { path: 'src/store/user-store.ts', symbol: 'UserStore.create' }, what: claim('It saves the user.') }],
            failures: [claim('A failed save surfaces as a 500.')]
        }
    ],
    notTraced: [{ entry: 'entry:main:src/cli.ts', reason: 'It only prints the version.' }],
    check
});

const patterns = () => ({
    chapter: 'patterns',
    patterns: [{
        name: 'route table', looksLike: { path: 'src/api/routes.ts', code: 'app.get("/users", list);' },
        where: [{ path: 'src/api/routes.ts' }], why: claim('One place lists every route.'), howToAdd: claim('Add an app.get line.'),
        covers: ['registration:app.get']
    }],
    naming: [{ kind: 'files', rule: claim('Files are kebab-case.'), examples: ['user-store.ts'], covers: ['casing:file'] }],
    decisions: [{ decision: claim('Stores are classes.'), why: claim('Why classes? I found no record?', { tag: 'unknown', from: undefined }) }],
    dismissed: [{ fact: 'rule:src/store:file-suffix:store', reason: 'Only one folder.' }],
    check
});

const change = () => ({
    chapter: 'change',
    whereToLook: [{ task: 'Add a route', look: verified('The route table.', [{ path: 'src/api/routes.ts' }]) }],
    recipes: [{ add: 'a store', steps: [claim('Copy user-store.ts.')], covers: ['recipe:store'] }],
    houseRules: [{ rule: claim('Stores import models, never the reverse.'), example: { path: 'src/store/user-store.ts', code: 'import { User } from "../model/user";' }, enforcedBy: claim('Nothing enforces it.'), breaks: claim('A cycle.') }],
    ripple: {
        loadBearing: [{ path: 'src/model/user.ts', why: verified('The store imports it.', [{ path: 'src/store/user-store.ts' }], { edge: { from: 'src/store/user-store.ts', to: 'src/model/user.ts' } }) }],
        coupling: [],
        trustBoundaries: []
    },
    check
});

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
