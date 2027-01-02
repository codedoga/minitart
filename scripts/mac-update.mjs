#!/usr/bin/env node
// The fork's nightly updater on the Mac (FORK.md), run by a LaunchAgent from a checkout of main
// that is only for running minitart. Behind origin, it runs `minitart upgrade`; an upgrade that
// fails leaves minitart draining, so this resumes it.
//
//   node scripts/mac-update.mjs         update now
//   node scripts/mac-update.mjs plist   print the LaunchAgent

import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { plistPath, stableNode } from '../src/service.ts';
import { Running, serviceArgs } from '../src/upgrade.ts';

const LABEL = 'sh.rovira.minitart.update';
/** Upstream releases most days, so this long without a sync means the workflow stopped. */
const STALE_DAYS = 14;
const UNATTENDED = fileURLToPath(new URL('unattended', import.meta.url));
const PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
/** Two seconds apart: a minitart that is restarting is asked for a minute. */
const TRIES = 30;

export async function update({
  root,
  env = process.env,
  stdio = 'inherit',
  print = (line) => console.log(`${new Date().toISOString()} ${line}`),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const run = (command, args, childEnv = env) =>
    new Promise((resolve) => {
      const child = spawn(command, args, { env: childEnv, stdio });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    });
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const warn = async (text) => {
    print(`WARNING: ${text}`);
    // The log is rarely read: the Mac says it too. The text goes as an argument, not as script.
    const script = [
      'on run argv',
      'display notification (item 1 of argv) with title "minitart"',
      'end run',
    ];
    await run('osascript', [...script.flatMap((line) => ['-e', line]), text]);
  };

  try {
    if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') {
      await warn(`${root} is not on main: not updating.`);
      return 1;
    }
    git('fetch', '--quiet', 'origin', 'main');
  } catch (error) {
    await warn(`could not fetch in ${root}: ${error.message}`);
    return 1;
  }

  const synced = git('log', '-1', '--format=%ct', '--grep=^Sync upstream v', 'origin/main');
  const days = Math.floor((Date.now() / 1000 - Number(synced)) / 86_400);
  if (synced === '') {
    print('No upstream sync on main yet.');
  } else if (days >= STALE_DAYS) {
    await warn(`the last upstream sync was ${days} days ago: check the fork's Actions tab.`);
  }

  if (git('rev-list', '--count', 'HEAD..origin/main') === '0') {
    print('Up to date.');
    return 0;
  }

  // Without the service of this very checkout, `upgrade` would drain and nothing would restart.
  let plist = '';
  try {
    plist = readFileSync(plistPath(env.HOME ?? homedir()), 'utf8');
  } catch {
    // No service.
  }
  const main = join(root, 'src', 'main.ts');
  if (!plist.includes(`<string>${main}</string>`)) {
    await warn(`minitart's service does not run ${main}: run \`service install\` from there.`);
    return 1;
  }
  const flags = serviceArgs(plist);
  const at = flags.indexOf('--port');
  // Made now, from the code as it was: what `minitart resume` does, even if the pull broke it.
  const running = new Running(at === -1 ? 4141 : Number(flags[at + 1]));
  const patiently = async (ask) => {
    for (let left = TRIES; left > 0; left--) {
      if (await ask()) return true;
      await sleep(2000);
    }
    return false;
  };

  // `upgrade` runs `doctor --fix`, whose root fixes are the owner's: its `sudo` is one that refuses.
  const path = `${UNATTENDED}${delimiter}${env.PATH}`;
  if (await run(process.execPath, [main, 'upgrade'], { ...env, PATH: path })) {
    if (await patiently(async () => (await running.busy()) !== null)) {
      print('Upgraded, and the dashboard answers.');
      return 0;
    }
    await warn('upgraded, but the dashboard does not answer.');
    return 1;
  }

  const resume = () => patiently(() => running.drain(false));
  let resumed = await resume();
  if (!resumed) {
    // The restart itself may be what failed: nothing runs, and there is nothing to resume.
    await run(process.execPath, [main, 'service', 'install', ...flags]);
    resumed = await resume();
  }
  await warn(
    resumed
      ? 'the upgrade failed. minitart is resumed; see the update log.'
      : 'the upgrade failed and minitart does not answer: no job will start.',
  );
  return 1;
}

const xml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** A LaunchAgent that updates at 04:30, or at the next wake if the Mac slept through it. */
export function agentPlist({ node, root, log }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(join(root, 'scripts', 'mac-update.mjs'))}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml([...new Set([dirname(node), ...PATHS])].join(':'))}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>4</integer>
    <key>Minute</key>
    <integer>30</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
  if (process.argv[2] === 'plist') {
    const node = stableNode(process.execPath, [
      ...PATHS,
      ...(process.env.PATH ?? '').split(delimiter),
    ]);
    const log = join(homedir(), '.minitart', 'logs', 'update.log');
    process.stdout.write(agentPlist({ node, root, log }));
  } else {
    process.exitCode = await update({ root });
  }
}
