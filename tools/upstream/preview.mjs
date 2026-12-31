import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { previewCard } from './services.mjs';

const styles = { A: 'orange', B: 'orange', C: 'green', D: 'orange', E: 'turquoise' };
const plain = content => ({ tag: 'plain_text', content });
const md = content => ({ tag: 'markdown', content });
export function sample(id) {
  if (!Object.hasOwn(styles, id)) throw new Error('Invalid style');
  const merged = id === 'C' || id === 'E';
  const header = {
    template: styles[id],
    title: plain(`【样式测试 ${id}】FxEmbed · ${merged ? '同步成功（模拟）' : '待人工合并'}`)
  };
  const stats = merged
    ? '8 个提交 · 变更 6 个文件 · CI 全部通过'
    : '27 个提交 · 变更 6 个文件 · 5 处冲突已处理';
  if (id !== 'D') header.subtitle = plain(stats);
  const elements = [
    ...(id === 'D' ? [md(stats)] : []),
    md(merged ? '**模拟自动合入 dev · 无需操作**' : '**PR #11 · 依赖更新**　✅ CI 4/4 通过'),
    md(
      merged
        ? '**本轮更新**\n• 修复文章封面显示异常\n• 优化媒体缓存，更新 Wrangler'
        : '**本轮更新**　Hono、Wrangler、AWS SDK 和文档依赖。\n**冲突处理**　保留 Slax 的 4 项工作流配置，合并 1 个依赖锁文件。'
    ),
    { tag: 'hr' },
    md(
      merged
        ? '**下一步**　无需处理，仅预览样式，未实际合并。\n[查看仓库](https://github.com/slax-lab/FxEmbed)'
        : '**下一步**　仅预览样式，请勿合并测试中的 PR。\n[查看 PR #11](https://github.com/slax-lab/FxEmbed/pull/11)　·　[查看文件差异](https://github.com/slax-lab/FxEmbed/pull/11/files)'
    )
  ];
  return id === 'A'
    ? { header, elements }
    : { schema: '2.0', header, body: { direction: 'vertical', elements } };
}

export async function preview(selection, send = previewCard, pause = wait) {
  const ids = selection === 'all-five' ? Object.keys(styles) : [selection];
  const failed = [];
  for (const id of ids) {
    const card = sample(id);
    try {
      await send(card);
      console.log(`Card ${id}: accepted`);
    } catch {
      failed.push(id);
      console.error(`Card ${id}: not confirmed`);
    }
    if (id !== ids.at(-1)) await pause(1600);
  }
  if (failed.length) throw new Error(`Unconfirmed styles: ${failed.join(', ')}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await preview(process.env.PREVIEW);
