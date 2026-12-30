import childProcess from 'node:child_process';
import { sign } from 'node:crypto';

const repository = 'slax-lab/FxEmbed';
const root = `/repos/${repository}`;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function appJwt(id, key) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const claims = encode({ iss: id, iat: now - 60, exp: now + 540 });
  const data = `${header}.${claims}`;
  try {
    return `${data}.${sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
  } catch {
    throw new Error('Invalid SYNC_APP_PRIVATE_KEY; expected a GitHub App PEM');
  }
}

async function request(bearer, method, path, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${bearer}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000)
  });
  // Never echo GitHub error bodies, headers, JWTs or installation tokens.
  if (!response.ok) {
    throw Object.assign(new Error(`GitHub ${method} ${path.split('?')[0]}: ${response.status}`), {
      status: response.status
    });
  }
  return response.status === 204 ? null : response.json();
}

function git(cwd, args, token) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_NO_REPLACE_OBJECTS: '1'
      },
      timeout: 180_000,
      stdio: ['ignore', 'ignore', 'ignore', token ? 'pipe' : 'ignore']
    });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            token
              ? 'GitHub push failed; check remote head and App permissions'
              : 'Not a fast-forward update'
          )
        );
    });
    if (token) {
      // One-shot credential helper: do not persist the token or expose it via argv/env.
      child.stdio[3].on('error', err => {
        if (err.code !== 'EPIPE') reject(err);
      });
      child.stdio[3].end(`username=x-access-token\npassword=${token}\n\n`);
    }
  });
}

export async function createClient() {
  const { SYNC_APP_ID: id, SYNC_APP_PRIVATE_KEY: key, SYNC_APP_SLUG: slug } = process.env;
  if (!id || !key || !slug)
    throw new Error('Set SYNC_APP_ID, SYNC_APP_PRIVATE_KEY and SYNC_APP_SLUG');
  const jwt = appJwt(id, key);
  const app = await request(jwt, 'GET', '/app');
  if (app.slug !== slug || String(app.id) !== id) throw new Error('Unexpected GitHub App identity');
  const installation = await request(jwt, 'GET', `${root}/installation`);
  if (installation.app_id !== app.id || !Number.isSafeInteger(installation.id)) {
    throw new Error('Unexpected GitHub App installation');
  }
  const { token } = await request(
    jwt,
    'POST',
    `/app/installations/${installation.id}/access_tokens`,
    {
      repositories: ['FxEmbed'],
      permissions: { contents: 'write', pull_requests: 'write', checks: 'read' }
    }
  );
  if (!token || /\s/.test(token)) throw new Error('Missing or invalid installation token');

  function api(method, path, body) {
    const route = path.split('?')[0];
    if (!/^\/[\w./-]+$/.test(route) || route.split('/').includes('..')) {
      throw new Error('Invalid repository API path');
    }
    return request(token, method, `${root}${path}`, body);
  }

  const oid = /^[0-9a-f]{40}$/;
  const syncBranch = /^sync\/upstream-[a-zA-Z0-9_-]+$/;

  async function push(cwd, sha, branch, expectedHead = '') {
    if (
      !syncBranch.test(branch) ||
      !oid.test(sha) ||
      (expectedHead !== '' && !oid.test(expectedHead))
    ) {
      throw new Error('Invalid sync push target');
    }
    // Pair ancestry validation with a compare-and-swap lease. Empty means create only.
    if (expectedHead) await git(cwd, ['merge-base', '--is-ancestor', expectedHead, sha]);
    await updateRef(cwd, branch, expectedHead, sha);
  }

  async function remove(cwd, branch, expectedHead) {
    if (!syncBranch.test(branch) || !oid.test(expectedHead)) {
      throw new Error('Invalid sync deletion target');
    }
    await updateRef(cwd, branch, expectedHead, '');
  }

  async function updateRef(cwd, branch, expectedHead, sha) {
    const ref = `refs/heads/${branch}`;
    await git(
      cwd,
      [
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!f() { if test "$1" = get; then cat <&3; fi; }; f',
        '-c',
        'http.followRedirects=false',
        'push',
        '--no-follow-tags',
        '--recurse-submodules=no',
        `--force-with-lease=${ref}:${expectedHead}`,
        `https://github.com/${repository}.git`,
        `${sha}:${ref}`
      ],
      token
    );
  }

  return { api, push, remove, bot: `${slug}[bot]` };
}
