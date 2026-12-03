import { execFile } from 'child_process';
import { existsSync, renameSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, extname, join } from 'path';
import { promisify } from 'util';

import type { HubDockerImage, HubLargeFile } from '../../types/hub.js';

const run = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

export const DEFAULT_LARGE_FILE_MIN_MB = 500;
export const DEFAULT_DOCKER_AFTER_DAYS = 20;

// Environments and caches whose files are only useful as a whole: deleting one breaks it.
const SKIPPED_DIRS = ['.git', '.pixi', 'node_modules', '.venv', 'venv', '.Trash'];

export function largeFileRoots(codeRoots: string[]): string[] {
  return [...codeRoots, join(homedir(), 'Downloads'), join(homedir(), 'Desktop')].filter(
    (root, index, all) => existsSync(root) && all.indexOf(root) === index,
  );
}

// Files of at least `minMb` MB under `roots`, largest first.
export async function findLargeFiles(roots: string[], minMb: number): Promise<HubLargeFile[]> {
  const prune = SKIPPED_DIRS.flatMap((name, index) => [...(index ? ['-o'] : []), '-name', name]);
  const found = await Promise.all(
    roots.map(async (root) => {
      const { stdout } = await run(
        'find',
        [root, '(', ...prune, ')', '-prune', '-o', '-type', 'f', '-size', `+${minMb}M`, '-print0'],
        { maxBuffer: 64 * MB },
      ).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
      return stdout.split('\0').filter(Boolean);
    }),
  );
  const files: HubLargeFile[] = [];
  for (const path of new Set(found.flat())) {
    try {
      const stat = statSync(path);
      files.push({ path, size: stat.size, modified: stat.mtimeMs });
    } catch {
      // Gone since the scan.
    }
  }
  return files.sort((a, b) => b.size - a.size);
}

// Moves files into ~/.Trash, so they can still be recovered from the Finder.
export function moveToTrash(paths: string[]): { trashed: string[]; failed: string[] } {
  const trash = join(homedir(), '.Trash');
  const result = { trashed: [] as string[], failed: [] as string[] };
  for (const path of paths) {
    const name = basename(path);
    const extension = extname(name);
    let target = join(trash, name);
    for (let suffix = 2; existsSync(target); suffix++) {
      target = join(
        trash,
        `${name.slice(0, name.length - extension.length)} ${suffix}${extension}`,
      );
    }
    try {
      renameSync(path, target);
      result.trashed.push(path);
    } catch (error) {
      result.failed.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

// "2026-09-10 12:00:00 +0300 EEST" -> epoch ms.
export function parseDockerDate(value: string): number {
  const [date, time, zone] = value.split(' ');
  if (!date || !time || !zone) return NaN;
  return Date.parse(`${date}T${time}${zone.slice(0, 3)}:${zone.slice(3)}`);
}

interface DockerImageRow {
  ID: string;
  Repository: string;
  Tag: string;
  CreatedAt: string;
  Size: string;
}

async function docker(args: string[]): Promise<string> {
  try {
    return (await run('docker', args, { maxBuffer: 16 * MB })).stdout;
  } catch (error) {
    const message = (error as { stderr?: string }).stderr ?? String(error);
    if (/Cannot connect|daemon/i.test(message)) throw new Error('Docker is not running');
    if ((error as { code?: string }).code === 'ENOENT') throw new Error('Docker is not installed');
    throw new Error(message.trim().split('\n')[0] ?? 'docker failed');
  }
}

// Images built at least `afterDays` ago; those a container still uses are listed as kept.
export async function planDockerCleanup(
  afterDays: number,
  now = Date.now(),
): Promise<{ remove: HubDockerImage[]; kept: HubDockerImage[]; afterDays: number }> {
  const [images, containerIds] = await Promise.all([
    docker(['images', '--format', '{{json .}}']),
    docker(['ps', '-a', '-q']),
  ]);
  const containers = containerIds.split('\n').filter(Boolean);
  // The image ID behind each container, running or stopped.
  const used = new Set(
    containers.length === 0
      ? []
      : (await docker(['inspect', '--format', '{{.Image}}', ...containers]))
          .split('\n')
          .filter(Boolean)
          .map((id) => id.replace(/^sha256:/, '').slice(0, 12)),
  );
  const plan = { remove: [] as HubDockerImage[], kept: [] as HubDockerImage[], afterDays };
  for (const line of images.split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as DockerImageRow;
    const created = parseDockerDate(row.CreatedAt);
    if (!Number.isFinite(created) || now - created < afterDays * DAY_MS) continue;
    const tagged = row.Repository !== '<none>' && row.Tag !== '<none>';
    const image: HubDockerImage = {
      // Remove by name so an image with several tags loses only this one.
      ref: tagged ? `${row.Repository}:${row.Tag}` : row.ID,
      id: row.ID,
      size: row.Size,
      created,
      ageDays: Math.floor((now - created) / DAY_MS),
    };
    if (used.has(row.ID.slice(0, 12))) {
      plan.kept.push({ ...image, reason: 'a container uses it' });
    } else {
      plan.remove.push(image);
    }
  }
  return plan;
}

// `docker rmi` without --force: Docker refuses images that are still in use.
export async function removeDockerImages(
  refs: string[],
): Promise<{ removed: string[]; failed: string[] }> {
  const result = { removed: [] as string[], failed: [] as string[] };
  for (const ref of refs) {
    try {
      await docker(['rmi', ref]);
      result.removed.push(ref);
    } catch (error) {
      result.failed.push(`${ref}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}
