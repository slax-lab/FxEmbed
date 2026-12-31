import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createClient } from './github.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const secret = 'dummy-installation-token';
const target = 'sync/upstream-20261230-adfdd581';
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);

function setup(t, slug = 'sync-app') {
  const env = {
    SYNC_APP_ID: '123',
    SYNC_APP_SLUG: slug,
    SYNC_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
  for (const [name, value] of Object.entries(env)) {
    const old = process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
    process.env[name] = value;
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, origin } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    const bearer = options.headers.Authorization.slice(7);
    if (bearer !== secret) {
      const [header, body, signature] = bearer.split('.');
      assert.ok(
        verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${body}`),
          publicKey,
          Buffer.from(signature, 'base64url')
        )
      );
      const payload = JSON.parse(Buffer.from(body, 'base64url'));
      assert.equal(payload.iss, '123');
      assert.ok(payload.exp - payload.iat <= 600);
      if (pathname === '/app') return Response.json({ id: 123, slug: 'sync-app' });
      if (pathname === '/repos/slax-lab/FxEmbed/installation')
        return Response.json({ app_id: 123, id: 7 });
      assert.equal(pathname, '/app/installations/7/access_tokens');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), {
        repositories: ['FxEmbed'],
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read' }
      });
      return Response.json({ token: secret });
    }
    assert.ok(pathname.startsWith('/repos/slax-lab/FxEmbed/'));
    if (pathname.endsWith('/missing')) return new Response(secret, { status: 404 });
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ url });
  });
}

test('authenticates only the requested GitHub App', async t => {
  setup(t, 'other-app');
  await assert.rejects(createClient(), /identity/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('scopes REST routes, preserves query and status, and suppresses error bodies', async t => {
  setup(t);
  const { bot, api } = await createClient();
  assert.equal(bot, 'sync-app[bot]');
  for (const route of [
    '/pulls?state=open&base=dev&per_page=100',
    `/commits/${head}/check-runs?per_page=100`
  ]) {
    const response = await api('GET', route);
    assert.equal(response.url, `https://api.github.com/repos/slax-lab/FxEmbed${route}`);
  }
  assert.equal(await api('DELETE', '/git/refs/heads/sync/upstream-x'), null);
  await assert.rejects(
    api('GET', '/missing'),
    err => err.status === 404 && !err.message.includes(secret)
  );
  assert.throws(() => api('GET', '/../outside'), /Invalid/);
  assert.throws(() => api('GET', '/%2e%2e/outside'), /Invalid/);
});

test('uses a one-shot credential pipe, validates ancestry and guards concurrent edits', async t => {
  setup(t);
  const { push } = await createClient();
  const calls = [];
  let status = 0;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(command, 'git');
    assert.ok(!JSON.stringify([args, options]).includes(secret));
    assert.ok(!('SYNC_APP_PRIVATE_KEY' in options.env));
    const child = new EventEmitter();
    child.stdio = [null, null, null, new PassThrough()];
    calls.push({ args, pipe: child.stdio[3] });
    queueMicrotask(() => child.emit('close', status));
    return child;
  });
  await assert.rejects(push('.', head, 'dev'), /Invalid/);
  await assert.rejects(push('.', head, `${target}:main`), /Invalid/);
  await assert.rejects(push('.', 'HEAD', target), /Invalid/);
  assert.equal(calls.length, 0);
  await push('.', head, target);
  assert.ok(calls[0].args.includes(`--force-with-lease=refs/heads/${target}:`));
  assert.equal(calls[0].args.at(-1), `${head}:refs/heads/${target}`);
  assert.equal(calls[0].args.at(-2), 'https://github.com/slax-lab/FxEmbed.git');
  assert.equal(calls[0].pipe.read().toString(), `username=x-access-token\npassword=${secret}\n\n`);
  await push('.', head, target, base);
  assert.deepEqual(calls[1].args.slice(-4), ['merge-base', '--is-ancestor', base, head]);
  assert.ok(calls[2].args.includes(`--force-with-lease=refs/heads/${target}:${base}`));
  status = 1;
  await assert.rejects(push('.', head, target, base), /fast-forward/);
  assert.equal(calls.length, 4);
});

test('deletes only an exact sync branch with a matching lease', async t => {
  setup(t);
  const { remove } = await createClient();
  let status = 0;
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.stdio = [null, null, null, new PassThrough()];
    queueMicrotask(() => child.emit('close', status));
    return child;
  });
  await assert.rejects(remove('.', 'main', head), /Invalid/);
  await assert.rejects(remove('.', `${target}:main`, head), /Invalid/);
  await assert.rejects(remove('.', target, ''), /Invalid/);
  await assert.rejects(remove('.', target), /Invalid/);
  assert.equal(spawn.mock.callCount(), 0);
  await remove('.', target, head);
  assert.deepEqual(spawn.mock.calls[0].arguments[1].slice(-3), [
    `--force-with-lease=refs/heads/${target}:${head}`,
    'https://github.com/slax-lab/FxEmbed.git',
    `:refs/heads/${target}`
  ]);
  status = 1;
  await assert.rejects(remove('.', target, head), /push failed/);
  assert.equal(spawn.mock.callCount(), 2);
});
