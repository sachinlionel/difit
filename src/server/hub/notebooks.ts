import { execFile, spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, relative } from 'path';
import { promisify } from 'util';

import type { HubNotebook, HubNotebookKind } from '../../types/hub.js';

const run = promisify(execFile);
const SKIPPED_DIRS = new Set(['.venv', '.git', '.ipynb_checkpoints', 'node_modules']);
const KNOWLEDGE_DIRS: Record<string, HubNotebookKind> = {
  learnings: 'learnings',
  knowledge: 'knowledge',
  scratch: 'scratch',
};
const TESTING_KINDS = new Set(['feat', 'fix', 'bug', 'chore']);
const JUPYTER_START_TIMEOUT_MS = 30_000;

// The notebook project the review-pr-notebook skill writes into.
export function notebooksRoot(): string {
  return process.env.DIFIT_NOTEBOOKS ?? join(homedir(), 'pynbs');
}

function notebookTitle(path: string): string | undefined {
  try {
    const notebook = JSON.parse(readFileSync(path, 'utf8')) as {
      cells?: { cell_type: string; source: string | string[] }[];
    };
    for (const cell of notebook.cells ?? []) {
      if (cell.cell_type !== 'markdown') continue;
      const text = Array.isArray(cell.source) ? cell.source.join('') : cell.source;
      const heading = /^#+\s+(.+)$/m.exec(text);
      if (heading?.[1]) return heading[1].trim();
    }
  } catch {
    // Unreadable or not JSON: no title.
  }
  return undefined;
}

// Notebooks under the root: `<repo>/<feat|fix|bug|chore>/` for testing a PR or branch,
// `learnings/`, `knowledge/` and `scratch/` for building knowledge.
export function listNotebooks(root = notebooksRoot()): HubNotebook[] {
  const notebooks: HubNotebook[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(path);
        continue;
      }
      if (!entry.name.endsWith('.ipynb')) continue;
      const parts = relative(root, path).split('/');
      const [top = '', second = ''] = parts;
      const pr = /^pr(\d+)-/.exec(entry.name)?.[1];
      const knowledgeKind = KNOWLEDGE_DIRS[top];
      const notebook: HubNotebook = {
        path,
        relativePath: parts.join('/'),
        name: entry.name.replace(/\.ipynb$/, ''),
        kind: knowledgeKind ?? (TESTING_KINDS.has(second) ? (second as HubNotebookKind) : 'other'),
        modified: statSync(path).mtimeMs,
        ...(knowledgeKind ? {} : { repo: top }),
        ...(pr ? { pr: Number(pr) } : {}),
      };
      const title = notebookTitle(path);
      notebooks.push(title ? { ...notebook, title } : notebook);
    }
  };
  walk(root);
  return notebooks.sort((a, b) => b.modified - a.modified);
}

interface JupyterServer {
  url: string;
  token: string;
  root_dir: string;
}

async function runningServers(root: string): Promise<JupyterServer[]> {
  try {
    const { stdout } = await run('uv', ['run', 'jupyter', 'server', 'list', '--json'], {
      cwd: root,
    });
    return stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as JupyterServer);
  } catch {
    return [];
  }
}

const realpath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// A link that opens the notebook in JupyterLab: a running server whose root holds the
// notebook, or a new one started in the background from the notebooks root.
export async function jupyterUrl(path: string, root = notebooksRoot()): Promise<string> {
  const target = realpath(path);
  const link = (server: JupyterServer) => {
    const inside = relative(realpath(server.root_dir), target);
    if (inside.startsWith('..')) return undefined;
    const tree = inside.split('/').map(encodeURIComponent).join('/');
    return `${server.url}lab/tree/${tree}${server.token ? `?token=${server.token}` : ''}`;
  };
  const existing = (await runningServers(root)).map(link).find(Boolean);
  if (existing) return existing;

  const child = spawn('uv', ['run', 'jupyter', 'lab', '--no-browser'], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const deadline = Date.now() + JUPYTER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const started = (await runningServers(root)).map(link).find(Boolean);
    if (started) return started;
  }
  throw new Error('JupyterLab did not start in time');
}

const EMBED_PORT = 4950;

// The hub's own JupyterLab in the notebooks root, allowed to show inside the hub page (a
// normal JupyterLab refuses to be framed). Its token is kept, so a restarted hub reuses it.
export class EmbeddedJupyter {
  private starting: Promise<void> | undefined;
  private child: ReturnType<typeof spawn> | undefined;
  private readonly statePath = join(homedir(), '.config', 'difit', 'jupyter-embed.json');
  // Its own Jupyter config dir, so the layout and look below never reach your other JupyterLabs.
  private readonly configDir = join(homedir(), '.config', 'difit', 'jupyter');
  private readonly configPath = join(this.configDir, 'jupyter_embed_config.py');

  constructor(
    private readonly hubOrigins: string[],
    private readonly root = notebooksRoot(),
    private readonly port = EMBED_PORT,
  ) {}

  private token(): string {
    try {
      const saved = JSON.parse(readFileSync(this.statePath, 'utf8')) as { token?: string };
      if (saved.token) return saved.token;
    } catch {
      // First run.
    }
    const token = randomBytes(24).toString('hex');
    mkdirSync(dirname(this.statePath), { recursive: true });
    writeFileSync(this.statePath, `${JSON.stringify({ token })}\n`, { mode: 0o600 });
    return token;
  }

  private async responding(token: string): Promise<boolean> {
    try {
      const response = await fetch(`http://localhost:${this.port}/api/status?token=${token}`);
      return response.ok;
    } catch {
      return false;
    }
  }

  private config(token: string): string {
    const frameAncestors = ["'self'", ...this.hubOrigins].join(' ');
    return [
      `c.ServerApp.tornado_settings = {"headers": {"Content-Security-Policy": "frame-ancestors ${frameAncestors}"}}`,
      `c.ServerApp.port = ${this.port}`,
      'c.ServerApp.port_retries = 0',
      'c.ServerApp.open_browser = False',
      `c.IdentityProvider.token = "${token}"`,
      'c.LabApp.custom_css = True',
      `c.LabApp.workspaces_dir = "${join(this.configDir, 'workspaces')}"`,
      `c.LabApp.user_settings_dir = "${join(this.configDir, 'settings')}"`,
      '',
    ].join('\n');
  }

  private async start(token: string) {
    const config = this.config(token);
    if (await this.responding(token)) {
      let current: string | undefined;
      try {
        current = readFileSync(this.configPath, 'utf8');
      } catch {
        current = undefined;
      }
      if (current === config) return;
      // The running server allows different frame ancestors (e.g. it predates the
      // origin the page is now served from); replace it.
      await fetch(`http://localhost:${this.port}/api/shutdown`, {
        method: 'POST',
        headers: { Authorization: `token ${token}` },
      }).catch(() => undefined);
      const gone = Date.now() + 10_000;
      while ((await this.responding(token)) && Date.now() < gone) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    mkdirSync(join(this.configDir, 'custom'), { recursive: true });
    // Just the notebook: no menu bar (shortcuts still work).
    writeFileSync(
      join(this.configDir, 'custom', 'custom.css'),
      [
        '#jp-menu-panel { display: none !important; min-height: 0 !important; }',
        ':root { --jp-private-menubar-height: 0px !important; }',
        '',
      ].join('\n'),
    );
    // No "get notified about Jupyter news?" prompt.
    const notification = join(this.configDir, 'settings', '@jupyterlab', 'apputils-extension');
    mkdirSync(notification, { recursive: true });
    writeFileSync(
      join(notification, 'notification.jupyterlab-settings'),
      `${JSON.stringify({ fetchNews: 'false' })}\n`,
    );
    writeFileSync(this.configPath, config, { mode: 0o600 });
    this.child = spawn('uv', ['run', 'jupyter', 'lab', `--config=${this.configPath}`], {
      cwd: this.root,
      stdio: 'ignore',
      env: { ...process.env, JUPYTER_CONFIG_DIR: this.configDir },
    });
    const deadline = Date.now() + JUPYTER_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (await this.responding(token)) return;
    }
    throw new Error(`JupyterLab did not start on port ${this.port}`);
  }

  // A link for one notebook, for an iframe in the hub: single-document mode in a workspace
  // of its own, reset to no sidebars and no title each time.
  async url(path: string, pageOrigin?: string): Promise<string> {
    const token = this.token();
    // The hub page may be served from elsewhere (the Vite dev server); Jupyter
    // must allow that origin as a frame ancestor too, or the iframe is blocked.
    const origin = pageOrigin === undefined ? undefined : localOrigin(pageOrigin);
    if (origin && !this.hubOrigins.includes(origin)) {
      this.hubOrigins.push(origin);
      this.starting = undefined;
    }
    this.starting ??= this.start(token).catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    });
    await this.starting;
    const workspace = `difit-${createHash('sha1').update(path).digest('hex').slice(0, 12)}`;
    const base = `http://localhost:${this.port}`;
    await fetch(`${base}/lab/api/workspaces/${workspace}`, {
      method: 'PUT',
      headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          'layout-restorer:data': {
            main: { dock: null },
            left: { collapsed: true, visible: false, widgets: [] },
            right: { collapsed: true, visible: false, widgets: [] },
            top: { simpleVisibility: false },
            relativeSizes: [0, 1, 0],
          },
        },
        metadata: { id: workspace },
      }),
    });
    const tree = relative(realpath(this.root), realpath(path))
      .split('/')
      .map(encodeURIComponent)
      .join('/');
    return `${base}/doc/workspaces/${workspace}/tree/${tree}?token=${token}`;
  }

  stop() {
    this.child?.kill();
  }
}

// Only loopback origins may frame the embedded JupyterLab. The value is also
// written into a Python config file, so nothing else from the Origin header
// may pass through.
function localOrigin(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return local && url.origin === origin ? origin : undefined;
  } catch {
    return undefined;
  }
}
