import { isDeepStrictEqual as equal } from 'node:util';

const groups = ['dependencies', 'devDependencies'];
const version = /^([~^]?)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function upgrade(oldValue, newValue) {
  if (typeof oldValue !== 'string' || typeof newValue !== 'string') return false;
  const a = version.exec(oldValue),
    b = version.exec(newValue);
  return !!(
    a &&
    b &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    (+b[3] > +a[3] || (b[3] === a[3] && +b[4] > +a[4]))
  );
}

function manifest(before, after) {
  const expected = structuredClone(before);
  let changes = 0;
  for (const group of groups) {
    for (const [name, oldValue] of Object.entries(before[group] ?? {})) {
      const next = after[group]?.[name];
      if (oldValue === next) continue;
      if (!upgrade(oldValue, next)) return false;
      expected[group][name] = next;
      changes++;
    }
  }
  return changes > 0 && equal(expected, after);
}

// Existing packages may upgrade, or an already locked artifact may be nested
// elsewhere by npm deduplication. Never run npm or candidate code in this job.
function lock(before, after, workspaces) {
  const { packages: old, ...a } = before,
    { packages: next, ...b } = after;
  if (a.lockfileVersion !== 3 || !equal(a, b) || !old?.[''] || !next?.['']) return false;
  const known = new Map();
  for (const [path, item] of Object.entries(old)) {
    if (!Object.hasOwn(next, path)) return false;
    const name = path.split('node_modules/').at(-1);
    if (item.resolved) known.set(`${name}:${item.resolved}`, item);
  }
  for (const [path, item] of Object.entries(next)) {
    const prior = old[path];
    if (equal(prior, item)) continue;
    if (workspaces.has(path)) {
      if (!manifest(prior, item) || !groups.every(k => equal(item[k], workspaces.get(path)[k])))
        return false;
      continue;
    }
    if (
      !/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/.test(
        path
      )
    )
      return false;
    const name = path.split('node_modules/').at(-1);
    if (
      !/^\d+\.\d+\.\d+$/.test(item.version) ||
      item.hasInstallScript ||
      item.link ||
      item.inBundle ||
      item.resolved !==
        `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${item.version}.tgz` ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)
    )
      return false;
    if (!prior) {
      if (!equal(known.get(`${name}:${item.resolved}`), item)) return false;
      continue;
    }
    if (!upgrade(prior.version, item.version) || prior.integrity === item.integrity) return false;
    const allowed = [
      'version',
      'integrity',
      'resolved',
      'dependencies',
      'peerDependencies',
      'optionalDependencies'
    ];
    const expected = { ...prior };
    for (const key of allowed) if (Object.hasOwn(item, key)) expected[key] = item[key];
    if (!equal(expected, item)) return false;
    for (const group of allowed.slice(3)) {
      const prev = prior[group] ?? {},
        current = item[group] ?? {};
      if (!equal(Object.keys(prev).sort(), Object.keys(current).sort())) return false;
      for (const [dep, v] of Object.entries(current)) {
        if (prev[dep] === v) continue;
        if (typeof v !== 'string' || typeof prev[dep] !== 'string') return false;
        const prefix =
          group === 'peerDependencies' && v.startsWith('>=') && prev[dep].startsWith('>=') ? 2 : 0;
        if (!upgrade(prev[dep].slice(prefix), v.slice(prefix))) return false;
      }
    }
  }
  for (const [path, pkg] of workspaces) {
    if (equal(old[path], next[path])) return false;
    for (const group of groups) {
      for (const [name, spec] of Object.entries(pkg[group] ?? {})) {
        if (old[path][group]?.[name] === spec) continue;
        const local = `${path}/node_modules/${name}`;
        const installed = (path && next[local]) || next[`node_modules/${name}`];
        if (!installed || installed.version !== spec.replace(/^[~^]/, '')) return false;
      }
    }
  }
  return true;
}

export function dependencyUpgrade(git, base, head, files) {
  if (
    !files.length ||
    files.length > 100 ||
    !files.every(p => /^(?:docs\/|packages\/atmosphere\/)?package(?:-lock)?\.json$/.test(p))
  )
    return false;
  try {
    const changed = git(['diff', '--no-renames', '--name-only', '-z', base, head])
      .split('\0')
      .filter(Boolean);
    if (!equal(changed, files)) return false;
    const read = (ref, path) => JSON.parse(git(['show', `${ref}:${path}`]));
    const plans = new Map();
    for (const path of files.filter(p => p.endsWith('package.json'))) {
      const next = read(head, path);
      if (!manifest(read(base, path), next)) return false;
      const target = path.startsWith('docs/') ? 'docs/package-lock.json' : 'package-lock.json';
      if (!plans.has(target)) plans.set(target, new Map());
      plans.get(target).set(path.startsWith('packages/') ? 'packages/atmosphere' : '', next);
    }
    const locks = files.filter(p => p.endsWith('package-lock.json'));
    return (
      locks.length > 0 &&
      locks.length === plans.size &&
      locks.every(p => plans.has(p) && lock(read(base, p), read(head, p), plans.get(p)))
    );
  } catch {
    return false;
  }
}
