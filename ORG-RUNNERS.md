# All of an organization's private repos

This fork adds one option. It is off unless you run the command below, and with it off
minitart behaves as the rest of these docs say.

## Set it up

With a GitHub App you already have installed on the organization, put its id, its name as in
`github.com/apps/<slug>`, and the file of its private key in the first line, and run this on
the Mac. Keep the quotes, and give the key file's full path: `~` is not expanded inside them.

```bash
(
  set -e
  APP_ID='<id>' SLUG='<slug>' KEY='<file>'
  umask 077
  dir=~/.minitart
  for name in app.json org.json; do
    if [ -e "$dir/$name" ]; then echo "$dir/$name exists: nothing changed" >&2; exit 1; fi
  done
  openssl rsa -in "$KEY" -noout
  mkdir -p "$dir"
  chmod 700 "$dir"
  new=$(mktemp -d "$dir/setup.XXXXXX")
  trap 'rm -rf "$new"' EXIT
  jq -n --arg appId "$APP_ID" --arg slug "$SLUG" --rawfile pem "$KEY" \
    '{appId: ($appId | tonumber), slug: $slug, htmlUrl: "https://github.com/apps/\($slug)", pem: $pem}' \
    >"$new/app.json"
  echo '{"runnerGroup": "Default"}' >"$new/org.json"
  ln "$new/org.json" "$dir/org.json"
  ln "$new/app.json" "$dir/app.json" || { rm "$dir/org.json"; exit 1; }
)
```

It never replaces a file. To change the App or its key, stop minitart and move both
`~/.minitart/app.json` and `~/.minitart/org.json` aside first.

Then start minitart, or restart it if it is running. The commands do not ask GitHub whether the
id, key or runner group is right: check that the dashboard lists the repos you expect. The App
needs, on the organization,
Self-hosted runners read and write, and on repos, Actions read and Metadata read. To turn
the option off, delete `~/.minitart/org.json` and `~/.minitart/app.json`.

Do not install with Homebrew: the tap is upstream's, which does not have the option.

## What changes

- Runners register on the organization, in the runner group.
- Every private repo the App is on and the group allows is served, with nothing to turn on.
  Public repos never are.
- A macOS runner carries one label, `macos`, or the ones you name (see [Labels](#labels)), and a
  workflow says `runs-on: macos`. A job that asks for anything the runner does not carry, such
  as `self-hosted`, gets no VM, and the dashboard does not list it as waiting.
- minitart runs no Linux jobs: it starts no Linux VM and registers no Linux runner.
- An idle repo is read once a minute, so its job can wait that long for a VM. A repo with an
  unfinished run is read every round.
- Before it starts a VM, and again before it registers the runner, minitart asks GitHub
  whether the group still allows the repo. Anything but a yes starts nothing.

## Labels

To give the runners other labels, add `labels` to `~/.minitart/org.json` and restart minitart:

```json
{ "runnerGroup": "Default", "labels": ["macos", "xcode"] }
```

The runner carries exactly these, so keep `macos` in the list if workflows say it. A job gets a
VM only when every label in its `runs-on` is in the list; capitals do not matter. Without
`labels` the list is `["macos"]`.

The list takes 1 to 100 names, GitHub's maximum. `self-hosted` and `linux` are refused, and so is
anything that is not a list of names, and a name with a control character, with a comma or with a
space at either end. minitart then serves and registers nothing, and the dashboard says why.

## The rate limit

The App's limit is shared with everything else that uses it. **Set "Ask GitHub every" to 15
seconds** in the dashboard's settings (`pollSeconds`; the default is 5). It sets how often a
repo with an unfinished run is read; idle repos stay at once a minute.

Requests per hour, simulated for 27 repos with no answer free (an unchanged answer, a 304,
is not counted by GitHub, so real use is lower). The list of repos is not counted here.

| repos with an unfinished run | every 5 s | every 15 s |
| ---------------------------- | --------- | ---------- |
| 0                            | 2,490     | 2,490      |
| 1                            | 7,440     | 4,080      |
| 2                            | 12,390    | 5,670      |
| 3                            | 17,340    | 7,260      |

A limit of 5,450 an hour is therefore not protected by this setting alone when two or more
repos are busy for long and most answers have changed. minitart waits when GitHub says the
limit is reached.

## What changes for security

[docs/security.md](docs/security.md) describes minitart without the option. With it:

- **GitHub's list is the only one.** A repo created later is served too.
- **The runner group must disallow public repositories.** A group that allows them serves
  nothing, because GitHub could hand its runner a public repo's job.
- **A runner can take a job from any repo its group allows,** not only the one it was started
  for. Install the App on every repo the group allows: minitart does not see a job elsewhere,
  and stops its VM after five minutes.
- **The runners are not labelled `self-hosted`,** so a job that asks for it never reaches this
  Mac. A job that names only the runner group, with no label, still can.
- **The App's key can administer the organization** if the App has that permission. minitart
  does not need it.

## Limits

- Organizations only: a user account has no runner groups.
- A group limited to selected workflows is not read as such: a VM can wait for a job of a
  workflow the group does not allow.
- A run that is re-run while 100 newer runs exist can wait up to ten minutes to be seen.
- A short job that a runner takes from an idle repo can end before that repo is read. The
  history then lists it under the repo the VM was started for, without its log link.
