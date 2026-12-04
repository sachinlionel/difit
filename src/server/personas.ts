import { readdir, readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';

import { load } from 'js-yaml';

import type { AgentPersona } from '../types/agent.js';

// Personas are Claude Code agent files (~/.claude/agents/*.md) marked `persona: true`, so the
// same file works as a subagent in the terminal and as a chat persona in difit.
export interface Persona extends AgentPersona {
  prompt: string;
}

export function parsePersona(text: string): Persona | undefined {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) return undefined;
  let fields: unknown;
  try {
    fields = load(match[1] ?? '');
  } catch {
    return undefined;
  }
  if (typeof fields !== 'object' || fields === null) return undefined;
  const { name, description, persona } = fields as Record<string, unknown>;
  if (persona !== true || typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
    return undefined;
  }
  return {
    name,
    description: typeof description === 'string' ? description : '',
    prompt: (match[2] ?? '').trim(),
  };
}

export async function listPersonas(
  dir = process.env.DIFIT_PERSONAS_DIR ?? join(homedir(), '.claude', 'agents'),
): Promise<Persona[]> {
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const parsed = await Promise.all(
    files
      .filter((file) => file.endsWith('.md'))
      .sort()
      .map(async (file) => parsePersona(await readFile(join(dir, file), 'utf8').catch(() => ''))),
  );
  return parsed.filter((persona): persona is Persona => persona !== undefined);
}

export function personaAppend(persona: Persona | undefined): string {
  return persona ? `\nPersona: ${persona.name}\n${persona.prompt}` : '';
}
