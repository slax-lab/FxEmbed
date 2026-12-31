import { pathToFileURL } from 'node:url';
import { createClient } from './github.mjs';
import { checkModel, notify } from './services.mjs';

export async function diagnose(
  service,
  { client = createClient, model = checkModel, send = notify, env = process.env } = {}
) {
  if (service === 'github-app') {
    const { api } = await client();
    const { object } = await api('GET', '/git/ref/heads/dev');
    if (!/^[a-f0-9]{40}$/.test(object?.sha)) throw new Error('Invalid dev tip');
    await api('GET', '/pulls?state=open&base=dev&per_page=1');
    await api('GET', `/commits/${object.sha}/check-runs?per_page=1`);
  } else if (service === 'deepseek') {
    await model();
  } else if (service === 'feishu') {
    const status = value =>
      ({ success: '通过', failure: '失败', skipped: '未测试' })[value] ?? '未知';
    const flag = value => (value === 'true' ? '开启' : '关闭');
    await send(
      `🧪 FxEmbed · 连通性测试（未同步代码）\nGitHub App：${status(env.APP_RESULT)}\nDeepSeek：${status(env.AI_RESULT)}\n定时同步：${flag(env.SYNC_ENABLED)} · 自动合并：${flag(env.SYNC_AUTO_MERGE)}\nslax-lab/FxEmbed → dev`
    );
  } else throw new Error('Unknown diagnostic');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = process.argv[2];
  try {
    await diagnose(service);
    console.log(`${service}: passed`);
  } catch (error) {
    const status = Number.isInteger(error?.status)
      ? `HTTP ${error.status}`
      : 'check configuration and service availability';
    console.error(`::error::${service} failed: ${status}`);
    process.exitCode = 1;
  }
}
