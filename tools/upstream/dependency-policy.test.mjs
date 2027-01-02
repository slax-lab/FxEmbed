import test from 'node:test';
import assert from 'node:assert/strict';
import { dependencyUpgrade } from './dependency-policy.mjs';

function example(version, integrity) {
  const manifest = { dependencies: { lib: `^${version}` }, scripts: { build: 'build' } };
  const item = {
    version,
    resolved: `https://registry.npmjs.org/lib/-/lib-${version}.tgz`,
    integrity: `sha512-${integrity.repeat(86)}==`
  };
  const lock = {
    lockfileVersion: 3,
    packages: { '': { dependencies: manifest.dependencies }, 'node_modules/lib': item }
  };
  return { manifest, item, lock };
}
function check(edit, version = '1.3.0', files = ['package-lock.json', 'package.json']) {
  const before = example('1.2.0', 'A'),
    after = example(version, 'B');
  edit(after, before);
  return dependencyUpgrade(
    ([cmd, key]) => {
      if (cmd === 'diff') return files.join('\0');
      const data = key.startsWith('base:') ? before : after;
      return JSON.stringify(key.endsWith('package.json') ? data.manifest : data.lock);
    },
    'base',
    'next',
    files
  );
}
test('accept stable patch/minor changes, not majors, downgrades or prereleases', () => {
  for (const version of ['1.2.1', '1.3.0']) assert.ok(check(() => {}, version));
  for (const version of ['1.2.0', '1.1.9', '2.0.0', '1.3.0-beta'])
    assert.equal(
      check(() => {}, version),
      false
    );
});
test('keep scripts, sources, package lists, metadata and invalid locks manual', () => {
  for (const edit of [
    x => (x.manifest.scripts.build = 'different'),
    x => (x.manifest.dependencies.extra = '1.0.0'),
    x => delete x.manifest.dependencies.lib,
    x => (x.manifest.dependencies.lib = '~1.3.0'),
    x => (x.item.hasInstallScript = true),
    x => (x.item.integrity = 'missing'),
    x => (x.item.resolved = 'https://example.org/lib.tgz'),
    x => (x.lock.lockfileVersion = 2),
    x => delete x.lock.packages['node_modules/lib'],
    x => (x.lock.packages['node_modules/extra'] = x.item),
    x => (x.item.dependencies = { extra: '^1.0.0' }),
    x => (x.manifest.dependencies.lib = '^1.4.0')
  ])
    assert.equal(check(edit), false, String(edit));
  assert.equal(
    check(() => {}, '1.3.0', ['package.json']),
    false
  );
  assert.equal(
    check(() => {}, '1.3.0', ['package-lock.json', 'package.json', 'src/app.ts']),
    false
  );
});
