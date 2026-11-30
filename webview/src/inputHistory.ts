// Up and Down in the message box step through messages sent earlier, like a shell. Kept free of Preact so it can be
// unit tested.

/** How many sent messages are remembered. */
export const HISTORY_LIMIT = 100;
/** Longer messages (a pasted file, for example) are not remembered: the history is saved on every keystroke. */
export const ENTRY_LIMIT = 10_000;

export interface Recall {
  /** Position in `entries` being shown, counted from the newest (0); -1 when showing the user's own draft. */
  index: number;
  /** What was in the box before the first Up, restored when Down goes past the newest message. */
  draft: string;
}

export const IDLE: Recall = { index: -1, draft: '' };

/** Adds a sent message, newest first, without duplicates; an earlier copy moves to the front. */
export function remember(entries: readonly string[], text: string, limit = ENTRY_LIMIT): string[] {
  if (!text.trim() || text.length > limit) return [...entries];
  return [text, ...entries.filter((e) => e !== text)].slice(0, HISTORY_LIMIT);
}

/**
 * When browsing ends other than by stepping back to the draft (an edit, a send, text added from the editor or a
 * rewind), the draft typed before the first Up would be lost, so it becomes the newest entry, however long it is.
 */
export function keepDraft(entries: readonly string[], recall: Recall): string[] {
  return recall.index >= 0 && recall.draft.trim() ? remember(entries, recall.draft, Infinity) : [...entries];
}

/**
 * Up only recalls with the caret at the very start and Down only at the very end. Anywhere else the arrows move the
 * caret as usual, including through a long line that wraps, which has no line break to tell where its first visual
 * line ends; on the first line, Up moves the caret to the start first, so a second Up recalls.
 */
export function caretAllows(direction: 'up' | 'down', text: string, start: number, end: number): boolean {
  if (start !== end) return false;
  return direction === 'up' ? start === 0 : end === text.length;
}

/** The next step through the history, or undefined when there is nowhere to go (the key then does what it normally does). */
export function step(
  entries: readonly string[],
  recall: Recall,
  direction: 'up' | 'down',
  current: string,
): { recall: Recall; text: string } | undefined {
  if (direction === 'up') {
    const index = recall.index + 1;
    if (index >= entries.length) return undefined;
    const draft = recall.index === -1 ? current : recall.draft;
    return { recall: { index, draft }, text: entries[index]! };
  }
  if (recall.index === -1) return undefined;
  // The history can shrink while it is shown (a rewind, another session), so never step past its end.
  const index = Math.min(recall.index, entries.length) - 1;
  return index === -1 ? { recall: IDLE, text: recall.draft } : { recall: { index, draft: recall.draft }, text: entries[index]! };
}
