import test from 'node:test';
import assert from 'node:assert/strict';
import { sample, preview } from './preview.mjs';

test('preview styles are explicit, labelled and independently selectable', async () => {
  assert.throws(() => sample('unknown'));
  assert.ok(sample('A').elements);
  assert.equal(sample('B').schema, '2.0');
  assert.equal(sample('D').header.subtitle, undefined);
  const sent = [];
  await preview(
    'all-five',
    async card => sent.push(card),
    async () => {}
  );
  assert.deepEqual(
    sent.map(c => c.header.template),
    ['orange', 'orange', 'green', 'orange', 'turquoise']
  );
  for (const c of sent) assert.match(c.header.title.content, /样式测试/);
});

test('signed webhook accepts one interactive object, not a text notification', async t => {
  const old = process.env;
  t.after(() => {
    process.env = old;
  });
  process.env = {
    FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    FEISHU_WEBHOOK_SECRET: 'fixture'
  };
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0 }));
  await preview('B');
  assert.equal(request.mock.callCount(), 1);
  const body = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.ok(body.sign);
  assert.equal(body.msg_type, 'interactive');
  assert.deepEqual(body.card, sample('B'));
});
