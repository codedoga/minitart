// The fork's nightly updater on the Mac, with the real `minitart upgrade` in a throwaway checkout,
// a stand-in for the running minitart, and stand-ins for launchctl and osascript.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { agentPlist, update } from './mac-update.mjs';

// A git hook runs the tests with GIT_DIR set, which would turn every git below, in whatever
// folder, on the repository being pushed.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

const HOST_TOOLS = [
  'launchctl',
  'osascript',
  'sudo',
  'brew',
  'tart',
  'softnet',
  'tailscale',
  'pmset',
  'defaults',
  'fdesetup',
];
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'update-')));
const servers = [];
after(() => {
  for (const server of servers) server.close();
  rmSync(temp, { recursive: true, force: true });
});

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const commit = (cwd, message, date) => {
  appendFileSync(join(cwd, 'notes'), `${message}\n`);
  git(cwd, 'add', '-A');
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', message],
    { cwd, env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date } : {}) } },
  );
};

/** A minitart that is running, or not yet: `up` says when it answers. */
async function minitart(up = () => true) {
  const state = { draining: false, asked: [] };
  const server = createServer((request, response) => {
    if (!up()) return response.writeHead(503).end();
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.url === '/api/drain') {
        state.draining = JSON.parse(body).draining;
        state.asked.push(state.draining);
      }
      response.end(JSON.stringify({ vms: [], queued: [] }));
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, port: server.address().port };
}

/**
 * The dedicated checkout, behind its origin by one commit unless not `behind`. `diverged` makes
 * `git pull --ff-only`, and so the upgrade, fail.
 */
function mac(name, port, { behind = true, diverged = false, service = true, synced } = {}) {
  const dir = join(temp, name);
  const source = join(dir, 'source');
  mkdirSync(source, { recursive: true });
  cpSync(fileURLToPath(new URL('../src', import.meta.url)), join(source, 'src'), {
    recursive: true,
  });
  writeFileSync(join(source, 'package.json'), '{"type":"module"}');
  git(source, 'init', '-qb', 'main');
  commit(source, 'Sync upstream v0.0.1', synced);
  const root = join(dir, 'checkout');
  git(dir, 'clone', '-q', source, root);
  if (behind) commit(source, 'newer', synced);
  if (diverged) commit(root, 'local');

  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  mkdirSync(bin);
  // The whole PATH of the run: git, and a recorder for each host tool the real upgrade and its
  // `doctor --fix` ask for. Nothing falls through to this Mac's.
  const answers = {
    // `launchctl print` asks whether Homebrew's service is loaded: it is not.
    launchctl: '[ "$1" != print ]',
    // A Mac that sleeps: a fix that wants root.
    pmset: 'echo " sleep 10"',
  };
  for (const program of HOST_TOOLS) {
    writeFileSync(
      join(bin, program),
      `#!/bin/sh\necho "${program} $1" >> "${calls}"\n${answers[program] ?? ''}\n`,
    );
    chmodSync(join(bin, program), 0o755);
  }
  // Run by its own path, not linked to: a git reached through a link looks for its parts beside it.
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nexec "${realGit}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const home = join(dir, 'home');
  if (service) {
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    const strings = [process.execPath, `${root}/src/main.ts`, 'start', '--port', String(port)];
    writeFileSync(
      join(home, 'Library', 'LaunchAgents', 'sh.rovira.minitart.plist'),
      strings.map((value) => `<string>${value}</string>`).join('\n'),
    );
  }
  const env = { ...process.env, HOME: home, PATH: bin };
  delete env.MINITART_HOME;
  delete env.MINITART_PORT;
  const said = [];
  return {
    root,
    said,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : ''),
    head: () => git(root, 'rev-parse', 'HEAD'),
    newest: () => git(source, 'rev-parse', 'HEAD'),
    run: () =>
      update({
        root,
        env,
        stdio: 'ignore',
        print: (line) => said.push(line),
        sleep: async () => {},
      }),
  };
}

test('a failed upgrade ends resumed, not draining', async () => {
  const { state, port } = await minitart();
  const host = mac('failed', port, { diverged: true });
  assert.equal(await host.run(), 1);
  assert.ok(state.asked.includes(true), 'the real upgrade drained');
  assert.equal(state.draining, false);
  assert.match(host.said.join('\n'), /resumed/);
  assert.match(host.calls(), /osascript/);
});

test('a failed upgrade that left no minitart running starts it again, and resumes', async () => {
  let host;
  // It answers the upgrade's drain and its count of VMs, then is gone until something starts it.
  let requests = 0;
  const { state, port } = await minitart(
    () => ++requests <= 2 || host.calls().includes('launchctl bootstrap'),
  );
  host = mac('stopped', port, { diverged: true });
  assert.equal(await host.run(), 1);
  assert.match(host.calls(), /launchctl bootstrap/);
  assert.equal(state.asked.at(-1), false);
});

test('behind, it upgrades and checks that the dashboard answers', async () => {
  const { port } = await minitart();
  const host = mac('behind', port);
  assert.equal(await host.run(), 0);
  assert.equal(host.head(), host.newest());
  assert.match(host.calls(), /launchctl bootstrap/);
  assert.match(host.said.join('\n'), /dashboard answers/);
  assert.doesNotMatch(host.calls(), /osascript/);
});

test('unattended, it asks for no root: those fixes stay manual', async () => {
  const { port } = await minitart();
  const host = mac('rootless', port);
  assert.equal(await host.run(), 0);
  // `doctor --fix` ran, and found what wants root.
  assert.match(host.calls(), /^pmset /m);
  assert.doesNotMatch(host.calls(), /^sudo /m);
});

test('not behind, it touches nothing', async () => {
  const { state, port } = await minitart();
  const host = mac('current', port, { behind: false });
  assert.equal(await host.run(), 0);
  assert.deepEqual(state.asked, []);
  assert.equal(host.calls(), '');
});

test('an old last sync is warned about', async () => {
  const { port } = await minitart();
  const host = mac('old', port, { behind: false, synced: '2020-01-01T00:00:00Z' });
  assert.equal(await host.run(), 0);
  assert.match(host.said.join('\n'), /WARNING: the last upstream sync/);
  assert.match(host.calls(), /osascript/);
});

test('without the service of this checkout nothing is upgraded, so nothing stays drained', async () => {
  const { state, port } = await minitart();
  const host = mac('terminal', port, { service: false });
  assert.equal(await host.run(), 1);
  assert.deepEqual(state.asked, []);
  assert.notEqual(host.head(), host.newest());
});

test('the LaunchAgent runs this script every night', () => {
  const text = agentPlist({ node: '/n/node', root: '/a & b', log: '/l.log' });
  assert.match(text, /<string>\/a &amp; b\/scripts\/mac-update\.mjs<\/string>/);
  assert.match(text, /<key>StartCalendarInterval<\/key>/);
});
