// The "all repositories" option (ORG-RUNNERS.md): the organization's runners, for every private
// repo its runner group allows. With it off, minitart is as it is without org.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAppCredentials } from './github/app.ts';
import { GitHubClient as RepoClient, type Fetch } from './github/client.ts';
import type { Repo } from './github/types.ts';
import { Home } from './home.ts';
import { MemoryHistory } from './history.ts';
import { Manager } from './manager.ts';
import { GitHubClient } from './org.ts';
import { LABELS, route } from './schedule.ts';
import { defaultSettings } from './settings.ts';
import { FakeGitHub, FakeTart } from './testing/fakes.ts';

interface Group {
  visibility: 'all' | 'private' | 'selected';
  allows_public_repositories: boolean;
}

/** A GitHub with one organization, one runner group and `repos` the App is installed on. */
function org(
  group: object,
  repos: Repo[],
  selected: string[] = [],
  name = 'Default',
  labels?: unknown,
) {
  const calls: { method: string; path: string; search: string; body: unknown }[] = [];
  const warnings: string[] = [];
  const runs: { id: number; status: string }[] = [];
  const old: { id: number; status: string }[] = [];
  let now = 0;
  /** The `runs-on` of each job of run 9. */
  const asks = [['macos'], ['self-hosted', 'macOS'], ['sand', 'macos'], ['ubuntu-latest']];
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
      jobs: asks.map((labels, id) => ({
        id,
        run_id: 9,
        name: 'x',
        status: 'queued',
        created_at: 'x',
        labels,
      })),
    }),
    'GET /repos/octo/app/actions/runs/9': () => ({ id: 9 }),
    ...Object.fromEntries(
      repos.map((repo) => [`GET /repos/${repo.fullName}`, () => ({ private: repo.private })]),
    ),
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
    labels,
    warn: (text) => warnings.push(text),
    now: () => now,
  });
  const names = async () => (await client.repos()).map((repo) => repo.fullName);
  const advance = (ms: number) => (now += ms);
  return { client, calls, warnings, names, asks, runs, old, advance, now: () => now };
}

const repos: Repo[] = [
  { fullName: 'octo/app', private: true },
  { fullName: 'octo/api', private: true },
  { fullName: 'octo/public', private: false },
];
const all: Group = { visibility: 'all', allows_public_repositories: false };

test("a runner is the organization's, in the runner group, never a repository's", async () => {
  const { client, calls } = org(all, repos);
  const runner = await client.registerRunner('octo/app', 'minitart-macos-0a1b2c', [
    ...LABELS.macos,
  ]);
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

test('no Linux runner is registered: it would take `self-hosted` jobs', async () => {
  const { client, calls } = org(all, repos);
  await assert.rejects(client.registerRunner('octo/app', 'x', [...LABELS.linux]), /Linux/);
  assert.ok(!calls.some((call) => call.method === 'POST'));
});

test('only `macos`, the one label the runner has, asks for this Mac', async () => {
  const { client, asks } = org(all, repos);
  asks.length = 0;
  asks.push(
    ['macOS'],
    ['self-hosted'],
    ['self-hosted', 'macos'],
    ['minitart-macos'],
    ['macos', 'Minitart-macOS'],
    ['minitart-linux'],
    ['sand', 'macos'],
    [],
  );
  assert.deepEqual(
    (await client.jobs('octo/app', 9)).map((job) => route(job.labels)),
    ['macos', null, null, null, null, null, null, null],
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

/** The setup block of ORG-RUNNERS.md, run as pasted: no `-e` from outside, in a made-up HOME. */
function setup(
  t: { after: (fn: () => void) => void },
  existing: string[] = [],
  key = true,
  keyName = 'key.pem',
  edited = true,
) {
  const dir = scratch(t);
  const keyFile = join(dir, keyName);
  if (key) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
  }
  // Not `new Home` yet: it makes folders, and what the block leaves behind is what is checked.
  const made = join(dir, '.minitart');
  for (const name of existing) {
    mkdirSync(made, { recursive: true });
    writeFileSync(join(made, name), `old ${name}`);
  }
  const doc = readFileSync(new URL('../ORG-RUNNERS.md', import.meta.url), 'utf8');
  const script = /```bash\n(\(\n[\s\S]*?)```/.exec(doc)?.[1];
  assert.ok(script, 'the setup block');
  const filled = script
    .replace('<id>', '42')
    .replace('<slug>', 'made-up')
    .replace('<file>', keyFile);
  const { status } = spawnSync('bash', ['-c', edited ? filled : script], {
    env: { ...process.env, HOME: dir },
  });
  const files = existsSync(made) ? readdirSync(made).sort() : [];
  // Read before `new Home`, which sets it itself.
  const mode = existsSync(made) ? statSync(made).mode & 0o777 : null;
  return { status, files, mode, home: new Home(made) };
}

test('the documented setup keeps an App the owner has, for the owner only', (t) => {
  const { status, home, files, mode } = setup(t);
  assert.equal(status, 0);
  assert.deepEqual(files, ['app.json', 'org.json']);
  assert.equal(mode, 0o700);
  assert.equal(statSync(home.path('app.json')).mode & 0o777, 0o600);
  assert.equal(statSync(home.path('org.json')).mode & 0o777, 0o600);
  assert.equal(parseAppCredentials(home.readJson('app.json'))?.appId, 42);
  assert.deepEqual(home.readJson('org.json'), { runnerGroup: 'Default' });
});

test('a setup that fails says so, replaces no file and creates neither', (t) => {
  const cases: [string[], boolean][] = [
    [[], false],
    [['app.json'], false],
    [['app.json'], true],
    [['org.json'], true],
  ];
  for (const [existing, key] of cases) {
    const what = `${existing.join() || 'no files'}, ${key ? 'a key' : 'no key'}`;
    const { status, home, files } = setup(t, existing, key);
    assert.notEqual(status, 0, what);
    assert.deepEqual(files, existing, what);
    for (const name of existing) {
      assert.equal(readFileSync(home.path(name), 'utf8'), `old ${name}`, what);
    }
  }
});

test('the documented setup takes a key path with a space and parentheses', (t) => {
  const { status, files } = setup(t, [], true, 'app (1).pem');
  assert.equal(status, 0);
  assert.deepEqual(files, ['app.json', 'org.json']);
});

test('the documented setup run with its placeholders unedited creates neither file', (t) => {
  const { status, files } = setup(t, [], true, 'key.pem', false);
  assert.notEqual(status, 0);
  assert.deepEqual(files, []);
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

const bases = ['minitart-base-macos', 'minitart-base-linux'];

/** The real manager and organization client, one selected repo with a run already going. */
async function selectedRepo(labels?: unknown) {
  const selected = ['octo/app'];
  const some: Group = { visibility: 'selected', allows_public_repositories: false };
  const github = org(some, repos, selected, 'Default', labels);
  github.runs.push({ id: 9, status: 'in_progress' });
  // Nothing waits for this Mac yet: the run's jobs are queued later.
  github.asks.length = 0;
  const client = github.client;
  const tart = new FakeTart();
  tart.addImage('minitart-base-macos');
  tart.addImage('minitart-base-linux');
  const manager = new Manager({
    github: () => client,
    tart,
    network: 'softnet',
    settings: defaultSettings({ cpus: 15, memoryBytes: 64 * 1024 ** 3 }),
    saveSettings: () => {},
    history: new MemoryHistory(),
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    now: github.now,
  });
  const settle = async () => {
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const round = async () => {
    await manager.tick();
    await settle();
  };
  await round();
  return {
    group: some as unknown as Record<string, unknown>,
    selected,
    tart,
    manager,
    round,
    settle,
    queue: (labels = ['macos']) => {
      github.asks.push(labels);
      github.advance(5000);
    },
    posts: () => github.calls.filter((call) => call.method === 'POST').length,
    registered: () =>
      github.calls
        .filter((call) => call.method === 'POST')
        .map((call) => (call.body as { labels: string[] }).labels),
  };
}

test('a repo taken out of the runner group gets no VM, though the list is not due', async () => {
  const { selected, queue, round, tart, posts, manager } = await selectedRepo();
  selected.length = 0;
  queue();
  await round();
  assert.deepEqual([...tart.vms.keys()], bases);
  assert.equal(tart.networks.length, 0);
  assert.equal(posts(), 0);
  await round();
  assert.deepEqual(manager.snapshot().repos, [], 'and the list is read again at once');
  await manager.stop();
});

test('a repo taken out of the runner group while its VM boots gets no runner', async () => {
  const { selected, queue, round, settle, tart, posts, manager } = await selectedRepo();
  tart.agentDown = true;
  queue();
  await round();
  assert.equal(tart.vms.size, 3, 'booting');
  selected.length = 0;
  tart.agentDown = false;
  await settle();
  assert.equal(posts(), 0);
  assert.deepEqual([...tart.vms.keys()], bases);
  await manager.stop();
});

test('a repo still in the runner group gets its VM and runner', async () => {
  const { queue, round, tart, posts, manager } = await selectedRepo();
  queue();
  await round();
  assert.equal(tart.runners().length, 1);
  assert.equal(posts(), 1);
  await manager.stop();
});

test('a job the runner cannot take boots nothing', async () => {
  for (const labels of [
    ['self-hosted'],
    ['self-hosted', 'macos'],
    ['minitart-macos'],
    ['self-hosted', 'macos', 'arm64', 'minitart-macos'],
    ['self-hosted', 'linux'],
    ['minitart-linux'],
  ]) {
    const what = labels.join();
    const { queue, round, tart, posts, manager } = await selectedRepo();
    queue(labels);
    await round();
    assert.deepEqual([...tart.vms.keys()], bases, what);
    assert.equal(tart.networks.length, 0, what);
    assert.equal(posts(), 0, what);
    await manager.stop();
  }
});

test('a `macos` job gets a VM whose runner carries `macos` and no other label', async () => {
  const { queue, round, registered, manager } = await selectedRepo();
  queue();
  await round();
  assert.deepEqual(registered(), [['macos']]);
  await manager.stop();
});

test('the runner carries the configured labels, and takes only jobs that ask among them', async () => {
  const labels = ['macOS', 'Sand'];
  const { client, asks, calls } = org(all, repos, [], 'Default', labels);
  asks.length = 0;
  asks.push(
    ['sand'],
    ['MACOS', 'sand'],
    ['macos'],
    ['sand', 'other'],
    ['self-hosted', 'sand'],
    ['minitart-macos'],
    [],
  );
  assert.deepEqual(
    (await client.jobs('octo/app', 9)).map((job) => route(job.labels)),
    ['macos', 'macos', 'macos', null, null, null, null],
  );
  await client.registerRunner('octo/app', 'x', [...LABELS.macos]);
  const posted = calls.find((call) => call.method === 'POST');
  assert.deepEqual((posted?.body as { labels: string[] }).labels, labels);
});

test('a job asking for a configured label gets a VM whose runner carries them all', async () => {
  const { queue, round, registered, manager } = await selectedRepo(['macos', 'sand']);
  queue(['sand']);
  await round();
  assert.deepEqual(registered(), [['macos', 'sand']]);
  await manager.stop();
});

test('labels that cannot be used serve nothing and register nothing', async () => {
  for (const labels of [
    ['self-hosted'],
    ['macos', 'Self-Hosted'],
    ['LINUX'],
    ['macos,linux'],
    [' linux'],
    [''],
    [],
    ['macos', 7],
    ['macos', '\u0000'],
    ['mac\u0000os'],
    ['macos', 'sand\u001b'],
    ['macos', '\u007f'],
    ['macos', '\u009f'],
    Array.from({ length: 101 }, (_, i) => `label-${i}`),
    'macos',
    null,
    {},
  ]) {
    const what = JSON.stringify(labels);
    const { client, calls } = org(all, repos, [], 'Default', labels);
    await assert.rejects(client.repos(), /org\.json: labels/, what);
    await assert.rejects(client.jobs('octo/app', 9), /org\.json: labels/, what);
    await assert.rejects(
      client.registerRunner('octo/app', 'x', [...LABELS.macos]),
      /org\.json: labels/,
      what,
    );
    assert.ok(!calls.some((call) => call.method === 'POST'), what);
  }
});

test('100 labels, the most GitHub takes, are all registered', async () => {
  const labels = ['macos', ...Array.from({ length: 99 }, (_, i) => `label-${i}`)];
  const { client, calls } = org(all, repos, [], 'Default', labels);
  assert.ok((await client.repos()).every((repo) => repo.served));
  await client.registerRunner('octo/app', 'x', [...LABELS.macos]);
  const posted = calls.find((call) => call.method === 'POST');
  assert.deepEqual((posted?.body as { labels: string[] }).labels, labels);
});

test('the labels are read from org.json, `macos` when it names none', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-labels-'));
  const before = process.env['MINITART_HOME'];
  t.after(() => {
    if (before === undefined) delete process.env['MINITART_HOME'];
    else process.env['MINITART_HOME'] = before;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env['MINITART_HOME'] = dir;
  const jobs = [['macos'], ['sand']].map((labels, id) => ({
    id,
    run_id: 9,
    name: 'x',
    status: 'queued',
    created_at: 'x',
    labels,
  }));
  const routed = async (extra: object) => {
    new Home(dir).writeJson('org.json', { runnerGroup: 'Default', ...extra });
    const client = new GitHubClient({ repos: async () => [], token: async () => 'x' }, async () =>
      Response.json({ jobs }),
    );
    return (await client.jobs('octo/app', 9)).map((job) => route(job.labels));
  };
  assert.deepEqual(await routed({}), ['macos', null]);
  assert.deepEqual(await routed({ labels: ['sand'] }), [null, 'macos']);
});

test('eligibility is asked of GitHub now, and only a clear yes is one', async () => {
  const some: Group = { visibility: 'selected', allows_public_repositories: false };
  const open: Group = { ...all, allows_public_repositories: true };
  assert.equal(await org(some, repos, ['octo/app']).client.eligible('octo/app'), true);
  assert.equal(await org(some, repos).client.eligible('octo/app'), false);
  // Made public since the list was read, gone from the App, or the group opened up.
  assert.equal(await org(all, repos).client.eligible('octo/public'), false);
  assert.equal(await org(all, repos).client.eligible('octo/gone'), false);
  assert.equal(await org(open, repos).client.eligible('octo/app'), false);
  await assert.rejects(org(all, repos).client.registerRunner('octo/public', 'x', []), /not allow/);
});

/** Answers that do not say a group is closed to public repos, and whom it is for. */
const unclear: [string, Record<string, unknown>][] = [
  ['no allows_public_repositories', { visibility: 'all' }],
  ['a null allows_public_repositories', { visibility: 'all', allows_public_repositories: null }],
  ['no visibility', { allows_public_repositories: false }],
  ['an unknown visibility', { visibility: 'some', allows_public_repositories: false }],
];

test('a group GitHub does not describe in full serves nothing and registers nothing', async () => {
  for (const [what, group] of unclear) {
    const { client, names, calls, warnings } = org(group, repos, ['octo/app']);
    assert.deepEqual(await names(), [], what);
    assert.match(warnings[0] ?? '', /runner group "Default"/, what);
    assert.equal(await client.eligible('octo/app'), false, what);
    await assert.rejects(client.registerRunner('octo/app', 'x', []), /runner group/, what);
    assert.ok(!calls.some((call) => call.method === 'POST'), what);
  }
  for (const visibility of ['all', 'private', 'selected']) {
    const group = { visibility, allows_public_repositories: false };
    assert.equal(await org(group, repos, ['octo/app']).client.eligible('octo/app'), true);
  }
});

test('access revoked and the group then half described: no VM, no runner', async () => {
  for (const [what, answer] of unclear) {
    for (const booting of [false, true]) {
      const { group, selected, queue, round, settle, tart, posts, manager } = await selectedRepo();
      const revoke = () => {
        selected.length = 0;
        for (const key of Object.keys(group)) delete group[key];
        Object.assign(group, answer);
      };
      tart.agentDown = booting;
      if (!booting) revoke();
      queue();
      await round();
      if (booting) {
        assert.equal(tart.vms.size, 3, what);
        revoke();
        tart.agentDown = false;
        await settle();
      } else {
        assert.equal(tart.networks.length, 0, what);
      }
      assert.equal(posts(), 0, what);
      assert.deepEqual([...tart.vms.keys()], bases, what);
      await manager.stop();
    }
  }
});
