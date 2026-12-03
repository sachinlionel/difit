import { execFile } from 'child_process';
import { promisify } from 'util';

import type { HubReviewPullRequest, HubReviews, HubReviewTeam } from '../../types/hub.js';

const run = promisify(execFile);
const SEARCH_LIMIT = 100;
const CONCURRENCY = 2;

interface SearchRow {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  author: { login: string };
  repository: { nameWithOwner: string };
}

// GitHub allows 30 searches a minute (and has stricter burst limits), and every refresh runs one
// search per team: wait and retry when it says to slow down.
const RATE_LIMIT_RETRIES = [20_000, 45_000];

function ghError(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr?.trim();
  return stderr || (error instanceof Error ? error.message : String(error));
}

async function ghSearch(args: string[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await run('gh', args, { maxBuffer: 16 * 1024 * 1024 })).stdout;
    } catch (error) {
      const message = ghError(error);
      const wait = RATE_LIMIT_RETRIES[attempt];
      if (!/rate limit|abuse|try again later/i.test(message) || wait === undefined) {
        throw new Error(message.split('\n')[0] ?? message);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

// Open PRs matching a GitHub search, by default minus your own and the ones you already reviewed.
async function searchPullRequests(
  query: string,
  exclude = ['-author:@me', '-reviewed-by:@me'],
): Promise<HubReviewPullRequest[]> {
  const stdout = await ghSearch([
    'search',
    'prs',
    '--state=open',
    '--limit',
    String(SEARCH_LIMIT),
    '--json',
    'number,title,url,isDraft,updatedAt,author,repository',
    // Separate words: gh quotes a single argument as one search term.
    '--',
    query,
    ...exclude,
  ]);
  return (JSON.parse(stdout) as SearchRow[])
    .map((row) => ({
      number: row.number,
      title: row.title,
      url: row.url,
      isDraft: row.isDraft,
      updatedAt: row.updatedAt,
      author: row.author.login,
      repo: row.repository.nameWithOwner,
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function myTeams(): Promise<{ slug: string; name: string }[]> {
  const { stdout } = await run('gh', [
    'api',
    'user/teams',
    '--paginate',
    '--jq',
    '.[] | {slug: "\\(.organization.login)/\\(.slug)", name: .name}',
  ]);
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { slug: string; name: string });
}

interface DraftNode {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  author: { login: string } | null;
}

// Open drafts by others in `repos` (owner/name). GitHub requests no reviewers (code owners
// included) until a draft is marked ready, so these never show up as review requests. One
// GraphQL call for all repos, which does not count against the search limit.
async function fetchDrafts(fullNames: string[]): Promise<HubReviewPullRequest[]> {
  // A repo can be cloned twice (or under an old name that redirects): ask once.
  const repos = [...new Map(fullNames.map((name) => [name.toLowerCase(), name])).values()];
  if (repos.length === 0) return [];
  const fields = repos.map((fullName, index) => {
    const [owner = '', name = ''] = fullName.split('/');
    return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      nameWithOwner
      pullRequests(states: OPEN, first: 30, orderBy: {field: UPDATED_AT, direction: DESC}) {
        nodes { number title url isDraft updatedAt author { login } }
      }
    }`;
  });
  const query = `query { viewer { login } ${fields.join('\n')} }`;
  const { stdout } = await run('gh', ['api', 'graphql', '-f', `query=${query}`], {
    maxBuffer: 16 * 1024 * 1024,
  }).catch((error: unknown) => {
    // A repo you cannot see fails only its own field; keep the rest.
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout?.includes('"data"')) return { stdout };
    throw new Error(ghError(error).split('\n')[0]);
  });
  const { data } = JSON.parse(stdout) as {
    data: Record<string, unknown> & { viewer: { login: string } };
  };
  const me = data.viewer.login;
  const drafts = repos.flatMap((_, index) => {
    const repo = data[`r${index}`] as
      | { nameWithOwner: string; pullRequests: { nodes: DraftNode[] } }
      | null
      | undefined;
    if (!repo) return [];
    return repo.pullRequests.nodes
      .filter((pr) => pr.isDraft && pr.author?.login !== me)
      .map((pr) => ({
        number: pr.number,
        title: pr.title,
        url: pr.url,
        isDraft: true,
        updatedAt: pr.updatedAt,
        author: pr.author?.login ?? 'ghost',
        repo: repo.nameWithOwner,
      }));
  });
  // Two clones under different names can still be the same repo (GitHub follows renames).
  return [...new Map(drafts.map((pr) => [pr.url, pr])).values()].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
}

// Your own open PRs, review requests for you personally, then for each team (or role) you belong
// to, then others' drafts in `draftRepos`. When a team's search still fails, its list from `previous` is kept
// (marked as older) rather than shown as empty.
export async function fetchReviews(
  previous?: HubReviews,
  draftRepos: string[] = [],
): Promise<HubReviews> {
  const [authored, mine, teams, drafts] = await Promise.all([
    searchPullRequests('author:@me', []).then(
      (pullRequests): { pullRequests: HubReviewPullRequest[]; error?: string } => ({
        pullRequests,
      }),
      (error: unknown) => ({
        pullRequests: previous?.authored ?? [],
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
    searchPullRequests('user-review-requested:@me'),
    myTeams(),
    fetchDrafts(draftRepos).then(
      (pullRequests): { pullRequests: HubReviewPullRequest[]; error?: string } => ({
        pullRequests,
      }),
      (error: unknown) => ({
        pullRequests: previous?.drafts ?? [],
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
  ]);
  const results: HubReviewTeam[] = [];
  for (let start = 0; start < teams.length; start += CONCURRENCY) {
    const batch = teams.slice(start, start + CONCURRENCY);
    results.push(
      ...(await Promise.all(
        batch.map(async (team): Promise<HubReviewTeam> => {
          try {
            return {
              ...team,
              pullRequests: await searchPullRequests(`team-review-requested:${team.slug}`),
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const before = previous?.teams.find((candidate) => candidate.slug === team.slug);
            return {
              ...team,
              pullRequests: before?.pullRequests ?? [],
              error: before
                ? `Could not refresh (${message}); showing the list from ${new Date(previous?.fetchedAt ?? 0).toLocaleTimeString()}`
                : message,
            };
          }
        }),
      )),
    );
  }
  // A draft someone already asked you or a team to review is listed there instead.
  const requested = new Set(
    [mine, ...results.map((team) => team.pullRequests)].flat().map((pr) => pr.url),
  );
  return {
    authored: authored.pullRequests,
    ...(authored.error ? { authoredError: authored.error } : {}),
    mine,
    teams: results.filter((team) => team.pullRequests.length > 0 || team.error),
    drafts: drafts.pullRequests.filter((pr) => !requested.has(pr.url)),
    ...(drafts.error ? { draftsError: drafts.error } : {}),
    fetchedAt: Date.now(),
  };
}

export async function pullRequestBranch(fullName: string, number: number): Promise<string> {
  const { stdout } = await run('gh', [
    'pr',
    'view',
    String(number),
    '--repo',
    fullName,
    '--json',
    'headRefName',
    '--jq',
    '.headRefName',
  ]);
  return stdout.trim();
}
