import { pathToFileURL } from 'node:url';
import { createClient } from './github.mjs';
import { checkModel, notify } from './services.mjs';
import { card } from './cards.mjs';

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
    const failed = [env.APP_RESULT, env.AI_RESULT].includes('failure');
    await send(
      card({
        title: '连通性测试',
        color: failed ? 'red' : 'blue',
        stats: 'slax-lab/FxEmbed · 未同步代码',
        lead: `**GitHub App**　${status(env.APP_RESULT)}\n**DeepSeek**　${status(env.AI_RESULT)}\n**飞书机器人**　签名消息测试`,
        details: `定时同步：${flag(env.SYNC_ENABLED)} · 自动合并：${flag(env.SYNC_AUTO_MERGE)}`,
        next: failed ? '请查看失败步骤。' : '无需处理。'
      })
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
