import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApprovalDecision, TranscriptItem } from '../../src/shared/protocol';
import { formatDuration } from '../../src/shared/format';
import { post, returnFocusToComposer } from './api';
import { Icon, type IconName } from './icons';
import { forgetViewMemory, recallView, rememberView, useViewMemory, wasOpenAtLoad } from './viewMemory';

type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

const STATUS: Record<ToolItem['status'], { icon: IconName | 'spinner'; label: string }> = {
  pending: { icon: 'more', label: 'Preparing' },
  'awaiting-approval': { icon: 'question', label: 'Waiting for your approval' },
  running: { icon: 'spinner', label: 'Running' },
  done: { icon: 'check', label: 'Done' },
  error: { icon: 'cross', label: 'Failed' },
  denied: { icon: 'denied', label: 'Denied' },
  cancelled: { icon: 'stop', label: 'Canceled' },
};

function defaultOpen(item: ToolItem): boolean {
  if (item.status === 'awaiting-approval' || item.status === 'error') return true;
  if (item.status === 'running' && item.input) return true;
  return false;
}

// Which cards are expanded is kept through the view being hidden and shown again.
export function ToolCard({ item }: { item: ToolItem }) {
  // Only the user's own clicks are kept, with the status the card had then: a card collapsed while it ran must still
  // open when its approval arrives, even if that happened while the view was hidden. The page opens and closes cards
  // on its own as their status changes.
  const [open, setOpenUnsaved] = useState(() => {
    const saved = recallView<{ open: boolean; status: string }>(`${item.id}:open`);
    return saved && saved.status === item.status ? saved.open : defaultOpen(item);
  });
  const setOpen = (next: boolean) => {
    setOpenUnsaved(next);
    rememberView(`${item.id}:open`, { open: next, status: item.status });
  };
  const prevStatus = useRef(item.status);
  useEffect(() => {
    if (prevStatus.current !== item.status) {
      if (item.status === 'awaiting-approval' || item.status === 'error') setOpenUnsaved(true);
      if (item.status === 'done' && prevStatus.current === 'running' && !item.input) setOpenUnsaved(false);
      // Settled without the buttons here (Stop, a reload): what was typed for the approval no longer matters.
      if (prevStatus.current === 'awaiting-approval') forgetViewMemory(`${item.id}:feedback`, `${item.id}:edited`);
      prevStatus.current = item.status;
    }
  }, [item.status, item.input]);
  const s = STATUS[item.status];
  const hasBody = !!(item.input || item.output || item.diff || item.image || item.approval);
  return (
    <div class={`tool tool-${item.status}`}>
      <button class="tool-head" aria-expanded={hasBody ? open : undefined} onClick={() => hasBody && setOpen(!open)} disabled={!hasBody}>
        <span class={`tool-icon icon-${item.status}`} role="img" aria-label={s.label} title={s.label}>
          {s.icon === 'spinner' ? <span class="spinner" /> : <Icon name={s.icon} />}
        </span>
        <ToolTitle title={item.title} />
        {item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0 && <span class="tool-exit">exit {item.exitCode}</span>}
        <Timing item={item} />
        {hasBody && <span class="chevron" aria-hidden="true"><Icon name={open ? 'chevronDown' : 'chevronRight'} /></span>}
      </button>
      {open && hasBody && (
        <div class="tool-body">
          {item.input && (
            <div class="io">
              <span class="io-label">IN</span>
              <pre class="io-text">{item.input}</pre>
            </div>
          )}
          {item.diff && <Diff text={item.diff} />}
          {item.image && <img class="tool-image" src={item.image} alt={item.title} />}
          {item.diffId && (
            <div class="actions tool-actions">
              <button class="btn btn-secondary btn-small" onClick={() => post({ type: 'openDiff', diffId: item.diffId! })}>
                Open diff
              </button>
            </div>
          )}
          {item.output && (
            <div class="io">
              <span class="io-label">OUT</span>
              <pre class="io-text">{item.output}</pre>
            </div>
          )}
        </div>
      )}
      {item.approval && item.status === 'awaiting-approval' && <Approval id={item.id} approval={item.approval} />}
    </div>
  );
}

/** Titles read "what — result" (see the tools); the result is secondary. */
function ToolTitle({ title }: { title: string }) {
  const at = title.indexOf(' — ');
  if (at === -1) return <span class="tool-title">{title}</span>;
  return (
    <span class="tool-title" title={title}>
      {title.slice(0, at)}
      <span class="tool-result">
        <span class="sr-only"> — </span>
        {title.slice(at + 3)}
      </span>
    </span>
  );
}

/** Shown once a tool has taken a noticeable time, so slow steps stand out without cluttering quick ones. */
const SHOW_AFTER_MS = 1000;

function Timing({ item }: { item: ToolItem }) {
  const ran = item.durationMs ?? 0;
  const waited = item.waitedMs ?? 0;
  if (ran < SHOW_AFTER_MS && waited < SHOW_AFTER_MS) return null;
  const parts = [];
  if (item.durationMs !== undefined) parts.push(`Ran for ${formatDuration(ran)}`);
  if (item.waitedMs !== undefined) parts.push(`waited ${formatDuration(waited)} for your approval`);
  const label = parts.join(', ');
  return (
    <span class="tool-time" title={label} aria-label={label}>
      {ran >= SHOW_AFTER_MS ? formatDuration(ran) : `waited ${formatDuration(waited)}`}
    </span>
  );
}

function Diff({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <pre class="diff" aria-label="Proposed changes">
      {lines.map((l, i) => {
        const cls = l.startsWith('@@') ? 'd-hunk' : l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : 'd-ctx';
        return (
          <span key={i} class={cls}>
            {l}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

function Approval({ id, approval }: { id: string; approval: NonNullable<ToolItem['approval']> }) {
  // A reason half-typed for a denial and an edited value survive the view being hidden and shown again.
  const [feedback, setFeedback] = useViewMemory<string | undefined>(`${id}:feedback`, () => undefined);
  const [edited, setEdited] = useViewMemory(`${id}:edited`, () => approval.editable?.value ?? '');
  const allowRef = useRef<HTMLButtonElement>(null);
  // The reason box takes focus once, when the user opens it: not on every render, nor on its own after a reload.
  const focusFeedback = useRef(false);
  // Take focus only for a request that just arrived, and only when nothing else has focus. Moving it while the user
  // types in the composer would let their next Space or Enter approve an action they have not read. A request that
  // was already open when the view was shown again is not new: after a reload nothing has focus, so it would always
  // take it, and one keypress would approve it unread. The status region announces new requests either way.
  useEffect(() => {
    if (wasOpenAtLoad(id)) return;
    const active = document.activeElement;
    if (!active || active === document.body) allowRef.current?.focus();
  }, []);
  const decide = (decision: ApprovalDecision) => {
    post({ type: 'approve', id, decision: approval.editable && decision.decision !== 'deny' ? { ...decision, edited: edited.trim() } : decision });
    forgetViewMemory(`${id}:feedback`, `${id}:edited`);
    returnFocusToComposer();
  };
  const danger = approval.warnings.length > 0 && approval.kind === 'command';
  return (
    <div class={`approval ${danger ? 'approval-danger' : ''}`} role="group" aria-label="Approval required">
      <p class="approval-q">{approval.question}</p>
      {approval.warnings.length > 0 && (
        <ul class="approval-warnings">
          {approval.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {approval.editable && feedback === undefined && (
        <label class="approval-edit">
          <span>{approval.editable.label}</span>
          <input type="text" value={edited} onInput={(e) => setEdited((e.target as HTMLInputElement).value)} />
        </label>
      )}
      {feedback === undefined ? (
        <div class="actions">
          <button ref={allowRef} class="btn" onClick={() => decide({ decision: 'allow' })}>
            {approval.kind === 'edit' || approval.kind === 'write' ? 'Apply' : 'Allow'}
          </button>
          {approval.allowAlways && (
            <button class="btn btn-secondary" onClick={() => decide({ decision: 'allowAlways' })} title="Adds this prefix to owuiAgent.commands.allowlist in your user settings, for every workspace">
              Always allow <code>{approval.allowAlways}</code>
            </button>
          )}
          <button class="btn btn-secondary" onClick={() => decide({ decision: 'deny' })}>
            Deny
          </button>
          <button
            class="btn btn-secondary"
            onClick={() => {
              focusFeedback.current = true;
              setFeedback('');
            }}
          >
            Deny with feedback…
          </button>
        </div>
      ) : (
        <form
          class="feedback"
          onSubmit={(e) => {
            e.preventDefault();
            decide({ decision: 'deny', feedback: feedback.trim() });
          }}
        >
          <label class="sr-only" for={`fb-${id}`}>
            Tell the agent what to do instead
          </label>
          <textarea
            id={`fb-${id}`}
            rows={2}
            value={feedback}
            placeholder="Tell the agent what to do instead"
            onInput={(e) => setFeedback((e.target as HTMLTextAreaElement).value)}
            ref={(el) => {
              if (el && focusFeedback.current) {
                focusFeedback.current = false;
                el.focus();
              }
            }}
          />
          <div class="actions">
            <button class="btn" type="submit" disabled={!feedback.trim()}>
              Send and deny
            </button>
            <button class="btn btn-secondary" type="button" onClick={() => setFeedback(undefined)}>
              Back
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
