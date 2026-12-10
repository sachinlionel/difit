import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

import { describe, expect, it } from 'vitest';

import { LOCALHOST_PRELOAD, resolvePasswordCommands } from './pgconsole.js';

// Listens the way pgconsole does (port only, no host) and prints the bound address.
const PROBE = `import http from 'node:http';
const server = http.createServer();
server.listen(0, () => { console.log(server.address().address); server.close(); });`;

describe('LOCALHOST_PRELOAD', () => {
  it('binds a host-less listen to 127.0.0.1 instead of every interface', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pgconsole-'));
    try {
      writeFileSync(join(dir, 'preload.mjs'), LOCALHOST_PRELOAD);
      writeFileSync(join(dir, 'probe.mjs'), PROBE);
      const bound = (preload: boolean) =>
        execFileSync(
          process.execPath,
          [
            ...(preload ? [`--import=${pathToFileURL(join(dir, 'preload.mjs')).href}`] : []),
            join(dir, 'probe.mjs'),
          ],
          { encoding: 'utf8' },
        ).trim();

      expect(bound(false)).toBe('::');
      expect(bound(true)).toBe('127.0.0.1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolvePasswordCommands', () => {
  it('swaps each password_command line for the password its command prints', async () => {
    const toml = [
      '[[connections]]',
      'id = "prod"',
      '  password_command = "aws secretsmanager get-secret-value | jq -r \\".reader\\""  # prod',
      '[[connections]]',
      "password_command = 'echo local'",
      'password = "kept"',
    ].join('\n');
    const ran: string[] = [];
    const resolved = await resolvePasswordCommands(toml, (command) => {
      ran.push(command);
      return Promise.resolve(command.includes('jq') ? 'p"w\\1' : 'local');
    });

    expect(ran).toEqual(['aws secretsmanager get-secret-value | jq -r ".reader"', 'echo local']);
    expect(resolved.split('\n')).toEqual([
      '[[connections]]',
      'id = "prod"',
      '  password = "p\\"w\\\\1"',
      '[[connections]]',
      'password = "local"',
      'password = "kept"',
    ]);
  });

  it('fails when a command prints nothing, so pgconsole never starts without a password', async () => {
    await expect(
      resolvePasswordCommands('password_command = "true"', () => Promise.resolve('')),
    ).rejects.toThrow('printed nothing');
  });
});
