import { describe, expect, it } from 'vitest';

import { findingsToComments, parseReviewFindings } from './grok-review.js';

describe('parseReviewFindings', () => {
  it('reads file:line items under the Delete and Security headings', () => {
    const text = [
      'Here is the review.',
      '**Delete:**',
      '- `src/server/hub/pgconsole.ts:42`, drop the retry loop, rung 1',
      '- src/cli/hub.ts:7-9 - inline the helper (rung 6)',
      '## Security',
      '1. src/server/hub/hub-server.ts:810: path from the request reaches git unchecked; validate it',
      'Not a finding: src/x.ts has no line',
    ].join('\n');

    expect(parseReviewFindings(text)).toEqual([
      {
        filePath: 'src/server/hub/pgconsole.ts',
        line: 42,
        body: '**Lean (Grok):** drop the retry loop, rung 1',
      },
      { filePath: 'src/cli/hub.ts', line: 7, body: '**Lean (Grok):** inline the helper (rung 6)' },
      {
        filePath: 'src/server/hub/hub-server.ts',
        line: 810,
        body: '**Security (Grok):** path from the request reaches git unchecked; validate it',
      },
    ]);
  });

  it('finds nothing when both lists say none', () => {
    expect(parseReviewFindings('Delete: none\nSecurity: none')).toEqual([]);
  });

  it('turns findings into new-side comment threads by Grok', () => {
    expect(findingsToComments([{ filePath: 'a.ts', line: 3, body: 'x' }])).toEqual([
      {
        type: 'thread',
        filePath: 'a.ts',
        position: { side: 'new', line: 3 },
        body: 'x',
        author: 'Grok',
      },
    ]);
  });
});
