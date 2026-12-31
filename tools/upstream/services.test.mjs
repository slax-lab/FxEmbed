import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { notify, resolve, summarize } from './services.mjs';

const env = process.env;
beforeEach(() => {
  process.env = {
    PATH: env.PATH,
    DEEPSEEK_API_KEY: 'test-only',
    FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    FEISHU_WEBHOOK_SECRET: 'dummy'
  };
});
afterEach(() => {
  process.env = env;
});
const answer = obj =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(obj) } }]
  });
const conflict = {
  path: 'src/foo.ts',
  base: 'old\na\nb\nc\nbase\n',
  ours: 'old\na\nb\nc\nlocal\n',
  theirs: 'new\na\nb\nc\nupstream\n'
};

test('summary sanitizes untrusted claims and falls back without a key', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () =>
    answer({ summary: '修复 @user <tag> https://example.org' })
  );
  const data = { commits: 'feature\nfix', files: ['file'] };
  assert.equal(await summarize(data), '修复 ＠user ＜tag＞ 链接');
  delete process.env.DEEPSEEK_API_KEY;
  assert.match(await summarize(data), /feature\n- fix/);
  assert.equal(request.mock.callCount(), 1);
});

test('only conflict hunks are replaced, preserving upstream clean edits', async t => {
  let explanation;
  const request = t.mock.method(globalThis, 'fetch', async () =>
    answer({ resolutions: [{ id: 0, text: 'resolved' }], explanation: '保留本地修改' })
  );
  assert.equal(
    await resolve({
      ...conflict,
      onResolved: text => {
        explanation = text;
      }
    }),
    'new\na\nb\nc\nresolved\n'
  );
  assert.equal(explanation, '保留本地修改');
  assert.equal(request.mock.callCount(), 1);
});

test('fails closed on protected paths, leaked tokens or malformed output', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () =>
    answer({ resolutions: [], explanation: 'bad' })
  );
  for (const path of ['.github/workflows/deploy.yml', 'src/../bad.ts', 'src/credentials.ts'])
    assert.equal(await resolve({ ...conflict, path }), null);
  assert.equal(await resolve({ ...conflict, ours: 'sk-1234567890123456789' }), null);
  assert.equal(request.mock.callCount(), 0);
  assert.equal(await resolve(conflict), null);
  assert.equal(request.mock.callCount(), 2);
});

test('Feishu uses a timestamp-keyed signature and prevents mentions', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0 }));
  await notify('<at user_id="all">all</at>');
  const body = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.equal(body.sign, createHmac('sha256', `${body.timestamp}\ndummy`).digest('base64'));
  assert.doesNotMatch(body.content.text, /<at/);
  process.env.FEISHU_WEBHOOK_URL = 'https://example.org/';
  await assert.rejects(notify('test'), /invalid Feishu/);
  assert.equal(request.mock.callCount(), 1);
});
