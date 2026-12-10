import { ExternalLink, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { hubRequest } from './hubApi';

interface Pgconsole {
  url: string;
  demo: boolean;
  configPath: string;
}

// pgconsole (a Postgres editor) started by the hub on localhost and shown in place.
export function PostgresPanel() {
  const [console, setConsole] = useState<Pgconsole | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    hubRequest<Pgconsole>('POST', 'pgconsole')
      .then(setConsole)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  if (error) {
    return <pre className="m-4 whitespace-pre-wrap text-xs text-github-danger">{error}</pre>;
  }
  if (!console) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-github-text-secondary">
        <Loader2 size={14} className="animate-spin" /> Starting pgconsole (the first start downloads
        it)…
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-github-border bg-github-bg-secondary px-3 py-1.5 text-xs text-github-text-secondary">
        {console.demo ? (
          <span>
            Demo database. Add your connections in <code>{console.configPath}</code> (see{' '}
            <a
              href="https://docs.pgconsole.com/getting-started/quickstart"
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              the quickstart
            </a>
            ), then restart the hub.
          </span>
        ) : (
          <span>
            Connections from <code>{console.configPath}</code>
          </span>
        )}
        <a
          href={console.url}
          target="_blank"
          rel="noreferrer"
          className="ml-auto flex items-center gap-1 hover:text-github-text-primary"
          title="Open pgconsole in its own tab"
        >
          <ExternalLink size={12} /> New tab
        </a>
      </div>
      <iframe src={console.url} title="pgconsole" className="min-h-0 flex-1 border-0" />
    </div>
  );
}
