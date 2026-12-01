import { useRef, useState } from 'preact/hooks';
import type { TranscriptItem } from '../../src/shared/protocol';
import { vscode } from './api';

/**
 * What the page keeps through VS Code's webview state. VS Code throws the page away when the view is hidden and loads
 * it again when it is shown, so anything only in component state is lost: the draft, a half-answered question, the
 * reason being typed for a denial, which cards the user expanded.
 */
interface Saved {
  draft?: string;
  sent?: string[];
  /** Per transcript item and control: `${itemId}:${what}`. Item ids are random, so sessions never share keys. */
  ui?: Record<string, unknown>;
}

/** Entries kept for cards: the newest win, so a long session's state stays small. */
const UI_LIMIT = 300;

function read(): Saved {
  const s = vscode.getState();
  return s && typeof s === 'object' ? (s as Saved) : {};
}

/** Saves part of the state, keeping the rest. */
export function saveState(patch: Partial<Saved>): void {
  vscode.setState({ ...read(), ...patch });
}

export function loadState(): Saved {
  return read();
}

function saveUi(key: string, value: unknown): void {
  const ui = { ...(read().ui ?? {}) };
  delete ui[key];
  if (value !== undefined) ui[key] = value;
  const keys = Object.keys(ui);
  for (const old of keys.slice(0, Math.max(0, keys.length - UI_LIMIT))) delete ui[old];
  saveState({ ui });
}

/**
 * useState that survives the page being reloaded. `key` names the item and the control (`${item.id}:open`). The
 * initial value is not saved, so controls nobody touched take no room.
 */
export function useViewMemory<T>(key: string, initial: () => T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    const saved = read().ui?.[key];
    return saved === undefined ? initial() : (saved as T);
  });
  const current = useRef(value);
  current.current = value;
  const set = (next: T | ((prev: T) => T)) => {
    const v = typeof next === 'function' ? (next as (p: T) => T)(current.current) : next;
    current.current = v;
    setValue(v);
    saveUi(key, v);
  };
  return [value, set];
}

/** What was kept for `key`, read once (for a control that keeps its own state and only saves the user's choices). */
export function recallView<T>(key: string): T | undefined {
  return read().ui?.[key] as T | undefined;
}

/** Keeps `value` for `key` without a state of its own (see recallView). */
export function rememberView(key: string, value: unknown): void {
  saveUi(key, value);
}

/** Forgets what was kept for controls once they no longer matter (an approval or question that was settled). */
export function forgetViewMemory(...keys: string[]): void {
  const ui = read().ui;
  if (keys.some((k) => ui?.[k] !== undefined)) for (const k of keys) saveUi(k, undefined);
}

/** Approvals already waiting when the page (re)loaded. One that was waiting before the view was shown again is not new
 * to the user, so it must not take the keyboard focus (see Approval); one that arrives later is, even on a card that
 * was already there (it was preparing). */
const openAtLoad = new Set<string>();
let loaded = false;

export function notePageState(transcript: readonly TranscriptItem[]): void {
  if (loaded) return;
  loaded = true;
  for (const t of transcript) if (t.kind === 'tool' && t.status === 'awaiting-approval') openAtLoad.add(t.id);
}

export function wasOpenAtLoad(id: string): boolean {
  return openAtLoad.has(id);
}
