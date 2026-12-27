// The "all repositories" option (ORG-RUNNERS.md): runners registered on the organization, in
// one of its runner groups, for every private repo the group allows. It is off unless
// ~/.minitart/org.json exists, and then every method here is upstream's. Kept apart from
// github/client.ts, which it extends, so that upstream's changes merge in without touching it.

import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AppAuth, appFromKeyFile } from './github/app.ts';
import {
  expectOk,
  GitHubClient as RepoClient,
  githubHeaders,
  type Auth,
  type Fetch,
} from './github/client.ts';
import { GitHubError, type Job, type Repo } from './github/types.ts';
import { Home } from './home.ts';
import { parseDeprecation } from './runner-deadline.ts';
import { LABELS } from './schedule.ts';

const API = 'https://api.github.com';
/** Where the option is kept, beside app.json. */
const FILE = 'org.json';
/** A repo with no unfinished run is read this often: the App's rate limit is shared. */
const IDLE_MS = 60_000;
/** And read in full this often: a re-run of an old run is not among the newest. */
const FULL_MS = 10 * 60_000;
const UNFINISHED: readonly string[] = ['requested', 'queued', 'in_progress', 'waiting', 'pending'];

interface RunnerGroup {
  id: number;
  name: string;
  visibility: string;
  allows_public_repositories: boolean;
}

const ownerOf = (repo: string) => repo.slice(0, repo.indexOf('/'));

/** The runner group the option names, or null when the option is off. */
function savedGroup(): string | null {
  const saved = new Home().readJson(FILE) as { runnerGroup?: unknown } | undefined;
  if (saved === undefined) return null;
  // Not quietly off: the owner turned it on.
  if (typeof saved.runnerGroup !== 'string') throw new Error(`${FILE} names no runnerGroup`);
  return saved.runnerGroup;
}

/** Upstream's client, under its name, for main.ts: the organization's when the option is on. */
export class GitHubClient extends RepoClient {
  readonly #auth: Auth;
  readonly #fetch: Fetch;
  /** Null when the option is off. */
  readonly #group: string | null;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  readonly #etags = new Map<string, { etag: string; body: unknown }>();
  /** The repos whose last full read found an unfinished run. */
  readonly #busy = new Set<string>();
  /** When each other repo was last read, at all and in full. */
  readonly #idleAt = new Map<string, number>();
  readonly #fullAt = new Map<string, number>();

  constructor(
    auth: Auth,
    fetchImpl: Fetch = fetch,
    options: { group?: string | null; warn?: (message: string) => void; now?: () => number } = {},
  ) {
    super(auth, fetchImpl);
    this.#auth = auth;
    this.#fetch = fetchImpl;
    this.#group = options.group === undefined ? savedGroup() : options.group;
    this.#warn = options.warn ?? ((message) => console.warn(`minitart: ${message}`));
    this.#now = options.now ?? Date.now;
  }

  /**
   * Every private repo the App is on that the runner group allows. GitHub enforces the group
   * too, so a VM for any other repo would only wait for a job it is never given. A group that
   * allows public repos serves nothing: its runners could be handed a public repo's job.
   */
  override async repos(): Promise<Repo[]> {
    if (this.#group === null) return super.repos();
    const owners = new Map<string, Repo[]>();
    for (const repo of await super.repos()) {
      if (!repo.private) continue;
      const owner = ownerOf(repo.fullName);
      owners.set(owner, [...(owners.get(owner) ?? []), { ...repo, served: true }]);
    }
    const served: Repo[] = [];
    for (const [owner, repos] of owners) {
      const any = repos[0]?.fullName ?? '';
      try {
        const group = await this.#findGroup(any);
        if (group.visibility !== 'selected') {
          served.push(...repos);
          continue;
        }
        const listed = await this.#list<{ full_name: string }>(
          any,
          `/orgs/${owner}/actions/runner-groups/${group.id}/repositories`,
          'repositories',
        );
        const selected = new Set(listed.map((repo) => repo.full_name));
        served.push(...repos.filter((repo) => selected.has(repo.fullName)));
      } catch (error) {
        // One organization that refuses does not hide the others. A rate limit passes.
        const refused =
          error instanceof GitHubError &&
          [403, 404].includes(error.status) &&
          error.retryAt === null;
        if (!refused) throw error;
        this.#warn(`${owner} is not served: ${error.message}`);
      }
    }
    return served;
  }

  /**
   * A repo with an unfinished run is read as upstream reads it. Another costs one read, not
   * every round, and now and then upstream's reading too.
   */
  override async activeRuns(repo: string): Promise<number[]> {
    if (this.#group === null) return super.activeRuns(repo);
    const now = this.#now();
    if (!this.#busy.has(repo)) {
      if (now - (this.#idleAt.get(repo) ?? -Infinity) < IDLE_MS) return [];
      if (now - (this.#fullAt.get(repo) ?? -Infinity) < FULL_MS) {
        const newest = (await this.#get(repo, `/repos/${repo}/actions/runs?per_page=100`)) as {
          workflow_runs?: { status?: string }[];
        };
        if (!(newest.workflow_runs ?? []).some((run) => UNFINISHED.includes(run.status ?? ''))) {
          this.#idleAt.set(repo, now);
          return [];
        }
      }
    }
    const runs = await super.activeRuns(repo);
    this.#fullAt.set(repo, now);
    if (runs.length > 0) {
      this.#busy.add(repo);
      this.#idleAt.delete(repo);
    } else {
      this.#busy.delete(repo);
      this.#idleAt.set(repo, now);
    }
    return runs;
  }

  /**
   * A job that asks for `macos`, and nothing a macOS runner lacks, asks for this Mac: it is
   * given minitart's own label, which is what routes it (D08).
   */
  override async jobs(repo: string, runId: number): Promise<Job[]> {
    const jobs = await super.jobs(repo, runId);
    if (this.#group === null) return jobs;
    return jobs.map((job) => {
      const labels = job.labels.map((label) => label.toLowerCase());
      return labels.includes('macos') &&
        !labels.includes('minitart-macos') &&
        labels.every((label) => LABELS.macos.includes(label))
        ? { ...job, labels: [...job.labels, 'minitart-macos'] }
        : job;
    });
  }

  override async registerRunner(repo: string, name: string, labels: string[]) {
    if (this.#group === null) return super.registerRunner(repo, name, labels);
    const { id } = await this.#findGroup(repo);
    const response = await this.#request(
      repo,
      `/orgs/${ownerOf(repo)}/actions/runners/generate-jitconfig`,
      {
        method: 'POST',
        body: JSON.stringify({ name, runner_group_id: id, labels, work_folder: '_work' }),
      },
    );
    const body = (await (await expectOk(response, 'Registering a runner')).json()) as {
      runner: { id: number };
      encoded_jit_config: string;
    };
    return { runnerId: body.runner.id, jitConfig: body.encoded_jit_config };
  }

  override async removeRunner(repo: string, runnerId: number): Promise<void> {
    if (this.#group === null) return super.removeRunner(repo, runnerId);
    const path = `/orgs/${ownerOf(repo)}/actions/runners/${runnerId}`;
    const response = await this.#request(repo, path, { method: 'DELETE' });
    // A runner that took its job removes itself.
    if (response.status !== 404) await expectOk(response, `DELETE ${path}`);
  }

  override async runnerDeprecation(repo: string, version: string): Promise<number | null> {
    if (this.#group === null) return super.runnerDeprecation(repo, version);
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a runner version: ${version}`);
    return parseDeprecation(
      await this.#get(repo, `/orgs/${ownerOf(repo)}/actions/runners/deprecations/${version}`),
    );
  }

  /** The runner group in the organization `repo` is in; GitHub's names ignore case. */
  async #findGroup(repo: string): Promise<RunnerGroup> {
    const owner = ownerOf(repo);
    const wanted = this.#group ?? '';
    const groups = await this.#list<RunnerGroup>(
      repo,
      `/orgs/${owner}/actions/runner-groups`,
      'runner_groups',
    );
    const found = groups.find((one) => one.name.toLowerCase() === wanted.toLowerCase());
    if (!found) throw new GitHubError(404, `${owner} has no runner group "${wanted}"`);
    if (found.allows_public_repositories) {
      throw new GitHubError(403, `runner group "${found.name}" allows public repositories`);
    }
    return found;
  }

  /** Every page of a list of the organization's: a user account has none, and says 404. */
  async #list<T>(repo: string, path: string, field: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 10; page++) {
      let body: Record<string, T[] | undefined>;
      try {
        body = (await this.#get(repo, `${path}?per_page=100&page=${page}`)) as typeof body;
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        throw new GitHubError(404, `${ownerOf(repo)} is not an organization (${error.message})`);
      }
      const found = body[field] ?? [];
      all.push(...found);
      if (found.length < 100) break;
    }
    return all;
  }

  /** A conditional read: an answer that has not changed costs nothing of the rate limit. */
  async #get(repo: string, path: string): Promise<unknown> {
    const cached = this.#etags.get(path);
    const response = await this.#request(repo, path, {}, cached?.etag);
    if (response.status === 304 && cached) return cached.body;
    await expectOk(response, `GET ${path}`);
    const body: unknown = await response.json();
    const etag = response.headers.get('etag');
    if (etag) this.#etags.set(path, { etag, body });
    return body;
  }

  async #request(repo: string, path: string, init: RequestInit, etag?: string): Promise<Response> {
    const headers = githubHeaders(await this.#auth.token(repo));
    if (etag) headers['if-none-match'] = etag;
    return this.#fetch(`${API}${path}`, { ...init, headers });
  }
}

/**
 * `node src/org.ts connect`: keeps an App the owner already has, once GitHub has taken its
 * key, and turns the option on. Resolves with what to tell the owner.
 */
export async function connect(
  home: Home,
  appId: number,
  keyFile: string,
  runnerGroup: string,
  fetchImpl: Fetch = fetch,
): Promise<string> {
  const app = await appFromKeyFile(appId, keyFile, fetchImpl);
  const warnings: string[] = [];
  const warn = (text: string) => warnings.push(text);
  const client = new GitHubClient(new AppAuth(app, fetchImpl), fetchImpl, {
    group: runnerGroup,
    warn,
  });
  const repos = await client.repos();
  home.writeJson('app.json', app);
  home.writeJson(FILE, { runnerGroup });
  return [
    ...warnings,
    `Connected to ${app.slug}: runner group "${runnerGroup}" lets ${repos.length} private repos use this Mac.`,
    'Restart minitart if it is running.',
  ].join('\n');
}

async function command(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'app-id': { type: 'string' },
      key: { type: 'string' },
      'runner-group': { type: 'string', default: 'Default' },
    },
  });
  const appId = Number(values['app-id']);
  if (positionals.join() !== 'connect' || !Number.isSafeInteger(appId) || !values.key) {
    throw new Error('Usage: node src/org.ts connect --app-id <id> --key <file>');
  }
  console.log(await connect(new Home(), appId, values.key, values['runner-group']));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  command(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`minitart: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
