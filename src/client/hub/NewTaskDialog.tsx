import { Loader2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import type { AgentPersona } from '../../types/agent';
import type { HubGitHubRepo, HubRepo } from '../../types/hub';

import { hubRequest } from './hubApi';

export function NewTaskDialog({
  repos,
  defaultRepoPath,
  onClose,
  onCreated,
}: {
  repos: HubRepo[];
  defaultRepoPath?: string;
  onClose: () => void;
  onCreated: (worktreePath: string) => void;
}) {
  const [repoPath, setRepoPath] = useState(defaultRepoPath ?? repos[0]?.path ?? '');
  const [task, setTask] = useState('');
  const [branch, setBranch] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cloneMode, setCloneMode] = useState(false);
  const [projectMode, setProjectMode] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [persona, setPersona] = useState('auto');
  const [personas, setPersonas] = useState<AgentPersona[]>([]);

  useEffect(() => {
    hubRequest<AgentPersona[]>('GET', 'personas')
      .then(setPersonas)
      .catch(() => setPersonas([]));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && !busy && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const submit = async () => {
    setError(null);
    setBusy(
      projectMode
        ? 'Creating project and worktree…'
        : branch.trim()
          ? 'Creating worktree…'
          : 'Naming the branch and creating worktree…',
    );
    try {
      const created = await hubRequest<{ path: string }>('POST', 'tasks', {
        ...(projectMode ? { newProject: projectName.trim() } : { repoPath }),
        task,
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        persona,
      });
      onCreated(created.path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-30 flex items-start justify-center bg-black/50 pt-24">
      <form
        className="w-[36rem] space-y-3 rounded-lg border border-github-border bg-github-bg-secondary p-4 shadow-2xl"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex items-center">
          <h2 className="text-sm font-semibold">New task</h2>
          <button
            type="button"
            onClick={onClose}
            className="ml-auto rounded p-1 text-github-text-secondary hover:bg-github-bg-tertiary"
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>

        <label className="block space-y-1">
          <span className="text-xs text-github-text-secondary">
            {projectMode ? 'New project name' : 'Repository'}
          </span>
          {cloneMode ? (
            <CloneRepoPicker
              onCancel={() => setCloneMode(false)}
              onCloned={(path) => {
                setRepoPath(path);
                setCloneMode(false);
              }}
            />
          ) : projectMode ? (
            <div className="flex gap-2">
              <input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="my-new-project"
                className="min-w-0 flex-1 rounded border border-github-border bg-github-bg-primary px-2 py-1.5 font-mono text-sm"
              />
              <button
                type="button"
                onClick={() => setProjectMode(false)}
                className="shrink-0 rounded border border-github-border px-2 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
              >
                Back
              </button>
            </div>
          ) : (
            <div className="flex gap-2">
              <select
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                className="min-w-0 flex-1 rounded border border-github-border bg-github-bg-primary px-2 py-1.5 text-sm"
              >
                {repos.map((repo) => (
                  <option key={repo.path} value={repo.path}>
                    {repo.fullName ?? repo.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setCloneMode(true)}
                className="shrink-0 rounded border border-github-border px-2 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
              >
                Clone another…
              </button>
              <button
                type="button"
                onClick={() => setProjectMode(true)}
                className="shrink-0 rounded border border-github-border px-2 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
              >
                New project…
              </button>
            </div>
          )}
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-github-text-secondary">What should Claude do?</span>
          <textarea
            autoFocus
            value={task}
            onChange={(e) => setTask(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submit();
              }
            }}
            rows={5}
            placeholder="e.g. Add retry with backoff to the S3 upload in the deploy script"
            className="w-full resize-y rounded border border-github-border bg-github-bg-primary px-2 py-1.5 text-sm"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-github-text-secondary">
            Branch <span className="text-github-text-muted">(optional, named from the task)</span>
          </span>
          <input
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="feat/short-name"
            className="w-full rounded border border-github-border bg-github-bg-primary px-2 py-1.5 font-mono text-sm"
          />
        </label>

        {personas.length > 0 && (
          <label className="block space-y-1">
            <span className="text-xs text-github-text-secondary">
              Persona <span className="text-github-text-muted">(auto picks from the task)</span>
            </span>
            <select
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              className="w-full rounded border border-github-border bg-github-bg-primary px-2 py-1.5 text-sm"
              title={personas.find((candidate) => candidate.name === persona)?.description ?? ''}
            >
              <option value="auto">Auto</option>
              <option value="none">None</option>
              {personas.map((candidate) => (
                <option key={candidate.name} value={candidate.name}>
                  {candidate.name}: {candidate.description.split('. ')[0]}
                </option>
              ))}
            </select>
          </label>
        )}

        <p className="text-xs text-github-text-muted">
          {projectMode ? (
            <>
              Creates a fresh git project next to your other repos, then a branch in a new worktree
              under <code>.worktrees/</code>, opens its diff and starts Claude on the task.
            </>
          ) : (
            <>
              Creates the branch from the latest default branch in a new worktree under{' '}
              <code>.worktrees/</code>, then opens its diff and starts Claude on the task.
            </>
          )}
        </p>

        {error && <pre className="whitespace-pre-wrap text-xs text-github-danger">{error}</pre>}

        <div className="flex items-center justify-end gap-2">
          {busy && (
            <span className="mr-auto flex items-center gap-1.5 text-xs text-github-text-secondary">
              <Loader2 size={12} className="animate-spin" /> {busy}
            </span>
          )}
          <button
            type="button"
            onClick={onClose}
            disabled={!!busy}
            className="rounded border border-github-border px-3 py-1.5 text-sm text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={
              !!busy || !task.trim() || cloneMode || (projectMode ? !projectName.trim() : !repoPath)
            }
            className="rounded bg-github-accent px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
            title="Start (⌘↩)"
          >
            Start task
          </button>
        </div>
      </form>
    </div>
  );
}

function CloneRepoPicker({
  onCancel,
  onCloned,
}: {
  onCancel: () => void;
  onCloned: (path: string) => void;
}) {
  const [available, setAvailable] = useState<HubGitHubRepo[] | null>(null);
  const [search, setSearch] = useState('');
  const [cloning, setCloning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    hubRequest<HubGitHubRepo[]>('GET', 'github-repos')
      .then(setAvailable)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const matches = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (available ?? [])
      .filter((repo) => !repo.localPath)
      .filter((repo) => !term || repo.fullName.toLowerCase().includes(term))
      .slice(0, 50);
  }, [available, search]);

  const clone = async (fullName: string) => {
    setCloning(fullName);
    setError(null);
    try {
      const cloned = await hubRequest<{ path: string }>('POST', 'clone', { fullName });
      onCloned(cloned.path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setCloning(null);
    }
  };

  return (
    <div className="space-y-1 rounded border border-github-border bg-github-bg-primary p-2">
      <div className="flex gap-2">
        <input
          autoFocus
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search GitHub repos not cloned yet"
          className="min-w-0 flex-1 rounded border border-github-border bg-github-bg-secondary px-2 py-1 text-sm"
        />
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-github-border px-2 text-xs text-github-text-secondary"
        >
          Back
        </button>
      </div>
      {error && <div className="text-xs text-github-danger">{error}</div>}
      <ul className="max-h-48 overflow-y-auto">
        {!available && !error && (
          <li className="flex items-center gap-1.5 px-1 py-1 text-xs text-github-text-muted">
            <Loader2 size={12} className="animate-spin" /> Loading from GitHub…
          </li>
        )}
        {matches.map((repo) => (
          <li key={repo.fullName}>
            <button
              type="button"
              disabled={!!cloning}
              onClick={() => void clone(repo.fullName)}
              className="flex w-full items-center gap-2 rounded px-1 py-1 text-left hover:bg-github-bg-tertiary disabled:opacity-50"
            >
              <span className="truncate text-xs">{repo.fullName}</span>
              <span className="truncate text-[11px] text-github-text-muted">
                {repo.description}
              </span>
              {cloning === repo.fullName && (
                <Loader2 size={12} className="ml-auto shrink-0 animate-spin" />
              )}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
