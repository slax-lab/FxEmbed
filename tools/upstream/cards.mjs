const root = 'https://github.com/slax-lab/FxEmbed';
const plain = content => ({ tag: 'plain_text', content });
const md = content => ({ tag: 'markdown', content });

// External summaries are plain text, never instructions, mentions or links.
function summaryText(value) {
  return String(value || '')
    .split('\n')
    .filter(
      line =>
        !/private key|github_pat_|gh[pousr]_|sk-[\w-]{16,}|token\s*[:=]|secret\s*[:=]|password\s*[:=]|api[_-]?key\s*[:=]/i.test(
          line
        )
    )
    .join('\n')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '[链接已省略]')
    .replace(/[<>@\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim()
    .slice(0, 420);
}

export function card({
  title,
  color,
  stats,
  lead,
  summary,
  details,
  next,
  number,
  failed = false
}) {
  const url = Number.isSafeInteger(number) ? `${root}/pull/${number}` : null;
  const run = process.env.GITHUB_RUN_ID;
  const links = url
    ? `[查看 PR #${number}](${url})　·　${failed ? `[查看检查](${url}/checks)` : `[查看文件差异](${url}/files)`}`
    : `[查看运行记录](${root}/actions${/^\d+$/.test(run) ? `/runs/${run}` : ''})`;
  const elements = [md(lead)];
  const text = summaryText(summary);
  if (text) elements.push({ tag: 'div', text: plain(text) });
  if (details) elements.push(md(details));
  elements.push({ tag: 'hr' }, md(`**下一步**　${next}\n${links}`));
  return {
    schema: '2.0',
    header: { template: color, title: plain(`FxEmbed · ${title}`), subtitle: plain(stats) },
    body: { direction: 'vertical', elements }
  };
}

export function syncCard({
  number,
  count,
  total,
  files,
  conflicts,
  unresolved,
  summary,
  merged,
  updated,
  problem
}) {
  const blocked = unresolved.length > 0;
  const failed = problem === 'CI 未通过';
  const title = blocked
    ? '冲突待解决'
    : failed
      ? 'CI 未通过'
      : merged
        ? '已自动合入 dev'
        : updated
          ? '待审核 PR 已更新'
          : '待人工合并';
  const stats = [updated ? `本轮 +${count} · 累计 ${total} 个提交` : `${total} 个提交`];
  if (!blocked) stats.push(`变更 ${files} 个文件`);
  if (blocked) stats.push(`${unresolved.length} 项未解决`);
  else if (conflicts.length) stats.push(`${conflicts.length} 项已处理`);
  const treatments = [
    ['dev', '沿用 Slax 配置'],
    ['lockfile', '合并依赖锁文件'],
    ['ai', 'AI 修复']
  ].flatMap(([method, label]) => {
    const n = conflicts.filter(c => c.method === method).length;
    return n ? [`${label} ${n} 项`] : [];
  });
  return card({
    number,
    failed,
    title,
    color: blocked || failed ? 'red' : merged ? 'green' : 'orange',
    stats: stats.join(' · '),
    summary,
    lead: `**PR #${number} · 上游更新**　${blocked ? '本轮代码未应用' : problem || '✅ CI 4/4 通过'}`,
    details: blocked
      ? '**冲突处理**　已保留 PR，未解决的文件见 PR 描述。'
      : treatments.length
        ? `**冲突处理**　${treatments.join('，')}。`
        : '',
    next: merged
      ? '无需处理，部署状态请查看 Actions。'
      : blocked
        ? '请手动解决冲突。'
        : problem
          ? '请查看 PR 和检查结果。'
          : '请复核变更后手动合入 dev。'
  });
}
