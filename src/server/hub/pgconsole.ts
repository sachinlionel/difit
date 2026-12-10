import { execFile, spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

// pgconsole (github.com/pgplex/pgconsole), a Postgres editor shown in the hub's Postgres panel.
// Pinned: a new version is a deliberate bump here, never whatever @latest is today.
const PGCONSOLE_VERSION = '1.3.0';
const PORT = 9877;
const STARTUP_TIMEOUT_MS = 180_000;
const CONFIG_DIR = join(homedir(), '.config', 'pgconsole');
// Your connections; without this file pgconsole runs its bundled demo database.
const PGCONSOLE_CONFIG = join(CONFIG_DIR, 'pgconsole.toml');

// pgconsole calls listen(port) without a host, which binds every network interface. Loaded into
// its node process with --import, this gives a host-less listen 127.0.0.1, so the editor (and the
// database credentials behind it) is never reachable from the network.
export const LOCALHOST_PRELOAD = `import net from 'node:net';
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const [first] = args;
  if (typeof first === 'number' || (typeof first === 'string' && /^\\d+$/.test(first))) {
    if (typeof args[1] !== 'string') args.splice(1, 0, '127.0.0.1');
  } else if (first && typeof first === 'object' && !('path' in first) && !first.host) {
    args[0] = { ...first, host: '127.0.0.1' };
  }
  return listen.apply(this, args);
};
`;

const PASSWORD_COMMAND =
  /^(\s*)password_command\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/;

// Runs a shell command from your own config, with your environment (AWS session included), and
// returns its stdout. Only stderr ever reaches an error message: stdout is the password.
function runPasswordCommand(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('sh', ['-c', command], { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`password_command failed: ${command}\n${stderr.trim().slice(-600)}`));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

// pgconsole only reads a literal `password`. A `password_command = "..."` line (our addition) is
// replaced by the command's output, so the password never sits in a file: the resolved config
// goes to pgconsole through the PGCONSOLE_CONFIG environment variable.
export async function resolvePasswordCommands(
  toml: string,
  run: (command: string) => Promise<string> = runPasswordCommand,
): Promise<string> {
  const lines = toml.split('\n');
  for (const [index, line] of lines.entries()) {
    const match = PASSWORD_COMMAND.exec(line);
    if (!match) continue;
    const command =
      match[2] !== undefined ? (JSON.parse(`"${match[2]}"`) as string) : (match[3] ?? '');
    const password = await run(command);
    if (!password) throw new Error(`password_command printed nothing: ${command}`);
    lines[index] = `${match[1] ?? ''}password = ${JSON.stringify(password)}`;
  }
  return lines.join('\n');
}

export class EmbeddedPgconsole {
  private child: ChildProcess | undefined;
  private starting: Promise<void> | undefined;

  constructor(private readonly port = PORT) {}

  private get url(): string {
    return `http://localhost:${this.port}`;
  }

  private async responding(): Promise<boolean> {
    try {
      return (await fetch(this.url)).ok;
    } catch {
      return false;
    }
  }

  // Starts pgconsole if it is not running yet (the first run downloads it, about 30 MB).
  async open(): Promise<{ url: string; demo: boolean; configPath: string }> {
    const demo = !existsSync(PGCONSOLE_CONFIG);
    if (!(await this.responding())) {
      this.starting ??= this.launch(demo).finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    }
    return { url: this.url, demo, configPath: PGCONSOLE_CONFIG };
  }

  private async launch(demo: boolean) {
    mkdirSync(CONFIG_DIR, { recursive: true });
    const preload = join(CONFIG_DIR, 'difit-localhost.mjs');
    writeFileSync(preload, LOCALHOST_PRELOAD);
    const config = demo
      ? undefined
      : await resolvePasswordCommands(readFileSync(PGCONSOLE_CONFIG, 'utf8'));
    const child = spawn(
      'npx',
      ['--yes', `@pgplex/pgconsole@${PGCONSOLE_VERSION}`, '--port', String(this.port)],
      {
        env: {
          ...process.env,
          ...(config ? { PGCONSOLE_CONFIG: config } : {}),
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`]
            .filter(Boolean)
            .join(' '),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    this.child = child;
    let output = '';
    const collect = (data: Buffer) => {
      output = (output + data.toString()).slice(-4000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let exited = false;
    child.on('exit', () => {
      exited = true;
      if (this.child === child) this.child = undefined;
    });

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.responding()) return;
      if (exited) throw new Error(`pgconsole stopped while starting:\n${output.slice(-1500)}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    child.kill();
    throw new Error(`pgconsole did not start within 3 minutes:\n${output.slice(-1500)}`);
  }

  stop() {
    this.child?.kill();
  }
}
