// Only manipulate Git objects and a private index. Never check out or run candidate code.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';

const owned = /^(?:\.github|tools\/upstream)(?:\/|$)/;
const restricted =
  /(?:^|\/)\.|auth|credential|secret|token|password|proxy|security|deploy|cookie|account|session|private|crypto|config|keychain|client-key|\.pem$/i;
export function sensitive(path) {
  return (
    restricted.test(path) ||
    /^(?:tools|scripts|test|tests)\/|(?:^|\/)(?:package(?:-lock)?\.json|Dockerfile|docker-compose|wrangler|worker\.|tsconfig|renovate|CODEOWNERS)|(?:\.lock|\.sh|\.ya?ml|\.toml)$|instantview|(?:embed\/status|helpers\/(?:utils|article)|twitter\/fetch)\.ts$/i.test(
      path
    )
  );
}

// Treat installed packages as atomic (version, integrity, resolved URL stay together).
// The root workspace's independent dependency declarations can be merged key-by-key.
function mergeLock(texts) {
  const locks = texts.map(t => JSON.parse(t));
  if (!locks.every(l => l.lockfileVersion === 3 && l.packages?.[''])) return null;
  function combine([before, local, incoming], path) {
    if (equal(local, incoming) || equal(before, incoming)) return local;
    if (equal(before, local)) return incoming;
    if (
      (path[0] === 'packages' && path[1]) ||
      ![before, local, incoming].every(x => x && typeof x === 'object' && !Array.isArray(x))
    ) {
      throw new Error('Overlapping lockfile edits');
    }
    const keys = [...new Set([...Object.keys(incoming), ...Object.keys(local)])];
    if (path.length === 1 && path[0] === 'packages') keys.sort();
    return Object.fromEntries(
      keys.map(k => [
        k,
        combine(
          [before, local, incoming].map(obj => (Object.hasOwn(obj, k) ? obj[k] : undefined)),
          [...path, k]
        )
      ])
    );
  }
  return JSON.stringify(combine(locks, []), null, 2) + '\n';
}

export async function integrate({ cwd, head, base, source, resolve }) {
  if (![head, base, source].every(s => /^[0-9a-f]{40}$/.test(s)))
    throw new Error('Expected full Git commit IDs');
  const dir = mkdtempSync(join(tmpdir(), 'fx-merge-'));
  const env = {
    PATH: process.env.PATH,
    GIT_INDEX_FILE: join(dir, 'index'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_AUTHOR_NAME: 'Slax Sync',
    GIT_COMMITTER_NAME: 'Slax Sync',
    GIT_AUTHOR_EMAIL: 'sync@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: 'sync@users.noreply.github.com'
  };
  const git = (args, input) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      env,
      input,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: 'pipe'
    });
  const conflicts = [],
    unresolved = [];
  let attempts = 0;
  function manual(path) {
    unresolved.push(path);
    conflicts.push({
      path,
      method: 'manual',
      detail: '无法安全自动处理，需维护者检查并手动解决。'
    });
  }
  try {
    for (const incoming of [base, source]) {
      if (git(['merge-base', head, incoming]).trim() === incoming) continue;
      let output,
        hadConflict = false;
      try {
        output = git(['merge-tree', '--write-tree', '-z', head, incoming]);
      } catch (err) {
        if (err.status !== 1 || !err.stdout) throw err;
        hadConflict = true;
        output = err.stdout;
      }
      const [tree, ...records] = output.split('\0');
      if (!/^[a-f0-9]{40}$/.test(tree) || output.includes('\uFFFD'))
        throw new Error('Invalid merge result');
      const stages = new Map();
      while (records[0]) {
        const [, mode, oid, stage, path] = /^(\d+) ([a-f0-9]{40}) ([123])\t(.+)$/s.exec(
          records.shift()
        );
        if (!stages.has(path)) stages.set(path, {});
        stages.get(path)[stage] = { mode, oid };
      }
      records.shift();
      // Complex renames/directory collisions may have no unmerged index stages.
      while (records[0]) {
        const count = Number(records.shift());
        const paths = records.splice(0, count);
        const kind = records.shift();
        records.shift();
        if (
          kind !== 'Auto-merging' &&
          !(
            ['CONFLICT (contents)', 'CONFLICT (modify/delete)'].includes(kind) &&
            paths.length === 1 &&
            stages.has(paths[0])
          )
        )
          manual(paths[0] || 'merge');
      }
      if (hadConflict && !stages.size && !unresolved.length) manual('merge');
      git(['read-tree', tree]);
      // Pin the whole control plane to dev, even for clean additions, renames or deletions.
      const protectedPaths = ['.github', 'tools/upstream'];
      const changed = git([
        'diff',
        '--no-renames',
        '--name-only',
        '-z',
        base,
        tree,
        '--',
        ...protectedPaths
      ]);
      const retained = new Set([
        ...changed.split('\0').filter(Boolean),
        ...[...stages.keys()].filter(p => owned.test(p))
      ]);
      if (retained.size) {
        const current = git(['ls-tree', '-rz', '--name-only', tree, '--', ...protectedPaths]);
        const trusted = git(['ls-tree', '-rz', base, '--', ...protectedPaths]);
        if (current.includes('\uFFFD') || trusted.includes('\uFFFD'))
          throw new Error('Invalid control path');
        if (current)
          git(
            ['update-index', '-z', '--index-info'],
            current
              .split('\0')
              .filter(Boolean)
              .map(path => `0 ${'0'.repeat(40)}\t${path}\0`)
              .join('')
          );
        if (trusted) git(['update-index', '-z', '--index-info'], trusted);
        for (const path of retained)
          conflicts.push({
            path,
            method: 'dev',
            detail: '保留 dev 的自动化与权限配置（含已删除文件），上游改动留待人工审查。'
          });
      }
      for (const [path, parts] of stages) {
        if (owned.test(path) || unresolved.includes(path)) continue;
        const ids = [1, 2, 3].map(n => parts[n]);
        const lock = /^(?:docs\/)?package-lock\.json$/.test(path);
        const ordinary =
          /^(?:src|packages\/atmosphere\/src)\/[\w./-]+\.(?:js|ts)$/.test(path) &&
          !restricted.test(path);
        if (
          !ids.every(p => p?.mode === '100644') ||
          (!lock && !(ordinary && resolve && attempts < 5))
        ) {
          manual(path);
          continue;
        }
        let result, detail;
        try {
          const texts = ids.map(({ oid }) => {
            if (+git(['cat-file', '-s', oid]) > (lock ? 4000000 : 100000))
              throw new Error('Too large');
            const text = git(['cat-file', 'blob', oid]);
            if (/[\0\uFFFD]/.test(text)) throw new Error('Binary');
            return text;
          });
          if (lock) {
            result = mergeLock(texts);
            detail = '三方合并独立依赖项，完整保留各包版本与校验信息，需通过 npm ci 验证。';
          } else {
            attempts++;
            result = await resolve({
              path,
              base: texts[0],
              ours: texts[1],
              theirs: texts[2],
              onResolved: s => {
                detail = s;
              }
            });
          }
        } catch {
          /* Untrusted data or unavailable resolver: leave this path for manual review. */
        }
        if (
          typeof result !== 'string' ||
          !result.trim() ||
          /\0|^(?:<{7}|={7}|>{7}|\|{7})/m.test(result)
        ) {
          manual(path);
          continue;
        }
        const oid = git(['hash-object', '-w', '--stdin'], result).trim();
        git(['update-index', '--add', '--cacheinfo', '100644', oid, path]);
        conflicts.push({
          path,
          method: lock ? 'lockfile' : 'ai',
          detail: detail || 'AI 候选修复，需人工复核。'
        });
      }
      const merged = git(['write-tree']).trim();
      const changes = git(['diff', '--no-renames', '--raw', '-z', base, merged]).split('\0');
      for (let n = 0; n + 1 < changes.length; n += 2) {
        const mode = changes[n].split(' ')[1];
        if (
          !['000000', '100644', '100755'].includes(mode) ||
          /[\x00-\x1f\x7f\uFFFD]/.test(changes[n + 1])
        )
          manual(changes[n + 1]);
      }
      if (unresolved.length) return { sha: null, conflicts, unresolved };
      head = git([
        'commit-tree',
        merged,
        '-p',
        head,
        '-p',
        incoming,
        '-m',
        `Merge ${incoming === base ? 'dev' : 'upstream/main'} ${incoming.slice(0, 12)}`
      ]).trim();
    }
    return { sha: head, conflicts, unresolved };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
