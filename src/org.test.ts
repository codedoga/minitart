// The "all repositories" option (ORG-RUNNERS.md): the organization's runners, for every private
// repo its runner group allows. With it off, minitart is as it is without org.ts.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GitHubClient as RepoClient, type Fetch } from './github/client.ts';
import type { Repo } from './github/types.ts';
import { Home } from './home.ts';
import { MemoryHistory } from './history.ts';
import { Manager } from './manager.ts';
import { connect, GitHubClient } from './org.ts';
import { defaultSettings } from './settings.ts';
import { FakeGitHub, FakeTart } from './testing/fakes.ts';

interface Group {
  visibility: 'all' | 'private' | 'selected';
  allows_public_repositories: boolean;
}

/** A GitHub with one organization, one runner group and `repos` the App is installed on. */
function org(group: Group, repos: Repo[], selected: string[] = [], name = 'Default') {
  const calls: { method: string; path: string; search: string; body: unknown }[] = [];
  const warnings: string[] = [];
  const runs: { id: number; status: string }[] = [];
  const old: { id: number; status: string }[] = [];
  let now = 0;
  const answers: Record<string, (search: URLSearchParams) => unknown> = {
    'GET /orgs/octo/actions/runner-groups': () => ({
      runner_groups: [{ id: 7, name: 'Default', ...group }],
    }),
    'GET /orgs/octo/actions/runner-groups/7/repositories': () => ({
      repositories: selected.map((full_name) => ({ full_name })),
    }),
    'POST /orgs/octo/actions/runners/generate-jitconfig': () => ({
      runner: { id: 5 },
      encoded_jit_config: 'jit',
    }),
    'GET /repos/octo/app/actions/runs': (search) => ({
      workflow_runs: search.has('status')
        ? [...runs, ...old].filter((run) => run.status === search.get('status'))
        : runs,
    }),
    'GET /repos/octo/app/actions/runs/9/jobs': () => ({
      jobs: [['macos'], ['self-hosted', 'macOS'], ['sand', 'macos'], ['ubuntu-latest']].map(
        (labels, id) => ({ id, run_id: 9, name: 'x', status: 'queued', created_at: 'x', labels }),
      ),
    }),
    'GET /repos/octo/app/actions/runs/9': () => ({ id: 9 }),
  };
  const fetch: Fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: pathname, search, body });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    const found = answers[`${method} ${pathname}`];
    return found
      ? Response.json(found(new URLSearchParams(search)))
      : Response.json({ message: 'no' }, { status: 404 });
  };
  const client = new GitHubClient({ repos: async () => repos, token: async () => 'ghs_x' }, fetch, {
    group: name,
    warn: (text) => warnings.push(text),
    now: () => now,
  });
  const names = async () => (await client.repos()).map((repo) => repo.fullName);
  return { client, calls, warnings, names, runs, old, advance: (ms: number) => (now += ms) };
}

const repos: Repo[] = [
  { fullName: 'octo/app', private: true },
  { fullName: 'octo/api', private: true },
  { fullName: 'octo/public', private: false },
];
const all: Group = { visibility: 'all', allows_public_repositories: false };

test("a runner is the organization's, in the runner group, never a repository's", async () => {
  const { client, calls } = org(all, repos);
  const runner = await client.registerRunner('octo/app', 'minitart-macos-0a1b2c', ['macos']);
  assert.deepEqual(runner, { runnerId: 5, jitConfig: 'jit' });
  const posted = calls.find((call) => call.method === 'POST');
  assert.equal(posted?.path, '/orgs/octo/actions/runners/generate-jitconfig');
  assert.deepEqual(posted?.body, {
    name: 'minitart-macos-0a1b2c',
    runner_group_id: 7,
    labels: ['macos'],
    work_folder: '_work',
  });
  await client.removeRunner('octo/app', 5);
  assert.equal(calls.at(-1)?.path, '/orgs/octo/actions/runners/5');
});

test('all repositories: every private one the runner group allows, and never a public one', async () => {
  assert.deepEqual(await org(all, repos).names(), ['octo/app', 'octo/api']);
  const some: Group = { visibility: 'selected', allows_public_repositories: false };
  assert.deepEqual(await org(some, repos, ['octo/api', 'octo/public']).names(), ['octo/api']);
});

test('a group that allows public repos serves nothing: its runner could get a public job', async () => {
  const { names, warnings, client, calls } = org(
    { ...all, allows_public_repositories: true },
    repos,
  );
  assert.deepEqual(await names(), []);
  assert.match(warnings[0] ?? '', /allows public repositories/);
  await assert.rejects(client.registerRunner('octo/app', 'x', []), /allows public/);
  assert.ok(!calls.some((call) => call.method === 'POST'));
});

test('no runner group, or no organization: nothing is served, and it says so', async () => {
  const missing = org(all, repos, [], 'mac');
  assert.deepEqual(await missing.names(), []);
  assert.match(missing.warnings[0] ?? '', /octo.*no runner group "mac"/);
  await assert.rejects(missing.client.registerRunner('octo/app', 'x', []), /no runner group "mac"/);
  const user = org(all, [{ fullName: 'mona/app', private: true }]);
  assert.deepEqual(await user.names(), []);
  assert.match(user.warnings[0] ?? '', /mona.*organization/);
});

test('a repo with nothing going on costs one read, at most every 60 seconds', async () => {
  const { client, calls, runs, advance } = org(all, repos);
  assert.deepEqual(await client.activeRuns('octo/app'), []);
  const full = calls.length;
  advance(30_000);
  assert.deepEqual(await client.activeRuns('octo/app'), []);
  assert.equal(calls.length, full);
  advance(30_000);
  assert.deepEqual(await client.activeRuns('octo/app'), []);
  assert.equal(calls.length, full + 1);
  runs.push({ id: 9, status: 'queued' });
  advance(60_000);
  assert.deepEqual(await client.activeRuns('octo/app'), [9]);
  const busy = calls.length;
  advance(5000);
  assert.deepEqual(await client.activeRuns('octo/app'), [9]);
  assert.equal(calls.length, busy + full, 'a busy repo is read every round, as upstream reads it');
});

test('a run the newest hundred leave out is still found, within ten minutes', async () => {
  const { client, advance, old } = org(all, repos);
  await client.activeRuns('octo/app');
  // A re-run of an old run: only the lists by status show it.
  old.push({ id: 3, status: 'queued' });
  advance(60_000);
  assert.deepEqual(await client.activeRuns('octo/app'), []);
  advance(10 * 60_000);
  assert.deepEqual(await client.activeRuns('octo/app'), [3]);
  advance(5000);
  assert.deepEqual(await client.activeRuns('octo/app'), [3], 'and stays found');
});

test("the label `macos` alone asks for this Mac, as the organization's workflows say it", async () => {
  const { client } = org(all, repos);
  assert.deepEqual(
    (await client.jobs('octo/app', 9)).map((job) => job.labels),
    [
      ['macos', 'minitart-macos'],
      ['self-hosted', 'macOS', 'minitart-macos'],
      ['sand', 'macos'],
      ['ubuntu-latest'],
    ],
  );
});

test("a runner's date is asked of the organization: the App has no repo administration", async () => {
  const { client, calls } = org(all, repos);
  await assert.rejects(client.runnerDeprecation('octo/app', '2.337.0'));
  assert.equal(calls[0]?.path, '/orgs/octo/actions/runners/deprecations/2.337.0');
  await assert.rejects(client.runnerDeprecation('octo/app', '../x'), /Not a runner version/);
});

function scratch(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-org-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('connect keeps an App the owner has, and turns the option on', async (t) => {
  const dir = scratch(t);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyFile = join(dir, 'key.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const home = new Home(join(dir, 'home'));
  const said = await connect(home, 42, keyFile, 'Default', async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/app') {
      return Response.json({ slug: 'made-up', html_url: 'https://github.com/apps/made-up' });
    }
    return Response.json(pathname === '/app/installations' ? [] : {});
  });
  assert.match(said, /made-up.*0 private repos/);
  assert.doesNotMatch(said, /PRIVATE KEY/);
  assert.equal(statSync(home.path('app.json')).mode & 0o777, 0o600);
  assert.deepEqual(home.readJson('org.json'), { runnerGroup: 'Default' });
});

test('without org.json, what GitHub is asked is what upstream asks', async (t) => {
  const before = process.env['MINITART_HOME'];
  process.env['MINITART_HOME'] = scratch(t);
  t.after(() => {
    if (before === undefined) delete process.env['MINITART_HOME'];
    else process.env['MINITART_HOME'] = before;
  });
  const asked = async (Client: typeof RepoClient) => {
    const calls: unknown[] = [];
    const client = new Client(
      { repos: async () => repos, token: async () => 'ghs_x' },
      async (url, init) => {
        calls.push([url, init?.method ?? 'GET', init?.headers, init?.body]);
        return Response.json({
          runner: { id: 5 },
          encoded_jit_config: 'jit',
          workflow_runs: [],
          jobs: [{ id: 1, run_id: 9, name: 'x', status: 'queued', labels: ['macos'] }],
        });
      },
    );
    const results = [
      await client.repos(),
      await client.activeRuns('octo/app'),
      await client.activeRuns('octo/app'),
      await client.jobs('octo/app', 9),
      await client.registerRunner('octo/app', 'x', ['macos']),
      await client.removeRunner('octo/app', 5),
      await client.runnerDeprecation('octo/app', '2.337.0').catch(String),
    ];
    return { calls, results };
  };
  assert.deepEqual(await asked(GitHubClient), await asked(RepoClient));
});

test('with the option on, no repo is turned on by hand, and a runner may take any one’s job', async () => {
  const machine = { cpus: 15, memoryBytes: 64 * 1024 ** 3 };
  const github = new FakeGitHub();
  github.repoList = [
    { fullName: 'octo/app', private: true, served: true },
    { fullName: 'octo/api', private: true, served: true },
  ];
  const tart = new FakeTart();
  tart.addImage('minitart-base-macos');
  const manager = new Manager({
    github: () => github,
    tart,
    network: 'softnet',
    settings: defaultSettings(machine),
    saveSettings: () => {},
    history: new MemoryHistory(),
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
  });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const first = github.queue('octo/app', ['minitart-macos']);
  await manager.tick();
  await settle();
  const [vm] = tart.runners();
  assert.ok(vm);
  // The runner takes a job of the other repo, as an organization's runner can.
  const other = github.queue('octo/api', ['minitart-macos']);
  other.status = 'in_progress';
  other.runnerName = vm;
  github.complete(first, 'cancelled');
  await manager.tick();
  const [seen] = manager.snapshot().vms;
  assert.deepEqual([seen?.repo, seen?.status, seen?.job?.id], ['octo/api', 'running', other.id]);
  assert.deepEqual(
    manager.snapshot().repos.map((repo) => [repo.state, repo.fixed]),
    [
      ['watching', true],
      ['watching', true],
    ],
  );
  await manager.stop();
});
