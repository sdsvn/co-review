// Fixtures for the guide tests: a small repository, its facts, and one valid chapter of each kind.
// Not a test file itself (make test runs *.test.mjs).

// The code: files, what each defines and imports.
export const code = {
    'src/store/user-store.ts': 'import { User } from "../model/user";\nexport class UserStore {\n    create(user: User) {}\n}\n',
    'src/model/user.ts': 'export interface User {\n    id: string;\n}\n',
    'src/api/routes.ts': 'app.get("/users", list);\napp.get("/orders", orders);\n',
    'src/cli.ts': 'main();\n',
    'package.json': '{ "scripts": { "test": "node --test" } }\n'
};
export const symbols = { 'src/store/user-store.ts': ['UserStore', 'UserStore.create'], 'src/model/user.ts': ['User'], 'src/cli.ts': ['main'] };
export const imports = { 'src/store/user-store.ts': ['src/model/user.ts'] };
/** The repository map's entries for the code: definitions, and imports as written. */
export const mapFiles = {
    'src/store/user-store.ts': { mtimeMs: 0, size: 0, symbols: [['UserStore', ['create']]], imports: ['../model/user'] },
    'src/model/user.ts': { mtimeMs: 0, size: 0, symbols: [['User', []]] },
    'src/api/routes.ts': { mtimeMs: 0, size: 0, symbols: [] },
    'src/cli.ts': { mtimeMs: 0, size: 0, symbols: [['main', []]] }
};
export const resolve = {
    exists: async p => p in code || Object.keys(code).some(f => f.startsWith(`${p}/`)),
    symbol: async (p, s) => (symbols[p] ?? []).includes(s),
    // Whole lines, as the real matcher (code-quote.ts) takes them: indentation aside, a quote is one or a few lines.
    quote: async (p, q) => {
        const lines = (code[p] ?? '').split('\n').map(l => l.trim());
        const quoted = q.split('\n').map(l => l.trim());
        return lines.some((_, i) => quoted.every((l, j) => lines[i + j] === l)) ? undefined : `the quote isn't in ${p}`;
    },
    edge: async (a, b) => (imports[a] ?? []).includes(b)
};

export const facts = {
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
export const claim = (text, more = {}) => ({ id: `c${++n}`, text, tag: 'inferred', from: 'the code', ...more });
export const verified = (text, refs, more = {}) => claim(text, { tag: 'verified', from: undefined, refs, ...more });
export const check = { question: 'Where would you add a route?', answer: 'src/api/routes.ts' };

export const land = () => ({
    chapter: 'land',
    commit: { sha: 'abc1234', date: '2026-12-01' },
    purpose: [claim('It stores users.')],
    boundary: [claim('It doesn\'t bill them.')],
    context: { diagram: 'C4Context\n  Person(u, "User", "Uses it")', claims: [] },
    commands: [{ task: 'test', command: 'npm test', source: { path: 'package.json', quote: '{ "scripts": { "test": "node --test" } }' } }],
    map: [
        { path: 'src/model', job: claim('The types.'), role: 'core', keyFiles: ['src/model/user.ts'] },
        { path: 'src/store', job: claim('Persistence.'), role: 'infra', roleNote: verified('Only the API uses it.', [{ path: 'src/store/user-store.ts' }]), keyFiles: ['src/store/user-store.ts'] }
    ],
    check
});

export const works = () => ({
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

export const patterns = () => ({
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

export const change = () => ({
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

