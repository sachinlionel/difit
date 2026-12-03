import { Loader2, RefreshCw, Save, X } from 'lucide-react';
import { Highlight } from 'prism-react-renderer';
import { useCallback, useEffect, useState } from 'react';

import { useHighlightedCode } from '../hooks/useHighlightedCode';
import { getPrismLanguageFromFilename } from '../utils/languageDetection';
import Prism from '../utils/prism';
import { getSyntaxTheme } from '../utils/syntaxThemes';

import type { AppearanceSettings } from './SettingsModal';

interface LoadedFile {
  content: string;
  mtimeMs: number;
}

async function requestWorkingFile(input: RequestInfo, init?: RequestInit): Promise<unknown> {
  const response = await fetch(input, init);
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = (data as { error?: unknown }).error;
    throw new Error(typeof message === 'string' ? message : `Request failed: ${response.status}`);
  }
  return data;
}

// In-place editor for a file's working-tree copy, shown instead of its diff.
// The file watcher picks up saves, so the diff is fresh when the editor closes.
export function FileEditor({
  filePath,
  syntaxTheme = 'vsDark',
  onClose,
}: {
  filePath: string;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
  onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<LoadedFile | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = loaded !== null && value !== loaded.content;
  const conflicted = error !== null && error.includes('changed on disk');

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = (await requestWorkingFile(
        `/api/working-file?path=${encodeURIComponent(filePath)}`,
      )) as LoadedFile;
      setLoaded(data);
      setValue(data.content);
      setSaved(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [filePath]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async () => {
    if (!loaded || saving) return;
    setSaving(true);
    setError(null);
    try {
      const data = (await requestWorkingFile('/api/working-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, content: value, baseMtimeMs: loaded.mtimeMs }),
      })) as { mtimeMs: number };
      setLoaded({ content: value, mtimeMs: data.mtimeMs });
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }, [filePath, loaded, saving, value]);

  const close = () => {
    if (!dirty || window.confirm('Discard unsaved changes?')) onClose();
  };

  const language = getPrismLanguageFromFilename(filePath.split('/').pop() ?? '');
  const { actualLang } = useHighlightedCode(value, language);
  const theme = getSyntaxTheme(syntaxTheme);
  const textClass = 'font-mono text-[13px] leading-5 whitespace-pre-wrap break-words [tab-size:4]';

  return (
    <div>
      {/* Sticky, above the file header (z-10): while scrolled deep in the file,
          Save/Close stay in reach and the filename stays identifiable. */}
      <div className="sticky top-0 z-20 flex items-center gap-2 border-b border-github-border bg-github-bg-secondary px-4 py-1.5 text-xs">
        <span className="truncate font-mono text-github-text-primary">
          {filePath.split('/').pop()}
        </span>
        <span className="shrink-0 text-github-text-secondary">· editing the working copy</span>
        {dirty && <span className="text-github-warning">· unsaved changes</span>}
        {saved && !dirty && <span className="text-github-accent">· saved</span>}
        {error && <span className="truncate text-github-danger">· {error}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {conflicted && (
            <button
              type="button"
              onClick={() => void load()}
              className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary"
              title="Load the file as it is on disk now (discards this draft)"
            >
              <RefreshCw size={11} /> Reload from disk
            </button>
          )}
          <button
            type="button"
            onClick={() => void save()}
            disabled={!dirty || saving}
            className="flex items-center gap-1 rounded bg-github-accent px-2 py-0.5 font-medium text-white disabled:opacity-40"
            title="Save to the working tree (⌘S)"
          >
            {saving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />} Save
          </button>
          <button
            type="button"
            onClick={close}
            className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary"
            title="Back to the diff (Esc)"
          >
            <X size={11} /> Close
          </button>
        </div>
      </div>

      {loaded === null && !error && (
        <div className="flex items-center gap-2 px-4 py-6 text-sm text-github-text-secondary">
          <Loader2 size={14} className="animate-spin" /> Loading…
        </div>
      )}

      {loaded !== null && (
        <div
          className="max-h-[75vh] overflow-auto"
          style={{ background: theme.plain?.backgroundColor }}
        >
          <div className="relative">
            {/* The highlighted layer sizes the wrapper; the transparent textarea on top
                holds the caret and the real text. Identical metrics keep them aligned. */}
            <Highlight code={value} language={actualLang} theme={theme} prism={Prism}>
              {({ tokens, getLineProps, getTokenProps, style }) => (
                <pre
                  aria-hidden
                  className={`m-0 px-4 py-3 ${textClass}`}
                  style={{ ...style, background: 'transparent' }}
                >
                  {tokens.map((line, lineIndex) => (
                    <span key={lineIndex} {...getLineProps({ line })} style={undefined}>
                      {line.map((token, tokenIndex) => (
                        <span key={tokenIndex} {...getTokenProps({ token })} />
                      ))}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              )}
            </Highlight>
            <textarea
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setSaved(false);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 's') {
                  e.preventDefault();
                  void save();
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  close();
                } else if (e.key === 'Tab' && !e.shiftKey) {
                  e.preventDefault();
                  const target = e.currentTarget;
                  target.setRangeText('  ', target.selectionStart, target.selectionEnd, 'end');
                  setValue(target.value);
                }
              }}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              aria-label={`Edit ${filePath}`}
              className={`absolute inset-0 h-full w-full resize-none overflow-hidden bg-transparent px-4 py-3 text-transparent outline-none ${textClass}`}
              style={{ caretColor: theme.plain?.color ?? 'currentColor' }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
