# All of an organization's private repos

This fork adds one option. It is off unless you run the command below, and with it off
minitart behaves as the rest of these docs say.

## Set it up

In a checkout of this fork, with a GitHub App you already have installed on the organization:

```bash
node src/org.ts connect --app-id <id> --key <file> --runner-group Default
```

Do this before `node src/main.ts start`, or restart minitart after it. The App needs, on the
organization, Self-hosted runners read and write, and on repos, Actions read and Metadata
read. To turn the option off, delete `~/.minitart/org.json` and `~/.minitart/app.json`.

Do not install with Homebrew: the tap is upstream's, which does not have the option.

## What changes

- Runners register on the organization, in the runner group.
- Every private repo the App is on and the group allows is served, with nothing to turn on.
  Public repos never are.
- Workflows can say `runs-on: macos`.
- An idle repo is read once a minute, so its job can wait that long for a VM. A repo with an
  unfinished run is read every round.

## What changes for security

[docs/security.md](docs/security.md) describes minitart without the option. With it:

- **GitHub's list is the only one.** A repo created later is served too.
- **The runner group must disallow public repositories.** A group that allows them serves
  nothing, because GitHub could hand its runner a public repo's job.
- **A runner can take a job from any repo its group allows,** not only the one it was started
  for. Install the App on every repo the group allows: minitart does not see a job elsewhere,
  and stops its VM after five minutes.
- **A Linux VM's runner is also labelled `self-hosted`, `linux` and `arm64`.** It can take the
  organization's other jobs that ask for only those.
- **The App's key can administer the organization** if the App has that permission. minitart
  does not need it.

## Limits

- Organizations only: a user account has no runner groups.
- A group limited to selected workflows is not read as such: a VM can wait for a job of a
  workflow the group does not allow.
- A run that is re-run while 100 newer runs exist can wait up to ten minutes to be seen.
- A short job that a runner takes from an idle repo can end before that repo is read. The
  history then lists it under the repo the VM was started for, without its log link.
