// Compares lean mode against a plain chat on the same tasks. Each run gets a throwaway worktree
// of the base ref; the result is diff size, whether tests came with it, cost and tokens.
// Diffs are kept next to the results; runs stop before the total cost would pass --budget (USD).
// Usage: pnpm build && node scripts/lean-bench.mjs [--base main] [--level full] [--runs 1] [--budget 5] [task...]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { leanAppend } from '../dist/server/lean.js';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv.splice(at, 2)[1];
};
const base = flag('base', 'main');
const level = flag('level', 'full');
const runs = Number(flag('runs', '1'));
const budget = Number(flag('budget', '5'));
const PER_RUN_CAP = 0.8;
let spent = 0;
const tasks = argv.length
  ? argv
  : [
      'Make the CLI reject a --port outside 1-65535 with a clear error message.',
      'Add a --max-files <n> option that exits with an error when the diff touches more than n files.',
    ];

const repo = resolve(import.meta.dirname, '..');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const root = mkdtempSync(join(tmpdir(), 'lean-bench-'));

function run(task, arm, n) {
  const dir = join(root, `${arm}-${n}-${Math.abs(hash(task))}`);
  git(repo, 'worktree', 'add', '--detach', dir, base);
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'));
  const cap = Math.min(PER_RUN_CAP, budget - spent).toFixed(2);
  const args = ['-p', task, '--output-format', 'json', '--permission-mode', 'acceptEdits'];
  args.push('--max-budget-usd', cap);
  // Edits plus read-only search and the project's own checks; nothing else runs unprompted.
  // The agent can't use `pnpm test` here (see below), so it is pointed at vitest.
  args.push(
    '--allowedTools',
    'Read,Edit,Write,Glob,Grep,Bash(./node_modules/.bin/vitest:*),Bash(pnpm check:*)',
  );
  if (arm === 'lean') args.push('--append-system-prompt', leanAppend(level));
  const out = spawnSync('claude', args, { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
  const reply = JSON.parse(out.stdout);
  spent += reply.total_cost_usd ?? 0;
  const tests = // Straight to vitest: `pnpm test` tries to reinstall over the symlinked node_modules and aborts.
    spawnSync(join(dir, 'node_modules', '.bin', 'vitest'), ['run'], {
      cwd: dir,
      encoding: 'utf8',
      maxBuffer: 1 << 26,
    });
  git(dir, 'add', '-A', '-N');
  const files = git(dir, 'diff', '--numstat')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'))
    .filter(([, , file]) => !file.startsWith('node_modules'));
  const sum = (i) => files.reduce((total, row) => total + Number(row[i] || 0), 0);
  writeFileSync(`${dir}.diff`, git(dir, 'diff', '--', '.', ':!node_modules'));
  const usage = reply.usage ?? {};
  const result = {
    arm,
    added: sum(0),
    removed: sum(1),
    files: files.length,
    testFiles: files.filter(([, , file]) => /\.test\.|\/tests?\//.test(file)).length,
    testsPass: tests.status === 0,
    costUsd: reply.total_cost_usd ?? 0,
    seconds: Math.round((reply.duration_ms ?? 0) / 1000),
    tokens:
      (usage.input_tokens ?? 0) +
      (usage.output_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
  };
  git(repo, 'worktree', 'remove', '--force', dir);
  return result;
}

function hash(text) {
  return [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);
}

// Runs go in plain/lean pairs, so a stop for budget never leaves one arm ahead.
outer: for (const task of tasks) {
  console.log(`\n${task}`);
  for (let n = 1; n <= runs; n++) {
    if (spent + 2 * PER_RUN_CAP > budget) {
      console.log(`Stopping: $${spent.toFixed(2)} spent of $${budget}.`);
      break outer;
    }
    for (const arm of ['plain', 'lean']) console.log(JSON.stringify(run(task, arm, n)));
  }
}
console.log(`\nTotal $${spent.toFixed(2)}. Diffs in ${root}`);
