import { execFile, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { copyFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { promisify } from 'util';

import type { ThreadCommentImport } from '../../types/diff.js';
import { LEAN_REVIEW_PROMPT } from '../lean.js';

const run = promisify(execFile);

// Grok through Cursor's CLI (cursor-agent). Its model list comes from `cursor-agent -p --model x`.
const GROK_MODEL = 'cursor-grok-4.6-high';
const REVIEW_TIMEOUT_MS = 8 * 60_000;

export interface ReviewFinding {
  filePath: string;
  line: number;
  body: string;
}

// Reads "file:line, what, why" items under the review's "Delete:" and "Security:" headings.
export function parseReviewFindings(text: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  let section: 'Delete' | 'Security' | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/\*\*/g, '');
    const heading = /^#*\s*(Delete|Security)\b\s*:?\s*(.*)$/i.exec(line);
    let item = line;
    if (heading) {
      section = heading[1]?.toLowerCase() === 'delete' ? 'Delete' : 'Security';
      item = heading[2] ?? '';
    }
    if (!section) continue;
    const match =
      /^(?:[-*]|\d+\.)?\s*`?([\w./@-]+\.[\w-]+|[\w./@-]+\/[\w.@-]+)`?:(\d+)(?:-\d+)?`?[\s,:–-]+(.+)$/.exec(
        item,
      );
    if (!match?.[1] || !match[2] || !match[3]) continue;
    findings.push({
      filePath: match[1].replace(/^\.\//, ''),
      line: Number(match[2]),
      body: `**${section === 'Delete' ? 'Lean' : 'Security'} (Grok):** ${match[3].trim()}`,
    });
  }
  return findings;
}

export function findingsToComments(findings: ReviewFinding[]): ThreadCommentImport[] {
  return findings.map((finding) => ({
    type: 'thread',
    filePath: finding.filePath,
    position: { side: 'new', line: finding.line },
    body: finding.body,
    author: 'Grok',
  }));
}

// A detached copy of the worktree with its uncommitted and untracked changes, so whatever Grok
// writes (cursor-agent's print mode can edit files) never reaches the real checkout.
async function throwawayCopy(worktree: string): Promise<string> {
  const copy = join(tmpdir(), `difit-grok-review-${randomBytes(4).toString('hex')}`);
  await run('git', ['-C', worktree, 'worktree', 'add', '--quiet', '--detach', copy, 'HEAD']);
  const { stdout: patch } = await run('git', ['-C', worktree, 'diff', 'HEAD', '--binary'], {
    maxBuffer: 256 * 1024 * 1024,
  });
  if (patch.trim()) {
    await new Promise<void>((resolve, reject) => {
      const apply = spawn('git', ['-C', copy, 'apply', '--whitespace=nowarn'], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let stderr = '';
      apply.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
      apply.on('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`git apply failed: ${stderr}`)),
      );
      apply.stdin.end(patch);
    });
  }
  const { stdout: untracked } = await run(
    'git',
    ['-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  for (const file of untracked.split('\0').filter(Boolean)) {
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    copyFileSync(join(worktree, file), join(copy, file));
  }
  return copy;
}

// cursor-agent waits on stdin when it is an open pipe (execFile's default), so stdin is closed.
function runCursorAgent(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('cursor-agent', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => (stdout += data.toString()));
    child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
    const timer = setTimeout(() => child.kill(), REVIEW_TIMEOUT_MS);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else
        reject(
          new Error(`cursor-agent failed (${code ?? 'killed'}): ${stderr.trim().slice(-600)}`),
        );
    });
  });
}

// Runs the lean review (delete-list and security list) with Grok in a throwaway copy of the
// worktree. `base` is what the diff is against, e.g. origin/main.
export async function runGrokReview(worktree: string, base: string): Promise<string> {
  const copy = await throwawayCopy(worktree);
  try {
    const prompt =
      `The diff to review is \`git diff $(git merge-base ${base} HEAD)\` in this checkout ` +
      '(committed and uncommitted changes) plus untracked files from `git status`.\n\n' +
      `${LEAN_REVIEW_PROMPT}\n` +
      'Write file paths relative to the repository root, exactly as `path/to/file.ts:42, ...`, ' +
      'under the headings "Delete:" and "Security:".';
    return await runCursorAgent(
      ['-p', '--trust', '--force', '--model', GROK_MODEL, '--output-format', 'text', prompt],
      copy,
    );
  } finally {
    await run('git', ['-C', worktree, 'worktree', 'remove', '--force', copy]).catch(
      () => undefined,
    );
  }
}
