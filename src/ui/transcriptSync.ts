import type { ToWebview, TranscriptItem, ViewState } from '../shared/protocol';

interface Sent {
  /** The item as JSON without its image, to notice any change to it. */
  sig: string;
  /** A screenshot's data URL is compared by reference: copying and comparing a megabyte on every update is the cost
   * this class exists to avoid, and the string is only replaced, never changed in place. */
  image: string | undefined;
}

/**
 * Turns each view state into the message for the chat page: the whole state the first time (and after the page
 * reloads), then only the transcript items that changed since, with the order of all items. A long session no
 * longer copies and re-sends its whole transcript, screenshots included, on every change.
 */
export class TranscriptSync {
  private sent: Map<string, Sent> | undefined;

  /** The page lost what it had (it was hidden and reloaded): send everything next time. */
  reset(): void {
    this.sent = undefined;
  }

  message(state: ViewState): ToWebview {
    const order = state.transcript.map((t) => t.id);
    const next = new Map<string, Sent>();
    const changed: TranscriptItem[] = [];
    for (const item of state.transcript) {
      const entry: Sent = { sig: JSON.stringify(item, (key, value: unknown) => (key === 'image' ? undefined : value)), image: item.kind === 'tool' ? item.image : undefined };
      next.set(item.id, entry);
      const before = this.sent?.get(item.id);
      if (!before || before.sig !== entry.sig || before.image !== entry.image) changed.push(structuredClone(item));
    }
    const first = this.sent === undefined;
    this.sent = next;
    // Two items with one id can't be told apart in a patch; send everything then (it shouldn't happen).
    if (first || next.size !== order.length) return { type: 'state', state: structuredClone(state) };
    const { transcript: _all, ...rest } = state;
    return { type: 'statePatch', state: structuredClone(rest), order, changed };
  }
}
