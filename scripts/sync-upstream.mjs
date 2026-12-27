// The git half of the fork's daily sync (.github/workflows/sync-upstream.yml, FORK.md).
//
//   pick <releases.json> <upstream>   the release to merge: tag and target, or nothing
//   aged <runs.json>                  fails unless that commit has been public long enough
//   plan <tag> <target>               merges it: base, tag, target and tree
//   merge <upstream> <base> <tag> <target> <tree>   that merge again, refused if the tree differs
//
// Neither runs anything from upstream, and neither pushes.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** A release this new is left alone: the update runs beside a key that administers the org. */
const MIN_AGE_MS = 3 * 24 * 60 * 60_000;

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * The newest `vX.Y.Z` release old enough, or null. Releases of the menu bar app are not it.
 * ponytail: the caller reads one page of 100; paginate if upstream ever releases that often.
 */
export function pickRelease(releases, now) {
  const tags = releases
    .filter(
      (release) =>
        !release.draft &&
        !release.prerelease &&
        /^v\d+\.\d+\.\d+$/.test(release.tag_name) &&
        now - Date.parse(release.published_at) >= MIN_AGE_MS,
    )
    .map((release) => release.tag_name);
  return tags.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0] ?? null;
}

/**
 * Whether GitHub saw the commit pushed to upstream's main that long ago: `runs` are the workflow
 * runs of those pushes. A release keeps its date when its tag is moved, and a commit's own date
 * is whatever its author wrote; a run's date is GitHub's.
 */
export function oldEnough(runs, now) {
  return runs.workflow_runs.some((run) => now - Date.parse(run.created_at) >= MIN_AGE_MS);
}

/** Merges `target` into HEAD, always with a merge commit, and returns the tree. */
function mergeInto(cwd, tag, target) {
  try {
    git(
      cwd,
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'merge',
      '--no-ff',
      '--no-gpg-sign',
      '-m',
      `Sync upstream ${tag}`,
      target,
    );
  } catch (error) {
    // git names the conflicting files on stdout.
    throw new Error(`git merge of ${tag} (${target}) failed:\n${error.stdout}${error.stderr}`, {
      cause: error,
    });
  }
  return git(cwd, 'rev-parse', 'HEAD^{tree}');
}

/** The release there is to merge, and its commit, or null. Merges nothing. */
export function candidate({ cwd, releases, upstream, now = Date.now() }) {
  const tag = pickRelease(releases, now);
  if (tag === null) return null;
  git(cwd, 'fetch', '--quiet', '--no-tags', upstream, `refs/tags/${tag}`);
  const target = git(cwd, 'rev-parse', 'FETCH_HEAD^{commit}');
  // Already in: `merge-base` of the two is the release itself.
  if (git(cwd, 'merge-base', 'HEAD', target) === target) return null;
  return { tag, target };
}

/** Merges a commit that passed the checks, to say what `merge` has to make again. */
export function plan({ cwd, tag, target }) {
  const base = git(cwd, 'rev-parse', 'HEAD');
  return { base, tag, target, tree: mergeInto(cwd, tag, target) };
}

export function merge({ cwd, upstream, base, tag, target, tree }) {
  if (git(cwd, 'rev-parse', 'HEAD') !== base) throw new Error(`The checkout is not at ${base}`);
  git(cwd, 'fetch', '--quiet', '--no-tags', upstream, `refs/tags/${tag}`);
  if (git(cwd, 'rev-parse', 'FETCH_HEAD^{commit}') !== target) {
    throw new Error(`${tag} was moved since it was planned`);
  }
  const got = mergeInto(cwd, tag, target);
  if (got !== tree) throw new Error(`The merge made ${got}, not the tree planned, ${tree}`);
}

function main([command, ...args]) {
  const cwd = process.cwd();
  // As GITHUB_OUTPUT takes it. No lines: nothing to merge.
  const output = (values) => {
    for (const [key, value] of Object.entries(values ?? {})) console.log(`${key}=${value}`);
  };
  if (command === 'pick' && args.length === 2) {
    const releases = JSON.parse(readFileSync(args[0], 'utf8'));
    output(candidate({ cwd, releases, upstream: args[1] }));
  } else if (command === 'plan' && args.length === 2) {
    output(plan({ cwd, tag: args[0], target: args[1] }));
  } else if (command === 'aged' && args.length === 1) {
    if (!oldEnough(JSON.parse(readFileSync(args[0], 'utf8')), Date.now())) {
      throw new Error(
        "The release's commit is not three days old on upstream main: not taken. Do not merge it by hand either.",
      );
    }
  } else if (command === 'merge' && args.length === 5) {
    const [upstream, base, tag, target, tree] = args;
    merge({ cwd, upstream, base, tag, target, tree });
  } else {
    throw new Error(
      'Usage: pick <releases.json> <upstream> | aged <runs.json> | plan <tag> <target> | merge <upstream> <base> <tag> <target> <tree>',
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2));
