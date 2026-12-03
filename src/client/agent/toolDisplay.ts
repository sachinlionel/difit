// One-line summaries of Claude Code tool calls for the chat panel.

export interface ToolSummary {
  label: string;
  detail?: string;
  // Repository-relative file the call touches, when it is one (used to jump to the diff).
  filePath?: string;
}

export function relativePath(path: string, cwd?: string): string {
  if (cwd && path.startsWith(`${cwd}/`)) {
    return path.slice(cwd.length + 1);
  }
  return path;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function summarizeTool(
  name: string,
  input: Record<string, unknown>,
  cwd?: string,
): ToolSummary {
  const filePath = str(input.file_path) ?? str(input.notebook_path);
  const relative = filePath ? relativePath(filePath, cwd) : undefined;

  switch (name) {
    case 'Bash':
      return { label: 'Run', detail: str(input.description) ?? str(input.command) };
    case 'Read':
      return { label: 'Read', detail: relative, ...(relative ? { filePath: relative } : {}) };
    case 'Edit':
    case 'MultiEdit':
      return { label: 'Edit', detail: relative, ...(relative ? { filePath: relative } : {}) };
    case 'Write':
      return { label: 'Write', detail: relative, ...(relative ? { filePath: relative } : {}) };
    case 'NotebookEdit':
      return {
        label: 'Edit notebook',
        detail: relative,
        ...(relative ? { filePath: relative } : {}),
      };
    case 'Grep':
      return { label: 'Search', detail: str(input.pattern) };
    case 'Glob':
      return { label: 'Find files', detail: str(input.pattern) };
    case 'WebFetch':
      return { label: 'Fetch', detail: str(input.url) };
    case 'WebSearch':
      return { label: 'Web search', detail: str(input.query) };
    case 'Agent':
    case 'Task':
      return { label: 'Subagent', detail: str(input.description) };
    case 'TodoWrite':
      return { label: 'Update todos' };
    case 'Skill':
      return { label: 'Skill', detail: str(input.skill) };
    case 'ExitPlanMode':
      return { label: 'Plan ready' };
    case 'AskUserQuestion':
      return { label: 'Question' };
    case 'mcp__difit__add_diff_comment': {
      const path = str(input.filePath);
      const line = typeof input.line === 'number' ? `:${input.line}` : '';
      return {
        label: 'Comment',
        ...(path ? { detail: `${path}${line}`, filePath: path } : {}),
      };
    }
    default: {
      const firstString = Object.values(input).find((value) => typeof value === 'string');
      return {
        label: name.startsWith('mcp__') ? name.split('__').slice(1).join(' / ') : name,
        ...(typeof firstString === 'string' ? { detail: firstString } : {}),
      };
    }
  }
}

export interface EditPreview {
  removed: string;
  added: string;
}

export function editPreviews(name: string, input: Record<string, unknown>): EditPreview[] {
  if (name === 'Edit') {
    return [{ removed: str(input.old_string) ?? '', added: str(input.new_string) ?? '' }];
  }
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    return input.edits.map((edit: unknown) => {
      const record = (typeof edit === 'object' && edit !== null ? edit : {}) as Record<
        string,
        unknown
      >;
      return { removed: str(record.old_string) ?? '', added: str(record.new_string) ?? '' };
    });
  }
  if (name === 'Write') {
    return [{ removed: '', added: str(input.content) ?? '' }];
  }
  return [];
}

export interface TodoEntry {
  content: string;
  status: string;
}

export function todoEntries(input: Record<string, unknown>): TodoEntry[] {
  if (!Array.isArray(input.todos)) return [];
  return input.todos.flatMap((todo: unknown) => {
    if (typeof todo !== 'object' || todo === null) return [];
    const record = todo as Record<string, unknown>;
    const content = str(record.content);
    return content ? [{ content, status: str(record.status) ?? 'pending' }] : [];
  });
}
