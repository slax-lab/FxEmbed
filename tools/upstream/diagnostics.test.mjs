import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnose } from './diagnostics.mjs';

test('App probe is read-only and does not touch other services', async () => {
  const routes = [];
  const api = async (method, path) => {
    assert.equal(method, 'GET');
    routes.push(path);
    return { object: { sha: 'a'.repeat(40) } };
  };
  await diagnose('github-app', {
    client: async () => ({ api }),
    model: assert.fail,
    send: assert.fail
  });
  assert.equal(routes.length, 3);
  await assert.rejects(diagnose('publish'));
});
test('AI probe rejects fallback, invalid output and non-OK responses', async t => {
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { DEEPSEEK_API_KEY: 'fixture' };
  const req = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('private error', { status: 402 })
  );
  await assert.rejects(
    diagnose('deepseek'),
    e => e.status === 402 && !e.message.includes('private')
  );
  const output = summary =>
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary }) } }]
    });
  req.mock.mockImplementation(async () => output('English'));
  await assert.rejects(diagnose('deepseek'));
  req.mock.mockImplementation(async () => output('修复图片说明'));
  await diagnose('deepseek');
});
test('Feishu probe only reports statuses and never echoes config', async () => {
  const messages = [];
  await diagnose('feishu', {
    env: {
      APP_RESULT: 'failure',
      AI_RESULT: 'skipped',
      SYNC_ENABLED: 'true',
      SYNC_AUTO_MERGE: 'private'
    },
    send: async text => messages.push(text)
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].header.template, 'red');
  assert.match(JSON.stringify(messages[0]), /失败.*未测试.*开启.*关闭/);
  assert.doesNotMatch(JSON.stringify(messages[0]), /private/);
});
