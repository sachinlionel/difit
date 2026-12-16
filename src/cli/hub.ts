import { execFile, spawn } from 'child_process';
import { existsSync, mkdirSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { promisify } from 'util';

import { Command } from 'commander';
import open from 'open';

import {
  applyCleanup,
  DEFAULT_CLEANUP_AFTER_DAYS,
  planCleanup,
  type CleanupPlan,
} from '../server/hub/cleanup.js';
import { startHub } from '../server/hub/hub-server.js';
import {
  fetchAllPullRequests,
  githubLogin,
  withPullRequests,
} from '../server/hub/pull-requests.js';
import { discoverRepos } from '../server/hub/repos.js';

const run = promisify(execFile);
const DEFAULT_ROOT_NAMES = ['old_dev', 'dev', 'code', 'src', 'projects', 'repos', 'git'];
// Throwaway checkouts (notebook test worktrees, scratch clones) live here by convention,
// so the hub lists them next to the durable repos. Being under /tmp, they vanish on reboot.
const SCRATCH_DIR = '/tmp/hub';

// Creates the scratch dir and returns its real path: on macOS /tmp is a symlink to
// /private/tmp, and git reports worktree paths under the real one.
function scratchRoot(): string {
  mkdirSync(SCRATCH_DIR, { recursive: true });
  return realpathSync(SCRATCH_DIR);
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(/[,:]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function defaultRoots(): string[] {
  const fromEnv = splitList(process.env.DIFIT_HUB_ROOTS);
  if (fromEnv.length > 0) return fromEnv.map((root) => resolve(root));
  const found = DEFAULT_ROOT_NAMES.map((name) => join(homedir(), name)).filter(existsSync);
  return found.length > 0 ? found : [process.cwd()];
}

// Every local repo ("*"), plus you and your GitHub organizations via the gh CLI, whose repos the
// hub offers to clone.
async function defaultOwners(): Promise<string[]> {
  const fromEnv = splitList(process.env.DIFIT_HUB_OWNERS);
  if (fromEnv.length > 0) return fromEnv;
  try {
    const [user, orgs] = await Promise.all([
      run('gh', ['api', 'user', '-q', '.login']),
      run('gh', ['api', 'user/orgs', '-q', '.[].login']),
    ]);
    return ['*', ...splitList(`${user.stdout}\n${orgs.stdout}`.replace(/\n/g, ','))];
  } catch {
    return ['*'];
  }
}

function printPlan(plan: CleanupPlan, dryRun: boolean) {
  const verb = dryRun ? 'Would remove' : 'Removing';
  console.log(
    `${verb} ${plan.remove.length} worktree(s) that are merged or idle ${plan.afterDays}+ days` +
      (plan.remove.length > 0 ? ':' : '.'),
  );
  for (const entry of plan.remove) {
    console.log(`  ${entry.path}\n    ${entry.branch ?? '(detached)'}, ${entry.why}`);
  }
  if (plan.skipped.length > 0) {
    console.log(`Keeping ${plan.skipped.length} of them:`);
    for (const entry of plan.skipped) {
      console.log(`  ${entry.path}\n    ${entry.branch ?? '(detached)'}: ${entry.reason}`);
    }
  }
}

// One-off cleanup (for cron or a quick check) without starting the hub.
async function cleanupOnce(roots: string[], owners: string[], afterDays: number, dryRun: boolean) {
  const repos = await discoverRepos(roots, owners);
  const pulls = await fetchAllPullRequests(repos, await githubLogin());
  const plan = await planCleanup(
    repos.map((repo) => withPullRequests(repo, pulls.get(repo.path))),
    { afterDays },
  );
  printPlan(plan, dryRun);
  if (dryRun) return;
  const result = await applyCleanup(plan.remove);
  for (const failed of result.failed) {
    console.error(`  Failed: ${failed.path}: ${failed.reason}`);
  }
  console.log(`Removed ${result.removed.length}. Branches were kept.`);
}

export function createHubCommand(): Command {
  return new Command('hub')
    .description('browse your repos and worktrees, each with its own diff and Claude chat')
    .option('--port <port>', 'port for the hub', (value) => parseInt(value, 10), 4960)
    .option('--host <host>', 'host address to bind', 'localhost')
    .option(
      '--root <dir>',
      'directory holding your git checkouts (repeatable; default: DIFIT_HUB_ROOTS or ~/dev-like folders)',
      (value: string, previous: string[]) => [...previous, resolve(value)],
      [],
    )
    .option(
      '--owner <name>',
      'GitHub user or org whose repos to list, or "*" for all (repeatable; default: DIFIT_HUB_OWNERS, else "*" plus you and your orgs)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option('--no-open', 'do not open the browser')
    .option(
      '--cleanup-after-days <days>',
      'worktrees idle this many days count as stale (the Automation tab can change it)',
      (value) => parseInt(value, 10),
      DEFAULT_CLEANUP_AFTER_DAYS,
    )
    .option('--grok', 'run worktree chats on Grok through Cursor (cursor-agent) instead of Claude')
    .option('--cleanup', 'remove merged or idle worktrees once and exit (no hub)')
    .option('--dry-run', 'with --cleanup: only list what would be removed')
    .action(
      async (options: {
        port: number;
        host: string;
        root: string[];
        owner: string[];
        open: boolean;
        cleanupAfterDays: number;
        cleanup?: boolean;
        dryRun?: boolean;
        grok?: boolean;
      }) => {
        const scratch = scratchRoot();
        const baseRoots = options.root.length > 0 ? options.root : defaultRoots();
        const roots = baseRoots.includes(scratch) ? baseRoots : [...baseRoots, scratch];
        const owners = options.owner.length > 0 ? options.owner : await defaultOwners();

        if (options.cleanup) {
          await cleanupOnce(roots, owners, options.cleanupAfterDays, options.dryRun === true);
          return;
        }

        const hub = await startHub({
          port: options.port,
          host: options.host,
          roots,
          owners,
          scratchRoot: scratch,
          cleanupAfterDays: options.cleanupAfterDays,
          ...(options.grok ? { engine: 'cursor' as const } : {}),
          // The hub's restart button: the same command again, detached, writing where this one
          // writes, started once this one has let go of its port.
          onRestart: () => {
            hub.close();
            const args = [...process.execArgv, ...process.argv.slice(1)];
            if (!args.includes('--no-open')) args.push('--no-open');
            spawn(process.execPath, args, { detached: true, stdio: 'inherit' }).unref();
            process.exit(0);
          },
        });
        console.log(`\n🗂️  difit hub on ${hub.url}`);
        console.log(
          `   Repos in ${roots.join(', ')} owned by ${owners.join(', ')}, plus local-only repos`,
        );
        console.log('   Press Ctrl+C to stop (also stops the worktree chats)\n');

        const shutdown = () => {
          hub.close();
          process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);

        if (options.open) {
          await open(hub.url).catch(() => undefined);
        }
      },
    );
}
