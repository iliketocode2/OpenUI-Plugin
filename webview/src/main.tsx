import { render, type RefObject } from 'preact';
import { memo } from 'preact/compat';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { isCommand } from '../../src/shared/commands';
import { SOVEREIGNTY_NOTICE, SOVEREIGNTY_SUMMARY } from '../../src/shared/notice';
import type { AgentMode, HistoryEntry, QueuedMessage, ToWebview, TranscriptItem, ViewState } from '../../src/shared/protocol';
import { post, returnFocusToComposer } from './api';
import { codeOf, renderMarkdown } from './markdown';
import { CHARS_PER_OUTPUT_TOKEN, clock, extensionNow, formatTokens, replyProgress, setExtensionClock } from './progress';
import { loadState, notePageState, saveState } from './viewMemory';
import { HistoryPanel } from './History';
import { ReviewCard, RewindControl } from './Review';
import { SetupCard, needsSetup } from './Setup';
import { SummaryCard } from './Summary';
import { QuestionCard, TodoPanel } from './Question';
import { ToolCard } from './ToolCard';
import { reducer } from './state';
import { IDLE, caretAllows, keepDraft, remember, step, type Recall } from './inputHistory';
import { stripThinkTags } from '../../src/owui/reasoning';


function App() {
  const [state, dispatch] = useReducer(reducer, undefined);
  const [announcement, setAnnouncement] = useState('');
  const [history, setHistory] = useState<{ open: boolean; entries?: HistoryEntry[]; query: string }>({ open: false, query: '' });
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const insertRef = useRef<(text: string) => void>(() => undefined);

  useEffect(() => {
    const onMessage = (e: MessageEvent<ToWebview>) => {
      const msg = e.data;
      if (msg.type === 'state' || msg.type === 'statePatch' || msg.type === 'delta' || msg.type === 'toolUpdate') dispatch(msg);
      else if (msg.type === 'insertText') insertRef.current(msg.text);
      else if (msg.type === 'showHistory') setHistory((h) => ({ ...h, open: true }));
      else if (msg.type === 'history') setHistory((h) => ({ ...h, entries: msg.entries, query: msg.query }));
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Times in the state come from the extension's clock, which can differ from this view's (see progress.ts).
  setExtensionClock(state?.now);
  // What the page found when it (re)loaded is not new to the user (see Approval's focus).
  if (state) notePageState(state.transcript);
  const busy = state?.busy ?? false;
  const prevBusy = useRef(busy);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const closeHistory = () => {
    setHistory((h) => ({ ...h, open: false }));
    inputRef.current?.focus();
  };
  // Set while rendering, so it is current as soon as the panel is on screen; the panel's own focus effect runs later.
  const historyOpenRef = useRef(history.open);
  historyOpenRef.current = history.open;
  const closeHistoryRef = useRef(closeHistory);
  closeHistoryRef.current = closeHistory;
  // While the history is open, Esc closes it wherever focus is (the search box, the composer, or nothing after a
  // click on blank space) and goes no further, so it can never stop the agent. Capture runs before every other handler.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !historyOpenRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      closeHistoryRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);
  // Esc stops the agent from anywhere in the view, unless something else used the key first: closing the history,
  // or a text field. A VS Code keybinding would fire for those too, and stop a run by accident.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !busyRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      post({ type: 'stop' });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  // The transcript is a new array on every streamed chunk: one pass over it, and the user's messages keep their identity
  // while they are unchanged, so the composer's history is not rebuilt for each chunk.
  const { waiting, userTexts } = useMemo(() => scanTranscript(state?.transcript ?? []), [state?.transcript]);
  const pastMessages = useStable(userTexts);
  useEffect(() => {
    if (waiting) setAnnouncement('The agent is waiting for your input.');
  }, [waiting]);
  // Queued messages appear and disappear without focus moving, so say what happened to them.
  const queuedCount = state?.queued?.length ?? 0;
  const userCount = pastMessages.length;
  const prevQueue = useRef({ queued: queuedCount, users: userCount });
  useEffect(() => {
    const prev = prevQueue.current;
    if (queuedCount > prev.queued) setAnnouncement('Message queued. The agent gets it before its next step.');
    else if (queuedCount < prev.queued && userCount > prev.users) setAnnouncement('Your queued message was sent to the agent.');
    prevQueue.current = { queued: queuedCount, users: userCount };
  }, [queuedCount, userCount]);
  useEffect(() => {
    if (busy && !prevBusy.current) setAnnouncement('Agent is working.');
    if (!busy && prevBusy.current) {
      const last = state?.transcript[state.transcript.length - 1];
      setAnnouncement(last?.kind === 'error' ? (last.action === 'continue' ? last.text : `Error: ${last.text}`) : 'Agent finished.');
    }
    prevBusy.current = busy;
  }, [busy, state]);

  if (!state) return <div class="loading">Loading…</div>;
  const setup = needsSetup(state.connection);

  return (
    <div class="app">
      {(!setup || state.models.length > 0) && <Header state={state} />}
      {setup ? <SetupCard connection={state.connection} /> : <Connection state={state} />}
      {!state.noticeAcknowledged && <Notice />}
      {history.open ? (
        <HistoryPanel
          entries={history.entries}
          query={history.query}
          currentId={state.sessionId}
          onClose={closeHistory}
        />
      ) : (
        <Transcript items={state.transcript} setup={setup} busy={busy} planReady={planReady(state)} warming={state.warmUp?.status === 'warming'} />
      )}
      <TodoPanel todos={state.todos} stale={!!state.todosStale && !busy} />
      <Composer
        busy={busy}
        queued={state.queued ?? []}
        waitingForYou={busy && waiting}
        disabled={!state.selectedModel}
        setup={setup}
        warming={state.warmUp?.status === 'warming'}
        mode={state.mode}
        pastMessages={pastMessages}
        inputRef={inputRef}
        insertRef={insertRef}
      />
      <div class="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>
    </div>
  );
}

function Header({ state }: { state: ViewState }) {
  const selected = state.models.find((m) => m.id === state.selectedModel);
  return (
    <header class="header">
      <div class="row">
        <label class="sr-only" for="model">
          Model
        </label>
        <select
          id="model"
          class="model-select"
          value={state.selectedModel ?? ''}
          disabled={!state.models.length || state.busy}
          onChange={(e) => post({ type: 'selectModel', id: (e.target as HTMLSelectElement).value })}
        >
          {!state.models.length && <option value="">No models</option>}
          {state.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <Sovereignty level={state.sovereignty} />
        <WebBadge web={state.web} />
        {state.warmUp && <WarmUpChip warm={state.warmUp} model={selected?.name ?? state.warmUp.modelId} />}
      </div>
      {selected && (
        <div class="row meta">
          <label class="checkbox" title="Check this only if the model runs on hardware or infrastructure you control.">
            <input
              type="checkbox"
              checked={selected.local}
              onChange={(e) => post({ type: 'setModelLocal', id: selected.id, local: (e.target as HTMLInputElement).checked })}
            />
            Runs on infrastructure I control
          </label>
          <label class="checkbox" title="Turning thinking off asks Ollama models to skip their reasoning phase. Much faster, but planning quality may drop.">
            <input
              type="checkbox"
              checked={selected.thinking}
              onChange={(e) => post({ type: 'setModelThinking', id: selected.id, thinking: (e.target as HTMLInputElement).checked })}
            />
            Thinking
          </label>
          <ContextMeter state={state} />
        </div>
      )}
    </header>
  );
}

function Sovereignty({ level }: { level: ViewState['sovereignty'] }) {
  if (level === 'none') return null;
  const local = level === 'local';
  return (
    <span
      class={`badge ${local ? 'badge-ok' : 'badge-warn'}`}
      title={
        local
          ? 'You marked this model as running on infrastructure you control. Prompts go only to your Open WebUI.'
          : 'Prompts go only to your Open WebUI, but this model is not marked as local. It may be proxied to a cloud provider.'
      }
    >
      <span aria-hidden="true">●</span> {local ? 'Local' : 'Unverified'}
    </span>
  );
}

const WEB_LABEL: Record<ViewState['web']['verification'], { text: (engine?: string) => string; ok: boolean; hint: string }> = {
  verified: { text: () => 'Web: SearXNG ✓', ok: true, hint: 'Web search is on and Open WebUI reports a SearXNG engine. Queries still reach the internet through it; each one is shown to you first.' },
  unverified: { text: () => 'Web: unverified', ok: false, hint: 'Web search is on, but the search engine Open WebUI uses could not be checked.' },
  'other-engine': { text: (e) => `Web: ${e ?? 'third-party'}`, ok: false, hint: 'Open WebUI sends web searches to a third-party engine.' },
  'disabled-on-server': { text: () => 'Web: off in Open WebUI', ok: false, hint: 'Web search is turned off in Open WebUI.' },
  unavailable: { text: () => 'Web: unavailable', ok: false, hint: 'This Open WebUI version does not offer web search.' },
};

function WebBadge({ web }: { web: ViewState['web'] }) {
  if (!web.enabled) return null;
  const l = WEB_LABEL[web.verification];
  return (
    <span class={`badge ${l.ok ? 'badge-ok' : 'badge-warn'}`} title={[l.hint, web.detail].filter(Boolean).join(' ')}>
      {l.text(web.engine)}
    </span>
  );
}

function WarmUpChip({ warm, model }: { warm: NonNullable<ViewState['warmUp']>; model: string }) {
  const [now, setNow] = useState(() => extensionNow());
  useEffect(() => {
    if (warm.status !== 'warming') return undefined;
    const timer = setInterval(() => setNow(extensionNow()), 1000);
    return () => clearInterval(timer);
  }, [warm.status, warm.startedAt]);
  if (warm.status === 'failed') {
    return (
      <span class="badge badge-warn warmup" title={`Could not load ${model} in advance${warm.error ? `: ${warm.error}` : ''}. The first message may be slow.`}>
        Warm-up failed
      </span>
    );
  }
  return (
    <span
      class="badge warmup warmup-active"
      role="status"
      title={`The server is loading ${model} and reading the agent's instructions, so the first reply does not have to wait for them. You can send a message now; it is answered when this finishes.`}
    >
      <span class="spinner" aria-hidden="true" />
      Loading model… <span class="warmup-clock">{clock(now - warm.startedAt)}</span>
    </span>
  );
}

/** Whether a card waits for the user (an approval, a question), and the text of each user message. */
function scanTranscript(transcript: readonly TranscriptItem[]): { waiting: boolean; userTexts: string[] } {
  let waiting = false;
  const userTexts: string[] = [];
  for (const t of transcript) {
    if (t.kind === 'user') userTexts.push(t.text);
    else if ((t.kind === 'tool' && t.status === 'awaiting-approval') || (t.kind === 'question' && t.status === 'open')) waiting = true;
  }
  return { waiting, userTexts };
}

/** The previous array while the new one has the same strings, so memos that depend on it keep their value. */
function useStable(next: string[]): string[] {
  const kept = useRef(next);
  const prev = kept.current;
  if (prev !== next && (prev.length !== next.length || prev.some((v, i) => v !== next[i]))) kept.current = next;
  return kept.current;
}

function ContextMeter({ state }: { state: ViewState }) {
  const u = state.usage;
  if (!u) return null;
  const pct = Math.min(100, Math.round((u.promptTokens / u.contextSize) * 100));
  const model = state.models.find((m) => m.id === state.selectedModel);
  const max = model?.maxContext ? ` The model supports up to ${model.maxContext.toLocaleString()}.` : '';
  const title =
    `${u.estimated ? 'About ' : ''}${u.promptTokens} of ${u.contextSize} tokens used (${pct}%). ` +
    (u.contextSource === 'default'
      ? `Default context size, sent to Ollama as num_ctx.${max} Click to change it.`
      : u.contextSource === 'server'
        ? `Context size from the model's parameters in Open WebUI, sent to Ollama as num_ctx.${max} Click to override it.`
        : `Context size you set for this model, sent to Ollama as num_ctx.${max} Click to change it.`);
  return (
    <button class="context" title={title} aria-label={`Context: ${title}`} disabled={!model} onClick={() => model && post({ type: 'setContextSize', id: model.id })}>
      <meter min={0} max={u.contextSize} low={u.contextSize * 0.6} high={u.contextSize * 0.8} optimum={0} value={u.promptTokens} aria-hidden="true" />
      <span class="context-label">
        {u.estimated ? '~' : ''}
        {formatTokens(u.promptTokens)} / {formatTokens(u.contextSize)}
      </span>
    </button>
  );
}

function Notice() {
  return (
    <section class="notice" aria-labelledby="notice-title">
      <h2 id="notice-title">Where your data goes</h2>
      <p>{SOVEREIGNTY_SUMMARY}</p>
      <details>
        <summary>Learn more</summary>
        {SOVEREIGNTY_NOTICE.map((p, i) => (
          <p key={i}>{p}</p>
        ))}
      </details>
      <button class="btn btn-secondary" onClick={() => post({ type: 'acknowledgeNotice' })}>
        Got it
      </button>
    </section>
  );
}

function Connection({ state }: { state: ViewState }) {
  const c = state.connection;
  return (
    <>
      {c.insecure && (
        <div class="banner banner-warn" role="alert">
          {c.baseUrl} uses plain HTTP on a non-local address. Your API key and prompts travel unencrypted on the network.
        </div>
      )}
      {c.status === 'error' && (
        <div class="banner banner-error" role="alert">
          <p>{c.error}</p>
          <div class="actions">
            {c.keyRejected && (
              <button class="btn" onClick={() => post({ type: 'setApiKey' })}>
                Replace API key
              </button>
            )}
            <button class="btn btn-secondary" onClick={() => post({ type: 'setBaseUrl' })}>
              Change server address
            </button>
            <button class="btn btn-secondary" onClick={() => post({ type: 'refreshModels' })}>
              Retry
            </button>
          </div>
        </div>
      )}
      {c.status === 'connecting' && !state.models.length && <div class="banner">Connecting to {c.baseUrl}…</div>}
      {c.status === 'ok' && !state.models.length && (
        <div class="banner banner-warn" role="alert">
          <p>
            Connected to Open WebUI, but your account has no models to use. In Open WebUI, add a model or connect Ollama (Admin Panel → Settings →
            Connections), and check that your account may use it (Admin Panel → Models, or the model's access settings). Then click Refresh.
          </p>
          <div class="actions">
            <button class="btn" onClick={() => post({ type: 'refreshModels' })}>
              Refresh
            </button>
            <button class="btn btn-secondary" onClick={() => post({ type: 'openSettings' })}>
              Open settings
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** A plan-mode run has ended with the agent's answer, which should be its plan. */
function planReady(state: ViewState): boolean {
  if (state.mode !== 'plan' || state.busy) return false;
  const last = state.transcript[state.transcript.length - 1];
  return last?.kind === 'assistant' && !last.streaming && !last.stopped && !!last.text.trim();
}

function Transcript({ items, setup, busy, planReady, warming }: { items: TranscriptItem[]; setup: boolean; busy: boolean; planReady: boolean; warming: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onScroll = () => {
    const el = ref.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('href');
      if (href) post({ type: 'openLink', href });
    }
  };
  return (
    <main class="transcript" ref={ref} onScroll={onScroll} onClick={onClick} aria-label="Conversation" tabIndex={0}>
      {!items.length && !setup && <p class="empty">Ask a question to start.</p>}
      {items.map((item) => (
        <Item key={item.id} item={item} busy={busy} warming={warming} />
      ))}
      {planReady && (
        <div class="plan-actions">
          <button class="btn" onClick={() => post({ type: 'implementPlan' })} title="Switch back to the mode you used before planning and ask the agent to carry out this plan.">
            Implement this plan
          </button>
          <span class="hint">or reply to change the plan</span>
        </div>
      )}
    </main>
  );
}

function time(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Unchanged items keep their identity in the state (see reducer), so while a reply streams only that reply re-renders,
 * not every earlier message, tool card and diff of a long session. */
const Item = memo(function Item({ item, busy, warming }: { item: TranscriptItem; busy: boolean; warming: boolean }) {
  switch (item.kind) {
    case 'user':
      return (
        <article class="msg msg-user" aria-label="You">
          <div class="msg-head">
            <span class="who">You</span>
            <time>{time(item.ts)}</time>
            {item.checkpoint && <RewindControl itemId={item.id} disabled={busy} />}
          </div>
          <div class="msg-body plain">{item.text}</div>
        </article>
      );
    case 'assistant':
      return <AssistantItem item={item} warming={warming} />;
    case 'tool':
      return <ToolCard item={item} />;
    case 'question':
      return <QuestionCard item={item} />;
    case 'review':
      return <ReviewCard item={item} />;
    case 'summary':
      return <SummaryCard item={item} />;
    case 'error':
      return (
        // A pause at the step limit is a checkpoint for the user, not a failure.
        <div class={`banner ${item.action === 'continue' ? 'banner-warn banner-pause' : 'banner-error'}`} role={item.action === 'continue' ? 'status' : 'alert'}>
          <p>{item.text}</p>
          {item.action && (
            <div class="actions">
              {item.action === 'setApiKey' && (
                <button class="btn" onClick={() => post({ type: 'setApiKey' })}>
                  Set API key
                </button>
              )}
              {item.action === 'openSettings' && (
                <button class="btn" onClick={() => post({ type: 'openSettings' })}>
                  Open settings
                </button>
              )}
              {item.action === 'retry' && (
                <button class="btn" onClick={() => post({ type: 'retry' })}>
                  Retry
                </button>
              )}
              {item.action === 'setContextSize' && (
                <button class="btn" onClick={() => post({ type: 'setContextSize', id: '' })}>
                  Set context size
                </button>
              )}
              {item.action === 'continue' && (
                <button class="btn" onClick={() => post({ type: 'continue' })}>
                  Continue
                </button>
              )}
            </div>
          )}
        </div>
      );
    case 'notice':
      return (
        <div class="notice-line" role="note">
          {item.text}
        </div>
      );
    case 'warning':
      return (
        <div class="banner banner-warn" role="note">
          {item.text}
        </div>
      );
  }
});

function AssistantItem({ item, warming }: { item: Extract<TranscriptItem, { kind: 'assistant' }>; warming: boolean }) {
  // While streaming, the whole answer would be parsed again for every chunk (every 40 ms), which grows with its length.
  const shown = useThrottled(item.text, item.streaming ? MARKDOWN_STREAM_MS : 0);
  const html = useMemo(() => renderMarkdown(shown, { codeActions: !item.streaming }), [shown, item.streaming]);
  const thinking = item.streaming && !item.text;
  // A once-a-second tick while the reply streams, for the clock and the rate.
  const [now, setNow] = useState(() => extensionNow());
  useEffect(() => {
    if (!item.streaming) return undefined;
    setNow(extensionNow());
    const timer = setInterval(() => setNow(extensionNow()), 1000);
    return () => clearInterval(timer);
  }, [item.streaming]);
  const progress = replyProgress(item, item.streaming ? Math.max(now, extensionNow()) : now, warming);
  return (
    <article class="msg msg-assistant" aria-label="Assistant" aria-busy={item.streaming}>
      <div class="msg-head">
        <span class="who">Assistant</span>
        <time>{time(item.ts)}</time>
        {item.stopped && <span class="tag">Stopped</span>}
        {!item.streaming && progress && (
          <span class="reply-stats" title={progress.detail}>
            {progress.label}
            {progress.rate && ` · ${progress.rate}`}
            <span class="sr-only">. {progress.detail}</span>
          </span>
        )}
        {!item.streaming && item.text.trim() && <CopyButton text={item.text} />}
      </div>
      {item.reasoning && (
        <details class="reasoning">
          <summary>{thinking ? 'Reasoning' : `Reasoning (${formatTokens(Math.round(item.reasoning.length / CHARS_PER_OUTPUT_TOKEN))} tokens approx.)`}</summary>
          <div class="reasoning-body plain">{item.reasoning}</div>
        </details>
      )}
      {item.streaming && progress && (
        <div class="pending reply-progress" title={progress.detail}>
          <span class="spinner" aria-hidden="true" />
          {/* Announced when the phase changes (waiting, thinking, writing); the ticking numbers are not. */}
          <span role="status">{progress.label}…</span>
          {/* The ticking numbers are for sight; screen readers get the stable label. */}
          <span class="reply-clock" aria-hidden="true">
            {progress.clock}
            {progress.rate && ` · ${progress.rate}`}
          </span>
        </div>
      )}
      {item.text && <div class="msg-body markdown" onClick={onCodeAction} dangerouslySetInnerHTML={{ __html: html }} />}
      {item.interrupted && <div class="interrupted">{item.interrupted}</div>}
    </article>
  );
}

/** Copies the answer as Markdown, the way the model wrote it, through VS Code's clipboard. */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      class="link copy"
      title="Copy this answer as Markdown"
      aria-label={copied ? 'Copied' : 'Copy this answer'}
      onClick={() => {
        post({ type: 'copyText', text: stripThinkTags(text).trim() });
        setCopied(true);
      }}
    >
      {copied ? 'Copied ✓' : 'Copy'}
    </button>
  );
}

const MODES: { id: AgentMode; label: string; hint: string }[] = [
  { id: 'plan', label: 'Plan', hint: 'Read-only: the agent investigates, asks questions and replies with a plan. Switch mode when you want it implemented.' },
  { id: 'ask', label: 'Ask before edits', hint: 'Every file change and every command that is not allow-listed asks for approval.' },
  { id: 'auto', label: 'Auto-accept edits', hint: 'File changes inside the workspace apply immediately. Commands still ask unless allow-listed. Allow-listed commands such as npm test then run code the agent can change without asking, so use this only in repositories you trust.' },
  { id: 'review', label: 'Auto-accept, review at end', hint: 'File changes apply immediately; when the agent finishes you keep or revert each changed file. Commands still ask unless allow-listed. Allow-listed commands such as npm test then run code the agent can change without asking, so use this only in repositories you trust.' },
];

function Composer({
  busy,
  queued,
  waitingForYou,
  disabled,
  setup,
  warming,
  mode,
  pastMessages,
  inputRef,
  insertRef,
}: {
  busy: boolean;
  /** Messages sent while the agent works, delivered before its next step. */
  queued: QueuedMessage[];
  /** An approval or question is open, so the agent's next step waits for the user's answer first. */
  waitingForYou: boolean;
  disabled: boolean;
  /** The server address or API key is still missing. */
  setup: boolean;
  warming: boolean;
  mode: AgentMode;
  /** The user's messages in the open conversation, oldest first. */
  pastMessages: string[];
  inputRef: RefObject<HTMLTextAreaElement>;
  insertRef: RefObject<(text: string) => void>;
}) {
  const saved = useMemo(() => loadState(), []);
  const [text, setText] = useState(saved.draft ?? '');
  const [sent, setSent] = useState<string[]>(() => (Array.isArray(saved.sent) ? saved.sent.filter((s) => typeof s === 'string') : []));
  const recall = useRef<Recall>(IDLE);
  useEffect(() => saveState({ draft: text, sent }), [text, sent]);
  // Messages sent from this view, then any older ones in the open conversation (after a resume, for example).
  const entries = useMemo(() => {
    const out = [...sent];
    const seen = new Set(sent);
    for (let i = pastMessages.length - 1; i >= 0; i--) {
      const m = pastMessages[i]!;
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
    return out;
  }, [sent, pastMessages]);
  insertRef.current = (insert: string) => {
    // Text added from the editor (or a rewind) belongs with what the user was writing, not with a message they were
    // only looking at in the history, so browsing goes back to the draft first.
    const shown = recall.current;
    recall.current = IDLE;
    setText((current) => {
      const prev = shown.index >= 0 ? shown.draft : current;
      return prev && !prev.endsWith('\n') && !prev.endsWith(' ') ? `${prev}\n${insert}` : `${prev}${insert}`;
    });
    inputRef.current?.focus();
  };
  const currentMode = MODES.find((m) => m.id === mode) ?? MODES[0]!;
  // While the agent works, sending queues the message for its next step; commands only work when it is idle.
  const command = isCommand(text);
  const send = () => {
    if (disabled || !text.trim() || (busy && command)) return;
    post({ type: 'send', text });
    // Resending a recalled message keeps the draft typed before Up, one entry below it.
    const shown = recall.current;
    setSent((prev) => remember(keepDraft(prev, shown), text));
    recall.current = IDLE;
    setText('');
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const box = e.target as HTMLTextAreaElement;
    const direction = e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : undefined;
    // While a recalled message is shown unchanged, the arrows keep stepping wherever the caret is.
    const browsing = recall.current.index >= 0;
    if (direction && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing && (browsing || caretAllows(direction, box.value, box.selectionStart, box.selectionEnd))) {
      const next = step(entries, recall.current, direction, box.value);
      if (!next) return;
      e.preventDefault();
      recall.current = next.recall;
      // Up leaves the caret at the start and Down at the end, so pressing the same key again keeps stepping. Set both
      // now rather than after the render, or a quick second press would see the old caret and move it instead.
      const at = direction === 'up' ? 0 : next.text.length;
      box.value = next.text;
      box.setSelectionRange(at, at);
      setText(next.text);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      post({ type: 'stop' });
    }
  };
  return (
    <footer class="composer">
      {queued.length > 0 && (
        <div class="queued">
          <ul class="queued-list" aria-label="Queued messages">
            {queued.map((q) => (
              <li key={q.id} class="queued-item">
                <span class="queued-text" title={q.text}>
                  {q.text}
                </span>
                <button
                  class="btn btn-small btn-secondary"
                  title="Take it back into the message box"
                  aria-label={`Edit queued message: ${q.text.slice(0, 60)}`}
                  onClick={() => post({ type: 'unqueue', id: q.id, edit: true })}
                >
                  Edit
                </button>
                <button
                  class="btn btn-small btn-secondary"
                  title="Don't send it"
                  aria-label={`Remove queued message: ${q.text.slice(0, 60)}`}
                  onClick={() => {
                    post({ type: 'unqueue', id: q.id, edit: false });
                    // The button goes away with the message; keep the keyboard in the composer, not on the page body.
                    inputRef.current?.focus();
                  }}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <p class="queued-note">{waitingForYou ? 'Sent once you answer the request above.' : 'Sent to the agent before its next step.'}</p>
        </div>
      )}
      <label class="sr-only" for="prompt">
        Message
      </label>
      <textarea
        id="prompt"
        ref={inputRef}
        rows={3}
        value={text}
        placeholder={
          setup
            ? 'Finish the setup above to start.'
            : disabled
            ? 'No model to send to yet. Connect to Open WebUI and pick a model above.'
            : busy
            ? 'Steer the agent: your message is sent before its next step (Ctrl+Enter). Esc stops it.'
            : warming
            ? 'The model is loading. You can send now; the reply starts once it has loaded.'
            : 'Ask anything (Ctrl+Enter to send, /plan to plan first, /compact to shrink the context)'
        }
        onInput={(e) => {
          // Editing a recalled message makes it the draft; Up starts again from the newest message. What the user was
          // typing before they pressed Up would otherwise be lost, so it becomes the newest history entry.
          const shown = recall.current;
          if (shown.index >= 0) setSent((prev) => keepDraft(prev, shown));
          recall.current = IDLE;
          setText((e.target as HTMLTextAreaElement).value);
        }}
        onKeyDown={onKeyDown}
      />
      <div class="composer-actions">
        <label class="sr-only" for="mode">
          Permission mode
        </label>
        <select id="mode" class="mode-select" value={mode} title={currentMode.hint} onChange={(e) => post({ type: 'setMode', mode: (e.target as HTMLSelectElement).value as AgentMode })}>
          {MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <span class="hint">{busy ? (command ? 'Commands work once the agent stops' : 'Ctrl+Enter to queue, Esc to stop') : 'Ctrl+Enter to send'}</span>
        {busy && (
          <button
            class="btn btn-danger"
            onClick={() => {
              post({ type: 'stop' });
              // The button goes away when the agent stops; keep the keyboard in the message box, not on the page body.
              returnFocusToComposer();
            }}
          >
            Stop
          </button>
        )}
        {(!busy || text.trim()) && (
          <button class="btn" onClick={send} disabled={disabled || !text.trim() || (busy && command)} title={busy ? 'Sent to the agent before its next step, without stopping it' : undefined}>
            {busy ? 'Queue' : 'Send'}
          </button>
        )}
      </div>
    </footer>
  );
}

render(<App />, document.getElementById('root')!);

/** How often a streaming answer's Markdown is rendered again. */
const MARKDOWN_STREAM_MS = 150;

/** `value`, updated at most every `ms` (immediately when `ms` is 0, as for a finished answer). */
function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    if (ms <= 0) {
      setShown(value);
      return undefined;
    }
    const wait = Math.max(0, last.current + ms - Date.now());
    const timer = setTimeout(() => {
      last.current = Date.now();
      setShown(value);
    }, wait);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return ms <= 0 ? value : shown;
}

/** Copy and Insert at cursor on a code block of an answer (see renderMarkdown). The buttons are part of the rendered
 * HTML, so one handler on the message serves them all. */
function onCodeAction(e: MouseEvent): void {
  const button = (e.target as Element | null)?.closest('button[data-code-action]');
  if (!button) return;
  const code = codeOf(button);
  if (!code) return;
  const action = button.getAttribute('data-code-action');
  // Insert moves to the editor, which shows the result (or VS Code says why it could not); only Copy needs a word here.
  if (action === 'insert') {
    post({ type: 'insertCode', text: code });
    return;
  }
  if (action !== 'copy') return;
  post({ type: 'copyText', text: code });
  // Brief confirmation on the button itself, for screen readers too (the accessible name is what they read).
  const label = button.textContent;
  const name = button.getAttribute('aria-label');
  button.textContent = 'Copied';
  button.setAttribute('aria-label', 'Copied');
  setTimeout(() => {
    if (!button.isConnected) return;
    button.textContent = label;
    if (name) button.setAttribute('aria-label', name);
  }, 1500);
}
