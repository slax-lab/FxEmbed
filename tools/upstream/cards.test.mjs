import test from 'node:test';
import assert from 'node:assert/strict';
import { syncCard } from './cards.mjs';

const input = {
  number: 11,
  count: 27,
  total: 27,
  files: 6,
  conflicts: [...Array(4).fill({ method: 'dev' }), { method: 'lockfile' }],
  unresolved: [],
  summary: '依赖更新'
};
test('review card uses actual PR file count and groups resolutions', () => {
  const card = syncCard(input);
  assert.equal(card.header.template, 'orange');
  assert.equal(card.header.subtitle.content, '27 个提交 · 变更 6 个文件 · 5 项已处理');
  assert.match(JSON.stringify(card), /Slax 配置 4 项，合并依赖锁文件 1 项/);
});
test('blocked and failed checks cannot announce success', () => {
  for (const extra of [{ unresolved: ['a.ts'] }, { problem: 'CI 未通过' }]) {
    const card = syncCard({ ...input, ...extra });
    assert.equal(card.header.template, 'red');
    assert.doesNotMatch(JSON.stringify(card), /CI 4\/4 通过/);
  }
});
test('untrusted incremental summaries are bounded plain text', () => {
  const card = syncCard({
    ...input,
    updated: true,
    count: 2,
    summary: '<at id=all> [link](https://example.com)\n' + '长'.repeat(20000)
  });
  assert.match(card.header.subtitle.content, /本轮 \+2/);
  assert.equal(card.body.elements[1].text.tag, 'plain_text');
  assert.doesNotMatch(JSON.stringify(card), /<at|example.com/);
  assert.ok(Buffer.byteLength(JSON.stringify(card)) < 18000);
});
