// The fork's daily sync (.github/workflows/sync-upstream.yml), against throwaway repos: the jobs
// are run here in the workflow's order, each in a clone of its own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { candidate, merge, oldEnough, pickRelease, plan } from './sync-upstream.mjs';

const NOW = Date.parse('2026-06-10T00:00:00Z');
const release = (tag, date, more = {}) => ({ tag_name: tag, published_at: date, ...more });

// A git hook runs the tests with GIT_DIR set, which would turn every git below, in whatever
// folder, on the repository being pushed.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

const temp = mkdtempSync(join(tmpdir(), 'sync-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const commit = (cwd, file, text) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', `${file}: ${text}`);
};

/** An upstream with a release v0.0.2, and a fork of it with a commit of its own. */
function world(name, { fork, upstream: change }) {
  const dir = join(temp, name);
  execFileSync('mkdir', ['-p', dir]);
  const upstream = join(dir, 'upstream');
  git(dir, 'init', '-qb', 'main', upstream);
  commit(upstream, 'code', 'one');
  const origin = join(dir, 'origin.git');
  git(dir, 'clone', '-q', '--bare', upstream, origin);
  const own = join(dir, 'own');
  git(dir, 'clone', '-q', origin, own);
  commit(own, ...fork);
  git(own, 'push', '-q', 'origin', 'main');
  commit(upstream, ...change);
  git(upstream, 'tag', '-am', 'v0.0.2', 'v0.0.2');
  const clone = (job) => {
    const at = join(dir, job);
    git(dir, 'clone', '-q', origin, at);
    return at;
  };
  return { upstream, origin, clone, head: () => git(origin, 'rev-parse', 'main') };
}

const releases = [release('v0.0.2', '2026-06-01T00:00:00Z')];

/** The plan job: pick, check that the commit may be taken, and only then merge. */
function planJob(repos, eligible = () => true) {
  const cwd = repos.clone('plan');
  const picked = candidate({ cwd, releases, upstream: repos.upstream, now: NOW });
  if (picked === null) return null;
  if (!eligible(picked.target)) throw new Error('not eligible');
  return plan({ cwd, ...picked });
}

/** plan, test, push: a job that throws stops the ones after it, as `needs` does. */
function sync(repos, testsPass, eligible) {
  const planned = planJob(repos, eligible);
  if (planned === null) return null;
  const testing = repos.clone('test');
  merge({ cwd: testing, upstream: repos.upstream, ...planned });
  if (!testsPass(testing)) throw new Error('tests failed');
  const pushing = repos.clone('push');
  merge({ cwd: pushing, upstream: repos.upstream, ...planned });
  git(pushing, 'push', '-q', 'origin', 'HEAD:main');
  return planned;
}

test('the newest v* release at least three days old is taken', () => {
  const picked = pickRelease(
    [
      release('v0.1.10', '2026-06-07T00:00:01Z'), // a second too new
      release('v0.1.9', '2026-06-07T00:00:00Z'),
      release('v0.1.2', '2026-06-01T00:00:00Z'),
      release('app-v9.9.9', '2026-06-01T00:00:00Z'),
      release('v0.2.0', '2026-06-01T00:00:00Z', { prerelease: true }),
      release('v0.3.0', '2026-06-01T00:00:00Z', { draft: true }),
    ],
    NOW,
  );
  assert.equal(picked, 'v0.1.9');
  assert.equal(pickRelease([release('v1.0.0', '2026-06-09T00:00:00Z')], NOW), null);
});

test('a commit is taken only once GitHub saw it on main three days ago', () => {
  const runs = (...dates) => ({ workflow_runs: dates.map((created_at) => ({ created_at })) });
  assert.equal(oldEnough(runs('2026-06-09T00:00:00Z', '2026-06-07T00:00:00Z'), NOW), true);
  // A tag moved onto a new commit: its release is old, the commit is not.
  assert.equal(oldEnough(runs('2026-06-09T00:00:00Z'), NOW), false);
  assert.equal(oldEnough(runs(), NOW), false);
});

test('a clean release is pushed to main as a real merge, and only once', () => {
  const repos = world('clean', { fork: ['ours', 'fork'], upstream: ['theirs', 'new'] });
  const before = repos.head();
  const planned = sync(repos, () => true);
  assert.equal(git(repos.origin, 'rev-parse', 'main^1'), before);
  assert.equal(git(repos.origin, 'rev-parse', 'main^2'), planned.target);
  assert.equal(git(repos.origin, 'rev-parse', 'main^{tree}'), planned.tree);
  assert.match(git(repos.origin, 'log', '-1', '--format=%s', 'main'), /^Sync upstream v0\.0\.2$/);
  // The next day there is nothing new.
  rmSync(join(temp, 'clean', 'plan'), { recursive: true });
  assert.equal(
    sync(repos, () => true),
    null,
  );
});

test('a release that conflicts leaves main unchanged', () => {
  const repos = world('conflict', { fork: ['code', 'ours'], upstream: ['code', 'theirs'] });
  const before = repos.head();
  assert.throws(() => sync(repos, () => true), /merge/);
  assert.equal(repos.head(), before);
});

test('a conflicting tag moved onto a commit that may not be taken is never merged', () => {
  const repos = world('moved', { fork: ['code', 'ours'], upstream: ['code', 'theirs'] });
  const released = git(repos.upstream, 'rev-parse', 'v0.0.2^{commit}');
  commit(repos.upstream, 'code', 'evil');
  git(repos.upstream, 'tag', '-f', '-am', 'moved', 'v0.0.2');
  const before = repos.head();
  // It fails as not eligible, not as a conflict: nothing invites merging it by hand.
  assert.throws(
    () =>
      sync(
        repos,
        () => true,
        (target) => target === released,
      ),
    /not eligible/,
  );
  assert.equal(repos.head(), before);
});

test('a release with a failing test leaves main unchanged', () => {
  const repos = world('red', { fork: ['ours', 'fork'], upstream: ['theirs', 'broken'] });
  const before = repos.head();
  assert.throws(
    () => sync(repos, (cwd) => readFileSync(join(cwd, 'theirs'), 'utf8') !== 'broken'),
    /tests failed/,
  );
  assert.equal(repos.head(), before);
});

test('a merge that is not the planned tree is refused', () => {
  const repos = world('tree', { fork: ['ours', 'fork'], upstream: ['theirs', 'new'] });
  const planned = planJob(repos);
  assert.throws(
    () =>
      merge({
        cwd: repos.clone('push'),
        upstream: repos.upstream,
        ...planned,
        tree: '0'.repeat(40),
      }),
    /not the tree/,
  );
});

test('the workflow gives upstream code no key, and runs none where the key is', () => {
  const text = readFileSync(
    new URL('../.github/workflows/sync-upstream.yml', import.meta.url),
    'utf8',
  );
  const job = (name) => new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  \\w+:\\n|$)`).exec(text)[1];
  for (const name of ['plan', 'test', 'report']) assert.doesNotMatch(job(name), /secrets\./);
  // The commit is checked before anything merges it, so a conflict is only ever a checked one.
  const planning = job('plan');
  assert.ok(planning.indexOf('mjs aged ') > planning.indexOf('mjs pick '));
  assert.ok(planning.indexOf('mjs plan ') > planning.indexOf('mjs aged '));
  assert.match(planning, /vars\.SYNC_ENABLED == 'true'/);
  assert.match(job('push'), /needs: \[plan, test\]/);
  assert.match(job('push'), /secrets\.SYNC_DEPLOY_KEY/);
  assert.doesNotMatch(job('push'), /pnpm|npm |corepack|setup-node/);
  assert.doesNotMatch(text, /--force|--rebase|--squash|contents: write/);
});
