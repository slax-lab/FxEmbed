import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { integrate, sensitive } from './merge.mjs';
import { summarize, resolve, notify } from './services.mjs';
import { card, syncCard } from './cards.mjs';
import { dependencyUpgrade } from './dependency-policy.mjs';

const repo = 'slax-lab/FxEmbed';
const prefix = 'sync/upstream-';
const marker = 'UPSTREAM-BLOCKED.md';
const sha = /^[a-f0-9]{40}$/;
const branchPattern = /^sync\/upstream-\d{8}-[a-f0-9]{8}-[a-f0-9]{8}$/;
const paused = pr => pr.labels.some(l => l.name === 'sync:paused');
const owned = (pr, bot) =>
  pr.user.login === bot &&
  pr.head.repo?.full_name === repo &&
  pr.base.ref === 'dev' &&
  branchPattern.test(pr.head.ref);
const safe = s =>
  String(s)
    .replace(/[<>@`\x00-\x1f]/g, ' ')
    .slice(0, 600);

// The editable PR description is a log, never authority to merge. Authenticate the
// last published head so a human edit, missing state or key rotation stops writes.
function stateTag(data, key) {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  const mac = createHmac('sha256', key)
    .update('sync-v1:' + payload)
    .digest('hex');
  return `<!-- fx-sync:${payload}:${mac} -->`;
}
export function readState(pr, key) {
  const tag = [...(pr.body ?? '').matchAll(/<!-- fx-sync:([\w-]+):[a-f0-9]{64} -->/g)].at(-1);
  if (!tag) return null;
  try {
    const s = JSON.parse(Buffer.from(tag[1], 'base64url'));
    if (stateTag(s, key) !== tag[0] || s.branch !== pr.head.ref || s.head !== pr.head.sha)
      return null;
    return s;
  } catch {
    return null;
  }
}

export function gitAt(cwd) {
  return (args, input) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      input,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 180000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Slax Sync',
        GIT_COMMITTER_NAME: 'Slax Sync',
        GIT_AUTHOR_EMAIL: 'sync@users.noreply.github.com',
        GIT_COMMITTER_EMAIL: 'sync@users.noreply.github.com'
      }
    }).trimEnd();
}

// Do not commit conflict markers or mark upstream as merged when resolution failed.
// A draft checkpoint keeps the last good tree, with a failing sentinel check.
function checkpoint(git, head, source, unresolved) {
  git(['read-tree', head]);
  const blob = git(
    ['hash-object', '-w', '--stdin'],
    `# Upstream integration blocked\n\nTarget: ${source}\n\nNo changes from this round were applied. Resolve the merge manually and remove this file.\n\n${unresolved.map(p => '- ' + safe(p)).join('\n')}\n`
  );
  git(['update-index', '--add', '--cacheinfo', '100644', blob, marker]);
  return git([
    'commit-tree',
    git(['write-tree']),
    '-p',
    head,
    '-m',
    'Record unresolved upstream integration'
  ]);
}

async function active(api, bot) {
  const found = [];
  for (let page = 1; ; page++) {
    const prs = await api('GET', `/pulls?state=open&base=dev&per_page=100&page=${page}`);
    for (const pr of prs) {
      if (pr.head.repo?.full_name !== repo || !pr.head.ref.startsWith(prefix)) continue;
      if (!owned(pr, bot) || found.length)
        throw new Error('Unexpected or multiple active sync PRs');
      found.push(pr);
    }
    if (prs.length < 100) return found[0];
  }
}

export async function checks(api, number, head, base, sleep = wait) {
  for (let i = 0; i < 45; i++) {
    const pr = await api('GET', `/pulls/${number}`);
    if (
      pr.state !== 'open' ||
      pr.head.sha !== head ||
      pr.base.sha !== base ||
      pr.base.ref !== 'dev' ||
      pr.draft ||
      paused(pr)
    )
      return 'PR 或 dev 已变化，需人工确认';
    const { check_runs: runs } = await api('GET', `/commits/${head}/check-runs?per_page=100`);
    const required = ['policy', 'build', 'Run eslint scanning', 'test'].map(name =>
      runs.find(r => r.name === name && r.app.id === 15368)
    );
    if (required.some(r => r?.conclusion && r.conclusion !== 'success')) return 'CI 未通过';
    if (
      required.every(r => r?.conclusion === 'success') &&
      pr.mergeable &&
      pr.mergeable_state === 'clean'
    )
      return null;
    await sleep(15000);
  }
  return 'CI 等待超时或合并条件不满足';
}

export async function sync({
  cwd,
  base,
  source,
  client,
  dry = false,
  auto = false,
  key,
  send = notify,
  describe = summarize,
  solver = resolve,
  sleep,
  retry = false,
  origin = `https://github.com/${repo}.git`
}) {
  if (![base, source].every(x => sha.test(x))) throw new Error('Invalid tips');
  const git = gitAt(cwd);
  const { api, bot, push } = client ?? {};
  const pr = dry ? null : await active(api, bot);
  const prior = pr && readState(pr, key);
  if (pr && (paused(pr) || !prior)) {
    if (!paused(pr))
      await send(
        card({
          number: pr.number,
          title: '已暂停同步',
          color: 'blue',
          stats: `PR #${pr.number} · dev`,
          lead: '检测到人工提交或同步状态缺失。',
          next: '请检查分支，必要时手动完成同步。'
        })
      );
    return { status: 'paused' };
  }
  const branch =
    pr?.head.ref ??
    `${prefix}${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${source.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const head = pr?.head.sha ?? base;
  if (pr) {
    git(['fetch', '--no-tags', origin, `refs/heads/${branch}`]);
    if (git(['rev-parse', 'FETCH_HEAD']) !== head) throw new Error('PR head moved');
    if (prior.source === source && !(retry && prior.blocked)) return { status: 'unchanged' };
    if (git(['merge-base', prior.source, source]) !== prior.source)
      throw new Error('Upstream history changed');
  }
  const total = Number(git(['rev-list', '--count', `${base}..${source}`]));
  if (!total) return { status: 'unchanged' };
  if (total > 500) throw new Error('Unusually large or rewritten upstream history');
  const from = prior?.source ?? base;
  const range = `${from}..${source}`;
  const count = Number(git(['rev-list', '--count', range]));
  const files = git(['diff', '--no-renames', '--name-only', '-z', `${base}...${source}`])
    .split('\0')
    .filter(Boolean);
  if (files.includes(marker) || git(['ls-tree', base, '--', marker]))
    throw new Error('Reserved checkpoint path');
  const commits = git(['log', '--format=%s', range]);
  let anchor = head;
  if (prior?.blocked) {
    git(['read-tree', head]);
    git(['update-index', '--index-info'], `0 ${'0'.repeat(40)}\t${marker}\n`);
    anchor = git([
      'commit-tree',
      git(['write-tree']),
      '-p',
      head,
      '-m',
      'Retry upstream integration'
    ]);
  }
  const result = await integrate({
    cwd,
    head: anchor,
    base,
    source,
    resolve: dry ? undefined : solver
  });
  const { conflicts, unresolved } = result;
  // Only remove the manifest gate for a verified dependency-only candidate.
  const dependencyOnly =
    !conflicts.length && !!result.sha && dependencyUpgrade(git, base, result.sha, files);
  const risk = dependencyOnly ? [] : files.filter(sensitive);
  if (files.length > 100) risk.push('large change');
  const blocked = !result.sha;
  const reasons = [
    pr && '存量 PR 追加',
    conflicts.length && '合并冲突或保留 Slax 配置',
    risk.length && '敏感路径',
    blocked && '冲突未解决',
    !auto && '自动合并未启用'
  ].filter(Boolean);
  const report = {
    base,
    source,
    count,
    total,
    files,
    conflicts,
    unresolved,
    risk,
    reasons,
    dependencyOnly
  };
  if (dry) return { ...report, status: 'preview', candidate: result.sha };
  const next = result.sha ?? checkpoint(git, head, source, unresolved);
  if (!blocked && git(['diff', '--name-only', base, next, '--', '.github', 'tools/upstream']))
    throw new Error('Control paths changed');
  const summary = await describe({ commits, files });
  if (summary.startsWith('上游提交摘要（原始标题节选')) reasons.push('AI 摘要不可用');
  const round = (prior?.round ?? 0) + 1;
  const state = stateTag({ branch, head: next, source, round, blocked }, key);
  const title = `sync: ${total} upstream commits into dev (${source.slice(0, 8)})`;
  const details = conflicts
    .map(c => `- \`${safe(c.path)}\` (${c.method}): ${safe(c.detail)}`)
    .join('\n');
  const section = `### 第 ${round} 轮 · ${new Date().toISOString().slice(0, 10)} · [${source.slice(0, 8)}](https://github.com/FxEmbed/FxEmbed/commit/${source})\n新增 ${count}，累计 ${total} 个提交。${blocked ? '**未应用本轮代码：需人工解决并移除 UPSTREAM-BLOCKED.md。**' : ''}\n\n${summary}\n\n${details || '无 Git 冲突。'}\n\n${reasons.length ? '仅人工合并：' + reasons.join('、') : '仅本轮 CI 成功且基线未变时可自动合并。'}\n\n${state}`;
  const intro =
    '## FxEmbed/FxEmbed:main → slax-lab/FxEmbed:dev\n\n使用 Merge Commit。添加 `sync:paused` 暂停机器人写入。';
  const body = `${pr?.body ?? intro}\n\n${section}`;
  if (body.length > 64000) throw new Error('PR history full; review manually');
  if (pr) {
    const latest = await api('GET', `/pulls/${pr.number}`);
    if (
      latest.state !== 'open' ||
      latest.head.sha !== head ||
      latest.body !== pr.body ||
      paused(latest)
    )
      return { status: 'paused' };
  }
  await push(cwd, next, branch, pr?.head.sha);
  if (pr) {
    const current = await api('GET', `/pulls/${pr.number}`);
    if (current.body !== pr.body || current.state !== 'open')
      throw new Error('PR changed while publishing');
  }
  const published = pr
    ? await api('PATCH', `/pulls/${pr.number}`, { title, body })
    : await api('POST', '/pulls', { title, body, head: branch, base: 'dev', draft: blocked });
  const { number } = published;
  let problem;
  if (!blocked) {
    problem = await checks(api, number, next, base, sleep);
    if (problem) reasons.push(problem);
  }
  // This is the only merge call. Never resume auto-merge for an existing PR,
  // even if labels or the editable body are changed after creation.
  if (!pr && !reasons.length) {
    const latest = await active(api, bot);
    if (
      latest?.number !== number ||
      latest.head.sha !== next ||
      latest.base.sha !== base ||
      paused(latest) ||
      latest.body?.replaceAll('\r\n', '\n') !== body ||
      latest.draft
    )
      reasons.push('合并前状态变化');
    else {
      const merged = await api('PUT', `/pulls/${number}/merge`, {
        sha: next,
        merge_method: 'merge'
      });
      if (!merged.merged) reasons.push('GitHub 拒绝合并');
    }
  }
  const status = reasons.length ? 'manual' : 'merged';
  if (status === 'manual') {
    const labels = ['upstream-sync', 'sync:manual-review'];
    if (pr) labels.push('sync:updated');
    if (conflicts.length) labels.push('sync:conflict');
    if (conflicts.some(c => c.method === 'ai')) labels.push('sync:ai-resolved');
    if (risk.length) labels.push('sync:sensitive');
    if (blocked) labels.push('sync:blocked');
    if (reasons.includes('CI 未通过')) labels.push('sync:ci-failed');
    // Informational only; never let label permissions suppress the notification.
    await api('POST', `/issues/${number}/labels`, { labels }).catch(() =>
      console.warn('Cannot add sync labels')
    );
  }
  const changed = git(['diff', '--name-only', '-z', base, next]).split('\0').filter(Boolean).length;
  await send(
    syncCard({
      number,
      count,
      total,
      files: changed,
      conflicts,
      unresolved,
      summary,
      merged: status === 'merged',
      updated: !!pr,
      problem
    })
  );
  return { ...report, status, number };
}

export async function cleanup({ client, cwd, commit, send = notify }) {
  if (!sha.test(commit)) throw new Error('Invalid merge SHA');
  const { api, bot, remove } = client;
  const prs = await api('GET', `/commits/${commit}/pulls`);
  for (const pr of prs) {
    if (!owned(pr, bot) || !pr.merged_at || pr.merge_commit_sha !== commit) continue;
    const merged = await api('GET', `/pulls/${pr.number}`);
    if (merged.merged_by?.login && merged.merged_by.login !== bot) {
      const summaries = [
        ...(merged.body ?? '').matchAll(/^### 第 [^\n]+\n[^\n]+\n\n([\s\S]*?)\n\n/gm)
      ]
        .map(match => safe(match[1]))
        .join('\n')
        .slice(-2600);
      await send(
        card({
          number: pr.number,
          title: '已手动合入 dev',
          color: 'green',
          stats: `PR #${pr.number} · 变更 ${merged.changed_files} 个文件`,
          lead: '**上游更新**',
          summary: summaries,
          next: '无需处理，部署状态请查看 Actions。'
        })
      );
    }
    try {
      const ref = await api('GET', `/git/ref/heads/${pr.head.ref}`);
      if (ref.object.sha === pr.head.sha) await remove(cwd, pr.head.ref, pr.head.sha);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
}
