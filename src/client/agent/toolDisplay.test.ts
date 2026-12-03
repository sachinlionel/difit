import { describe, expect, it } from 'vitest';

import { editPreviews, summarizeTool, todoEntries } from './toolDisplay';

describe('summarizeTool', () => {
  it('shows file tools with repository-relative paths', () => {
    expect(summarizeTool('Edit', { file_path: '/repo/src/a.ts' }, '/repo')).toEqual({
      label: 'Edit',
      detail: 'src/a.ts',
      filePath: 'src/a.ts',
    });
  });

  it('prefers the Bash description over the raw command', () => {
    expect(summarizeTool('Bash', { command: 'pnpm test', description: 'Run tests' })).toEqual({
      label: 'Run',
      detail: 'Run tests',
    });
  });

  it('links difit comments to their file and line', () => {
    expect(summarizeTool('mcp__difit__add_diff_comment', { filePath: 'a.ts', line: 4 })).toEqual({
      label: 'Comment',
      detail: 'a.ts:4',
      filePath: 'a.ts',
    });
  });

  it('names unknown MCP tools by server and tool', () => {
    expect(summarizeTool('mcp__github__create_issue', { title: 'Bug' })).toEqual({
      label: 'github / create_issue',
      detail: 'Bug',
    });
  });
});

describe('editPreviews and todoEntries', () => {
  it('extracts MultiEdit hunks', () => {
    expect(editPreviews('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }] })).toEqual([
      { removed: 'a', added: 'b' },
    ]);
  });

  it('skips malformed todos', () => {
    expect(
      todoEntries({
        todos: [{ content: 'Write tests', status: 'completed' }, null, { status: 'x' }],
      }),
    ).toEqual([{ content: 'Write tests', status: 'completed' }]);
  });
});
