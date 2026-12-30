import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { integrate, sensitive } from './merge.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'sync-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(args, input) {
    return execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', ...args],
      {
        cwd,
        input,
        encoding: 'utf8',
        stdio: 'pipe'
      }
    ).trim();
  }
  git(['init', '--bare', '-q']);
  function commit(parent, files) {
    git(['read-tree', parent || '--empty']);
    for (const [path, text] of Object.entries(files)) {
      const entry =
        text === null
          ? `0 ${'0'.repeat(40)}`
          : `${path === 'link' ? '120000' : '100644'} ${git(['hash-object', '-w', '--stdin'], text)}`;
      git(['update-index', '--index-info'], `${entry}\t${path}\n`);
    }
    return git([
      'commit-tree',
      git(['write-tree']),
      ...(parent ? ['-p', parent] : []),
      '-m',
      'fixture'
    ]);
  }
  return { cwd, git, commit };
}

test('pins clean and conflicting workflow edits, tracks dev and source across rounds', async t => {
  const { cwd, git, commit } = fixture(t);
  const flow = '.github/workflows/old.yml';
  const root = commit(null, { [flow]: 'old', 'src/a.ts': 'base' });
  const base = commit(root, { [flow]: null, '.github/workflows/ci.yml': 'dev' });
  const source = commit(root, {
    [flow]: 'changed',
    '.github/new': 'untrusted',
    'tools/upstream/agent.mjs': 'untrusted',
    'src/a.ts': 'upstream'
  });
  const { sha, conflicts } = await integrate({ cwd, head: base, base, source });
  assert.equal(conflicts.length, 3);
  assert.equal(git(['diff', '--name-only', base, sha]), 'src/a.ts');
  const next = commit(source, { 'src/b.ts': 'next' });
  const dev = commit(base, { '.github/workflows/ci.yml': 'new dev', 'src/custom.ts': 'custom' });
  const update = await integrate({ cwd, head: sha, base: dev, source: next });
  assert.equal(update.conflicts.length, 0);
  for (const ancestor of [base, dev, source, next, sha])
    git(['merge-base', '--is-ancestor', ancestor, update.sha]);
  assert.equal(git(['diff', '--name-only', dev, update.sha]), 'src/a.ts\nsrc/b.ts');
});

test('AI receives the three texts, reports its decision and fails closed', async t => {
  const { cwd, git, commit } = fixture(t);
  const path = 'src/renderer.ts';
  const root = commit(null, { [path]: 'base' });
  const base = commit(root, { [path]: 'local' });
  const source = commit(root, { [path]: 'upstream' });
  const args = { cwd, base, source, head: base };
  const out = await integrate({
    ...args,
    resolve: async ({ base, ours, theirs, onResolved }) => {
      assert.deepEqual([base, ours, theirs], ['base', 'local', 'upstream']);
      onResolved('Keep both');
      return 'local plus upstream';
    }
  });
  assert.deepEqual(out.conflicts, [{ path, method: 'ai', detail: 'Keep both' }]);
  assert.equal(git(['show', `${out.sha}:${path}`]), 'local plus upstream');
  for (const resolve of [
    undefined,
    () => {
      throw new Error();
    },
    () => '<<<<<<< conflict'
  ]) {
    const result = await integrate({ ...args, resolve });
    assert.equal(result.sha, null);
    assert.deepEqual(result.unresolved, [path]);
  }
});

test('v3 lockfiles keep independent package edits and reject ambiguous versions', async t => {
  const { cwd, git, commit } = fixture(t);
  function lock(deps) {
    return {
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { '': { dependencies: deps } }
      })
    };
  }
  const root = commit(null, lock({ foo: '1' }));
  const base = commit(root, lock({ foo: '1', custom: '2' }));
  const source = commit(root, lock({ foo: '3' }));
  const out = await integrate({ cwd, base, head: base, source });
  assert.equal(out.conflicts[0].method, 'lockfile');
  assert.deepEqual(
    JSON.parse(git(['show', `${out.sha}:package-lock.json`])),
    JSON.parse(lock({ foo: '3', custom: '2' })['package-lock.json'])
  );
  const local = commit(base, lock({ foo: '2', custom: '2' }));
  assert.equal((await integrate({ cwd, head: local, base: local, source })).sha, null);
});

test('never request AI for restricted paths and reject symlink additions', async t => {
  const { cwd, commit } = fixture(t);
  const path = 'src/auth.ts';
  const root = commit(null, { [path]: 'base' });
  const base = commit(root, { [path]: 'local' });
  const source = commit(root, { [path]: 'other', link: '../outside' });
  let called = false;
  const out = await integrate({
    cwd,
    head: base,
    base,
    source,
    resolve: () => {
      called = true;
    }
  });
  assert.equal(called, false);
  assert.equal(out.sha, null);
  assert.deepEqual(out.unresolved.sort(), ['link', path]);
  for (const p of [
    path,
    'package-lock.json',
    '.github/a',
    'src/render/instantview.ts',
    'tools/upstream/a',
    'wrangler.toml'
  ])
    assert.ok(sensitive(p));
  assert.equal(sensitive('docs/readme.md'), false);
});
