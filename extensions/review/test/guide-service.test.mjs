// The guide service (src/node/guide-service.ts): write_guide's side. Chapters are taken one at a time, pinned to the
// facts' commit, kept as a draft until all four are in, then become the review's guide and are kept per commit.
// Run after `tsc` (lib/): `node --test extensions/review/test` (make test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { code, mapFiles, facts, land, works, patterns, change, verified } from './guide-fixtures.mjs';

const require = createRequire(import.meta.url);
const lib = process.env.CO_REVIEW_LIB ?? '../lib';
process.env.CO_REVIEW_HOME = mkdtempSync(join(tmpdir(), 'co-review-guide-'));
const { ReviewStore } = require(`${lib}/node/review-store.js`);
const { GuideService, codeResolver, guideUnfinished } = require(`${lib}/node/guide-service.js`);

const me = { id: 'me', name: 'Me', kind: 'human' };

function repository() {
    const root = mkdtempSync(join(tmpdir(), 'co-review-guide-repo-'));
    for (const [file, text] of Object.entries(code)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
    return root;
}

/** A service on a real store and repository, with the map and facts given. */
async function setUp() {
    const root = repository();
    const store = new ReviewStore();
    const review = await store.create({ workspaceRoot: `file://${root}`, title: 'Repository guide', scope: { kind: 'repository' }, author: me });
    const service = new GuideService();
    const state = { facts };
    Object.assign(service, {
        store,
        index: { get: async () => ({ version: 1, builtAt: 0, files: mapFiles }) },
        facts: { get: async () => state.facts }
    });
    return { root, store, review, service, state };
}

test('the code resolver reads definitions and imports from the map, and files from disk', async () => {
    const root = repository();
    const resolve = codeResolver(root, mapFiles, {});
    assert.equal(await resolve.exists('package.json'), true, 'a file the map doesn\'t hold is still a reference');
    assert.equal(await resolve.exists('src/store'), true);
    assert.equal(await resolve.exists('../outside'), false);
    assert.equal(await resolve.symbol('src/store/user-store.ts', 'UserStore.create'), true);
    assert.equal(await resolve.symbol('src/store/user-store.ts', 'UserStore.remove'), false);
    assert.equal(await resolve.quote('src/model/user.ts', 'id: string;'), undefined);
    assert.match(await resolve.quote('src/model/user.ts', 'id: number;'), /doesn't match/);
    assert.equal(await resolve.edge('src/store/user-store.ts', 'src/model/user.ts'), true);
    assert.equal(await resolve.edge('src/model/user.ts', 'src/store/user-store.ts'), false);
});

test('chapters are taken one at a time and the guide is made when all four are in', async () => {
    const { root, store, review, service } = await setUp();
    let result = await service.write(review.id, root, works());
    assert.equal(result.accepted, false);
    assert.match(result.problems[0], /Send chapter "land" first/);

    result = await service.write(review.id, root, land());
    assert.deepEqual([result.accepted, result.done, result.missing], [true, ['land'], ['works', 'patterns', 'change']]);
    assert.deepEqual(guideUnfinished(await store.get(review.id)), ['works', 'patterns', 'change']);

    // A refused chapter changes nothing.
    const broken = works();
    broken.flows[0].stops[0].at.symbol = 'UserStore.remove';
    result = await service.write(review.id, root, broken);
    assert.equal(result.accepted, false);
    assert.ok(result.problems.some(p => p.startsWith('flows.0.stops.0.at:')), result.problems.join('\n'));
    assert.deepEqual(result.done, ['land']);

    for (const chapter of [works(), patterns(), change()]) {
        result = await service.write(review.id, root, chapter);
        assert.deepEqual(result.problems, [], chapter.chapter);
    }
    assert.deepEqual(result.missing, []);
    const done = await store.get(review.id);
    assert.equal(done.guideDraft, undefined);
    assert.equal(guideUnfinished(done), undefined);
    assert.equal(done.guide.commit.sha, 'abc1234def');
    assert.deepEqual([done.guide.land.chapter, done.guide.change.chapter], ['land', 'change']);
    assert.ok(existsSync(join(store.workspaceDir(review.workspaceRoot), 'guides', 'abc1234def.json')), 'the guide is kept per commit');
});

test('a claim id is unique across the chapters', async () => {
    const { root, review, service } = await setUp();
    const first = land();
    await service.write(review.id, root, first);
    const next = works();
    next.glossary[0].meaning = verified('Someone with an account.', [{ path: 'src/model/user.ts', symbol: 'User' }], { id: first.purpose[0].id });
    const result = await service.write(review.id, root, next);
    assert.ok(result.problems.some(p => p.startsWith('glossary.0.meaning:') && p.includes('already used')), result.problems.join('\n'));
});

test('a chapter sent again replaces its own, and a finished guide can be corrected one chapter at a time', async () => {
    const { root, store, review, service } = await setUp();
    const first = land();
    await service.write(review.id, root, first);
    // Its own ids aren't taken by itself.
    assert.equal((await service.write(review.id, root, first)).accepted, true);
    for (const chapter of [works(), patterns(), change()]) {
        await service.write(review.id, root, chapter);
    }
    const fixed = patterns();
    fixed.naming[0].examples = ['order-store.ts'];
    const result = await service.write(review.id, root, fixed);
    assert.deepEqual([result.accepted, result.missing], [true, []]);
    assert.deepEqual((await store.get(review.id)).guide.patterns.naming[0].examples, ['order-store.ts']);
});

test('when the repository moves, the guide starts again from chapter "land"; the finished one stays until then', async () => {
    const { root, store, review, service, state } = await setUp();
    for (const chapter of [land(), works(), patterns(), change()]) {
        await service.write(review.id, root, chapter);
    }
    state.facts = { ...facts, commit: { sha: 'fed9876abc', date: '2026-12-20', dirty: false } };
    const moved = await service.write(review.id, root, works());
    assert.match(moved.problems[0], /moved to fed9876abc/);
    const again = land();
    again.commit = { sha: 'fed9876', date: '2026-12-20' };
    const result = await service.write(review.id, root, again);
    assert.deepEqual([result.accepted, result.done], [true, ['land']]);
    const now = await store.get(review.id);
    assert.equal(now.guide.commit.sha, 'abc1234def', 'the finished guide is still there');
    assert.deepEqual(guideUnfinished(now), ['works', 'patterns', 'change']);
});
