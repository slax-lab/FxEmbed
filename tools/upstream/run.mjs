import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from './github.mjs';
import { cleanup, gitAt, sync } from './controller.mjs';
import { notify } from './services.mjs';
import { card } from './cards.mjs';

const env = process.env;
// Late Friday deliveries must not start a weekend sync. Manual runs and cleanup still work.
if (env.GITHUB_EVENT_NAME === 'schedule') {
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short'
  }).format();
  if (day === 'Sat' || day === 'Sun') {
    console.log('Skipping delayed schedule on a Shanghai weekend');
    process.exit(0);
  }
}
const dry = process.argv[2] === '--dry-run';
const cwd = mkdtempSync(join(tmpdir(), 'fx-sync-'));
let stage = 'preflight';
try {
  const git = gitAt(cwd);
  git(['init', '--bare', '.']);
  if (
    !dry &&
    (process.argv[2] !== '--publish' ||
      env.GITHUB_REPOSITORY !== 'slax-lab/FxEmbed' ||
      env.GITHUB_REF !== 'refs/heads/dev' ||
      !['schedule', 'workflow_dispatch', 'push'].includes(env.GITHUB_EVENT_NAME))
  )
    throw new Error('Unsafe dispatch');
  if (!dry && (!env.FEISHU_WEBHOOK_URL || !env.FEISHU_WEBHOOK_SECRET))
    throw new Error('Configure signed Feishu notifications');
  stage = 'GitHub App authentication';
  const client = dry ? null : await createClient();
  if (!dry && env.GITHUB_EVENT_NAME === 'push') {
    stage = 'merged branch cleanup';
    await cleanup({ client, cwd, commit: env.GITHUB_SHA });
  } else {
    stage = 'fetch';
    const fetchTip = (owner, branch) => {
      git([
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        `https://github.com/${owner}/FxEmbed.git`,
        `refs/heads/${branch}`
      ]);
      return git(['rev-parse', 'FETCH_HEAD']);
    };
    const base = fetchTip('slax-lab', 'dev');
    if (!dry && base !== env.GITHUB_SHA) throw new Error('Stale controller');
    const source = fetchTip('FxEmbed', 'main');
    stage = 'upstream integration';
    const report = await sync({
      cwd,
      base,
      source,
      client,
      dry,
      key: env.SYNC_APP_PRIVATE_KEY,
      auto: env.SYNC_AUTO_MERGE === 'true',
      retry: env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    });
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  process.exitCode = 1;
  console.error(`Sync failed: ${stage} (${error.status ?? 'error'})`);
  if (dry) console.error(error.message);
  else if (env.FEISHU_WEBHOOK_URL && env.FEISHU_WEBHOOK_SECRET) {
    await notify(
      card({
        title: '同步任务异常',
        color: 'red',
        stats: 'slax-lab/FxEmbed · dev',
        lead: `**失败阶段**　${stage}`,
        next: '请检查运行记录和当前 PR 状态。'
      })
    ).catch(() => console.error('Feishu delivery failed'));
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
