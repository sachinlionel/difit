import type { LeanLevel } from '../types/agent.js';

// The decision ladder is adapted from Ponytail (https://github.com/DietrichGebert/ponytail, MIT).
const LADDER = `1. Does this need to exist? No: skip it.
2. Already in this codebase? Reuse it.
3. Does the stdlib do it? Use it.
4. Native platform feature? Use it.
5. Installed dependency? Use it.
6. One line? Write one line.
7. Only then: the minimum that works.`;

const TEST_RULE =
  'New non-trivial logic (a branch, loop, parser, money or security) ships with one small test.';

const REACH_RULE =
  'List every place the change must reach (callers, tests, fixtures, config, exports) before editing.';

const GUARD =
  'Never cut validation, error handling, security or accessibility. Be lazy about the solution, never about reading: read the code you touch first.';

const LITE = `
Lean mode: before writing code, read what it touches, then stop at the first rung that holds: not needed (skip it), already in this codebase (reuse), stdlib, native platform feature, installed dependency, one line, else the minimum that works. ${TEST_RULE} ${GUARD}`;

const FULL = `
Lean mode: before writing code, read the code it touches, then walk this ladder and stop at the first rung that holds:
${LADDER}
Prefer deleting code. Justify every new file or dependency.
${REACH_RULE} ${TEST_RULE}
${GUARD}`;

export function leanAppend(level: LeanLevel): string {
  return level === 'lite' ? LITE : level === 'full' ? FULL : '';
}

export const LEAN_REVIEW_PROMPT = `Lean review: read the current diff (and the code around it), then check it against this ladder, stopping at the first rung that holds for each change:
${LADDER}
Then check the same diff for security, looking only at what it adds or changes:
- Untrusted input (request bodies, query strings, file names, branch names, model output) reaching a shell, SQL, file path, URL fetch, HTML or eval without validation or escaping.
- Secrets or tokens committed, logged, or sent to the client.
- New endpoints or actions without the auth, origin or ownership checks their neighbours have; servers bound wider than localhost; permissive CORS.
- Destructive operations (delete, force, overwrite) without a confirm or guard.
- New dependencies: needed, maintained, from the expected publisher.
Reply with two lists, one line per item:
Delete: file:line, what to remove or replace, which rung applies. Do not touch validation, error handling, security or accessibility. Do not flag settings that only spell out a default (in config, manifests, Terraform or code); they are kept on purpose so readers see the value.
Security: file:line, the risk in a few words, the fix. Only real, reachable issues; no generic advice.
Write "none" under a list with nothing in it. Do not edit any files.`;
