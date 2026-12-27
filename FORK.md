# Keeping this fork up to date

The fork is a thin patch on [zurfyx/minitart](https://github.com/zurfyx/minitart). Two things keep
it current, and neither is on until you set it up.

- **On GitHub**, `.github/workflows/sync-upstream.yml` runs daily. It merges the newest upstream
  `v*` release that is at least three days old, of a commit that has been on upstream's `main` as
  long, into `main`, after `pnpm typecheck` and `pnpm test` pass on the merge. A conflict or a failing test pushes nothing and opens one issue.
- **On the Mac**, `scripts/mac-update.mjs` runs nightly from a checkout kept only for running
  minitart. Behind `origin/main`, it runs `minitart upgrade`; if that fails, it resumes minitart
  and shows a notification. It also warns when the last sync is 14 days old or more.

## Set up the sync

In this order. Actions is on in the fork and `release.yml` runs on every push to `main`, so
upstream's workflows are turned off **before the pull request that adds the sync is merged**.
The sync itself does nothing until step 4.

1. Turn off upstream's publishing and PR workflows (`CI` stays), and turn on Issues:

   ```bash
   R=codedoga/minitart
   for w in release.yml release-app.yml pr.yml live-site.yml; do gh workflow disable "$w" -R $R; done
   gh repo edit $R --enable-issues
   gh workflow list -R $R --all
   ```

   Go on only when `Release`, `Release app`, `PR` and `Live site` all say `disabled_manually`.

2. Merge the pull request.
3. Make the `sync` environment, for `main` only, and give it a new write deploy key:

   ```bash
   R=codedoga/minitart
   gh api -X PUT repos/$R/environments/sync --input - <<'JSON'
   {"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
   JSON
   gh api -X POST repos/$R/environments/sync/deployment-branch-policies -f name=main -f type=branch

   d=$(mktemp -d)
   ssh-keygen -t ed25519 -N '' -C minitart-sync -f "$d/key"
   gh repo deploy-key add "$d/key.pub" -R $R --title minitart-sync --allow-write
   gh secret set SYNC_DEPLOY_KEY -R $R --env sync < "$d/key"
   rm -r "$d"
   ```

4. Turn the sync on, and try it once:

   ```bash
   R=codedoga/minitart
   gh variable set SYNC_ENABLED -R $R --body true
   gh workflow enable sync-upstream.yml -R $R
   gh workflow run sync-upstream.yml -R $R
   gh run watch -R $R
   ```

## Set up the Mac

1. Stop sand, whose runners would take the `macos` jobs and both VM slots:

   ```bash
   launchctl bootout gui/$(id -u)/com.illyricon.sand
   launchctl disable gui/$(id -u)/com.illyricon.sand
   ```

2. Make the checkout that only runs minitart. Do not work in it, and do not install with Homebrew.

   ```bash
   git clone https://github.com/codedoga/minitart.git ~/Developer/minitart-run
   cd ~/Developer/minitart-run
   ```

3. Do the setup in `ORG-RUNNERS.md`, then `node src/main.ts start` from this checkout. It asks
   before each step, and for your password where one needs it.
4. Install the updater:

   ```bash
   mkdir -p ~/.minitart/logs
   node scripts/mac-update.mjs plist > ~/Library/LaunchAgents/sh.rovira.minitart.update.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/sh.rovira.minitart.update.plist
   ```

It runs at 04:30, and logs to `~/.minitart/logs/update.log`. To run it now:
`launchctl kickstart gui/$(id -u)/sh.rovira.minitart.update`. To remove it:
`launchctl bootout gui/$(id -u)/sh.rovira.minitart.update` and delete the plist.

Tart, Softnet and anything that needs `sudo` are still upgraded by hand: the updater runs no
`sudo`. When the log says a fix was not run, run `node src/main.ts doctor --fix` in the checkout.

## When the sync fails

The Mac stays on the last good version. Read the run first. **If it says the release's commit is
too new or not on upstream's `main`, do not merge it:** its tag may have been moved onto other
code. For a conflict or a failing test, the commit has passed both checks. Merge that commit, not
the tag, which may have moved since: `<sha>` is in the run's `git merge of <tag> (<sha>) failed`
line, or is `TARGET` in the `test` job's log. Then open a pull request:

```bash
git fetch origin
git fetch https://github.com/zurfyx/minitart.git main
git merge-base --is-ancestor <sha> FETCH_HEAD && git switch -c sync/<tag> origin/main &&
  git merge --no-ff -m "Sync upstream <tag>" <sha>
```

If nothing happens, `<sha>` is no longer on upstream's `main`: do not merge it.

Merge it with a merge commit: never rebase or squash a sync, the Mac pulls with `--ff-only`.

## What this does not protect against

- Each update runs new upstream code beside a key that administers the organization. Three days
  of delay and a test run reduce that risk, and do not remove it.
- An upstream release can add or change a workflow, which then runs in the fork once synced. A
  workflow on `main` can ask for the `sync` environment and its key.
- The tests use a fake GitHub. After an update that touches `src/github/`, check the first job.
- If an upgrade fails after the new source was pulled, minitart is resumed on the old code, and
  the next upgrade comes with the next release. The notification says to look at the log.
