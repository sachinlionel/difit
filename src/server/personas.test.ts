import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { describe, expect, it } from 'vitest';

import { parseRoute } from './agent-session.js';
import { listPersonas, parsePersona, personaAppend } from './personas.js';

const file = (frontmatter: string, body = 'You are a Kubernetes specialist.') =>
  `---\n${frontmatter}\n---\n\n${body}\n`;

describe('parsePersona', () => {
  it('reads agent files marked as personas', () => {
    expect(
      parsePersona(file('name: kubernetes\ndescription: "Manifests: overlays"\npersona: true')),
    ).toEqual({
      name: 'kubernetes',
      description: 'Manifests: overlays',
      prompt: 'You are a Kubernetes specialist.',
    });
  });

  it('skips plain subagents, broken frontmatter and unsafe names', () => {
    expect(parsePersona(file('name: quick-check\ndescription: facts'))).toBeUndefined();
    expect(parsePersona(file('name: [broken\npersona: true'))).toBeUndefined();
    expect(parsePersona(file('name: ../etc\npersona: true'))).toBeUndefined();
    expect(parsePersona('no frontmatter')).toBeUndefined();
  });

  it('lists only personas from a folder, and nothing for a missing one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'personas-'));
    try {
      writeFileSync(join(dir, 'b.md'), file('name: terraform\npersona: true'));
      writeFileSync(join(dir, 'a.md'), file('name: aws\npersona: true'));
      writeFileSync(join(dir, 'c.md'), file('name: quick-check'));
      writeFileSync(join(dir, 'notes.txt'), file('name: txt\npersona: true'));
      expect((await listPersonas(dir)).map((persona) => persona.name)).toEqual([
        'aws',
        'terraform',
      ]);
      expect(await listPersonas(join(dir, 'missing'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends the prompt under the persona name, or nothing', () => {
    expect(personaAppend({ name: 'aws', description: '', prompt: 'Be careful.' })).toBe(
      '\nPersona: aws\nBe careful.',
    );
    expect(personaAppend(undefined)).toBe('');
  });
});

describe('parseRoute', () => {
  const personas = ['mlops', 'mlops-platform', 'kubernetes'].map((name) => ({
    name,
    description: '',
    prompt: '',
  }));

  it('reads the model route and an exact persona name', () => {
    expect(parseRoute('engineering mlops-platform', personas)).toEqual({
      route: 'engineering',
      persona: 'mlops-platform',
    });
    expect(parseRoute('Routine, kubernetes.', personas)).toEqual({
      route: 'routine',
      persona: 'kubernetes',
    });
  });

  it('falls back to engineering and no persona', () => {
    expect(parseRoute('engineering none', personas)).toEqual({
      route: 'engineering',
      persona: 'none',
    });
    expect(parseRoute('', [])).toEqual({ route: 'engineering', persona: 'none' });
  });
});
