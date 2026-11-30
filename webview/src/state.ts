import type { ToolCardUpdate, TranscriptItem, ViewState } from '../../src/shared/protocol';

/** What the extension sends: a full state, a state with only the changed transcript items, or a piece of streamed
 * text or a tool card change applied to it. */
export type Action =
  | { type: 'state'; state: ViewState }
  | { type: 'statePatch'; state: Omit<ViewState, 'transcript'>; order: string[]; changed: TranscriptItem[] }
  | { type: 'delta'; id: string; kind: 'content' | 'reasoning'; text: string }
  | { type: 'toolUpdate'; id: string; patch: ToolCardUpdate };

export function reducer(state: ViewState | undefined, action: Action): ViewState | undefined {
  if (action.type === 'state') return action.state;
  if (!state) return state;
  if (action.type === 'statePatch') {
    const mine = new Map(state.transcript.map((t) => [t.id, t]));
    const changed = new Map(action.changed.map((t) => [t.id, t]));
    // Unchanged items keep their identity, so the page re-renders only what changed.
    const transcript = action.order.map((id) => changed.get(id) ?? mine.get(id)).filter((t): t is TranscriptItem => t !== undefined);
    return { ...action.state, transcript };
  }
  const transcript = state.transcript.map((item) => {
    if (item.id !== action.id) return item;
    if (action.type === 'toolUpdate') return item.kind === 'tool' ? { ...item, ...action.patch } : item;
    if (item.kind !== 'assistant') return item;
    const next = { ...item, interrupted: undefined };
    if (action.kind === 'content') next.text += action.text;
    else next.reasoning += action.text;
    return next;
  });
  return { ...state, transcript };
}
