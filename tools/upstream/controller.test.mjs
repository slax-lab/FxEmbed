import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sync, cleanup, gitAt } from './controller.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'controller-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = gitAt(cwd);
  git(['init', '--bare', '.']);
  function commit(parent, file, text) {
    git(['read-tree', parent || '--empty']);
    const oid = git(['hash-object', '-w', '--stdin'], text + '\n');
    git(['update-index', '--add', '--cacheinfo', '100644', oid, file]);
    return git([
      'commit-tree',
      git(['write-tree']),
      ...(parent ? ['-p', parent] : []),
      '-m',
      'Example update'
    ]);
  }
  const root = commit(null, 'src/a.ts', 'old');
  const base = commit(root, 'src/a.ts', 'local');
  const source = commit(root, 'src/b.ts', 'new');
  const f = {
    cwd,
    git,
    root,
    base,
    source,
    commit,
    messages: [],
    creates: 0,
    merges: 0,
    pushes: 0
  };
  const bot = 'sync[bot]';
  const client = {
    bot,
    async push(dir, head, branch, expected) {
      assert.equal(dir, cwd);
      assert.equal(expected, f.pr?.head.sha);
      git(['update-ref', `refs/heads/${branch}`, head, expected ?? '0'.repeat(40)]);
      f.head = head;
      f.pushes++;
      if (f.pr) f.pr.head.sha = head;
    },
    async api(method, path, data) {
      if (path.startsWith('/pulls?')) return f.pr ? [structuredClone(f.pr)] : [];
      if (path === '/issues/1/labels') {
        f.labels = data.labels;
        return [];
      }
      if (path === '/pulls' && method === 'POST') {
        f.creates++;
        f.pr = {
          number: 1,
          html_url: 'https://example.org/pr/1',
          user: { login: bot },
          state: 'open',
          mergeable: true,
          mergeable_state: 'clean',
          labels: [],
          ...data,
          head: { sha: f.head, ref: data.head, repo: { full_name: 'slax-lab/FxEmbed' } },
          base: { ref: data.base, sha: base }
        };
        return f.pr;
      }
      if (path === '/pulls/1') {
        if (method === 'PATCH') Object.assign(f.pr, data);
        return f.pr;
      }
      if (path.includes('/check-runs'))
        return {
          check_runs: ['build', 'test', 'Run eslint scanning', 'policy'].map(name => ({
            name,
            conclusion: f.fail ? 'failure' : 'success',
            app: { id: 15368 }
          }))
        };
      if (path === '/pulls/1/merge') {
        assert.deepEqual(data, { sha: f.head, merge_method: 'merge' });
        f.merges++;
        return { merged: true };
      }
      assert.fail(method + path);
    }
  };
  f.client = client;
  f.run = (extra = {}) =>
    sync({
      cwd,
      origin: cwd,
      base,
      source,
      auto: true,
      key: 'test',
      client,
      send: async s => f.messages.push(s),
      solver: async () => null,
      describe: async () => '更新摘要',
      ...extra
    });
  return f;
}

test('clean first round merges once; no new commits produce no notification', async t => {
  const f = fixture(t);
  assert.equal((await f.run({ source: f.root })).status, 'unchanged');
  assert.equal(f.messages.length, 0);
  assert.equal((await f.run()).status, 'merged');
  assert.equal(f.merges, 1);
  assert.match(JSON.stringify(f.messages[0]), /更新摘要/);
  assert.equal(f.messages[0].header.template, 'green');
});
test('existing PR appends history without gaining auto-merge after CI recovery', async t => {
  const f = fixture(t);
  f.fail = true;
  assert.equal((await f.run()).status, 'manual');
  f.fail = false;
  const original = f.pr.body;
  const head = f.head;
  assert.equal((await f.run()).status, 'unchanged');
  const source = f.commit(f.source, 'src/c.ts', 'more');
  assert.equal((await f.run({ source })).status, 'manual');
  assert.ok(f.pr.body.startsWith(original));
  assert.match(f.pr.body, /第 2 轮/);
  assert.equal(f.creates, 1);
  assert.equal(f.merges, 0);
  assert.equal(f.messages.length, 2);
  f.git(['merge-base', '--is-ancestor', head, f.head]);
});
test('unresolved round creates a non-mergeable checkpoint and later retries on same PR', async t => {
  const f = fixture(t);
  const source = f.commit(f.root, 'src/a.ts', 'incoming');
  assert.equal((await f.run({ source })).status, 'manual');
  assert.equal(f.pr.draft, true);
  assert.ok(f.labels.includes('sync:blocked'));
  assert.match(f.git(['show', `${f.head}:UPSTREAM-BLOCKED.md`]), /src\/a.ts/);
  assert.equal(f.git(['merge-base', f.head, source]), f.root);
  const later = f.commit(source, 'src/b.ts', 'next');
  await f.run({
    source: later,
    solver: async ({ onResolved }) => {
      onResolved('保留两边');
      return 'both\n';
    }
  });
  assert.equal(f.git(['show', `${f.head}:src/a.ts`]), 'both');
  assert.equal(f.git(['ls-tree', f.head, '--', 'UPSTREAM-BLOCKED.md']), '');
  assert.match(f.pr.body, /保留两边/);
  assert.equal(f.creates, 1);
  assert.equal(f.merges, 0);
});
test('pause, manual commits, and lost authenticated state never overwrite a PR', async t => {
  const f = fixture(t);
  await f.run({ auto: false });
  f.pr.labels = [{ name: 'sync:paused' }];
  assert.equal((await f.run()).status, 'paused');
  f.pr.labels = [];
  f.pr.head.sha = f.root;
  assert.equal((await f.run()).status, 'paused');
  f.pr.head.sha = f.head;
  f.pr.body = 'edited';
  assert.equal((await f.run()).status, 'paused');
  assert.equal(f.pushes, 1);
});
test('sensitive changes and AI repairs never auto-merge', async t => {
  const f = fixture(t);
  await f.run({ source: f.commit(f.root, 'tools/new.js', 'script') });
  assert.equal(f.merges, 0);
  const g = fixture(t);
  await g.run({
    source: g.commit(g.root, 'src/a.ts', 'upstream'),
    solver: async () => 'resolved\n'
  });
  assert.equal(g.merges, 0);
});
test('cleanup only deletes a merged bot branch whose tip still matches', async t => {
  const f = fixture(t);
  await f.run();
  Object.assign(f.pr, { merged_at: 'today', merge_commit_sha: f.base });
  let deleted = 0;
  let tip = f.base;
  const client = {
    ...f.client,
    api: async (_, path) => (path.includes('/pulls') ? [f.pr] : { object: { sha: tip } }),
    remove: async () => deleted++
  };
  const clean = () => cleanup({ client, cwd: f.cwd, commit: f.base });
  await clean();
  assert.equal(deleted, 0);
  tip = f.head;
  await clean();
  assert.equal(deleted, 1);
});
