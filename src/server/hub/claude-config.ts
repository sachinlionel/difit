import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

// ~/.claude, when it is a git repo (a local one tracking CLAUDE.md, agents, skills, memory): the
// hub lists it and opens it like a worktree, so its files can be read and edited with a chat.
export function claudeConfigRepo(dir = join(homedir(), '.claude')): string | undefined {
  return existsSync(join(dir, '.git')) ? dir : undefined;
}

// Git's empty tree: diffing against it shows every file in full, so the config reads as files
// rather than as changes. The revision selector still switches to HEAD for just the edits.
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
