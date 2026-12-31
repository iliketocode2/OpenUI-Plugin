import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ModelView, ViewState } from '../../src/shared/protocol';
import { post } from './api';
import { Icon } from './icons';
import { clock, extensionNow, formatTokens } from './progress';

/** With more models than this, the menu gets a filter box. */
const FILTER_FROM = 9;

export function Header({ state }: { state: ViewState }) {
  const selected = state.models.find((m) => m.id === state.selectedModel);
  return (
    <header class="header">
      <div class="row">
        <ModelMenu state={state} selected={selected} />
        <Sovereignty level={state.sovereignty} />
        <ContextMeter state={state} />
      </div>
      {(state.web.enabled || state.warmUp) && (
        <div class="row">
          <WebBadge web={state.web} />
          {state.warmUp && <WarmUpChip warm={state.warmUp} model={selected?.name ?? state.warmUp.modelId} />}
        </div>
      )}
    </header>
  );
}

/** The model picker, with the settings that belong to the selected model. Plain buttons and checkboxes rather than a
 * native list: choosing a model makes the server load it, so moving through the list must not choose one. */
function ModelMenu({ state, selected }: { state: ViewState; selected: ModelView | undefined }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    setFilter('');
    if (refocus) button.current?.focus();
  };
  // Before the browser paints: a key typed right after opening must reach the menu, not the button (a space would close it).
  useLayoutEffect(() => {
    if (!open) return undefined;
    const panel = root.current?.querySelector('.menu');
    (panel?.querySelector<HTMLElement>('input[type="search"], [aria-current="true"]:not(:disabled)') ?? focusable(panel)[0])?.focus();
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') {
      // Only closes the menu: Esc must not also stop the agent.
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = focusable(root.current?.querySelector('.menu'));
      const at = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  };
  const wanted = filter.trim().toLowerCase();
  const models = state.models.filter((m) => !wanted || m.name.toLowerCase().includes(wanted) || m.id.toLowerCase().includes(wanted));
  return (
    <div class="model" ref={root} onKeyDown={onKeyDown}>
      <button
        ref={button}
        id="model"
        class="model-button"
        aria-expanded={open}
        aria-controls="model-menu"
        aria-label={`Model: ${selected?.name ?? 'none'}`}
        title={selected ? `${selected.name}. Change the model and its settings.` : undefined}
        disabled={!state.models.length}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <span class="model-name">{selected?.name ?? 'No models'}</span>
        <Icon name="chevronDown" />
      </button>
      {open && (
        <div class="menu" id="model-menu" role="group" aria-label="Model and its settings">
          {state.models.length >= FILTER_FROM && (
            <input type="search" class="menu-filter" placeholder="Filter models" aria-label="Filter models" value={filter} onInput={(e) => setFilter((e.target as HTMLInputElement).value)} />
          )}
          <ul class="menu-models" aria-label="Models">
            {models.map((m) => (
              <li key={m.id}>
                <button
                  class="menu-item"
                  aria-current={m.id === selected?.id ? 'true' : undefined}
                  disabled={state.busy}
                  onClick={() => {
                    if (m.id !== selected?.id) post({ type: 'selectModel', id: m.id });
                    close(true);
                  }}
                >
                  <span class="menu-check">{m.id === selected?.id && <Icon name="check" />}</span>
                  <span class="menu-name">{m.name}</span>
                </button>
              </li>
            ))}
            {!models.length && <li class="menu-note">No models match.</li>}
          </ul>
          {state.busy && <p class="menu-note">Stop the agent to change the model.</p>}
          {selected && (
            <div class="menu-settings">
              <label class="menu-toggle">
                <input type="checkbox" checked={selected.local} onChange={(e) => post({ type: 'setModelLocal', id: selected.id, local: (e.target as HTMLInputElement).checked })} />
                <span>
                  Runs on infrastructure I control
                  <small>Check this only if it does. It sets the Local badge.</small>
                </span>
              </label>
              <label class="menu-toggle">
                <input type="checkbox" checked={selected.thinking} onChange={(e) => post({ type: 'setModelThinking', id: selected.id, thinking: (e.target as HTMLInputElement).checked })} />
                <span>
                  Thinking
                  <small>Off is much faster on Ollama, but plans may be weaker.</small>
                </span>
              </label>
              <button
                class="menu-item menu-context"
                onClick={() => {
                  close(false);
                  post({ type: 'setContextSize', id: selected.id });
                }}
              >
                <span>Context size</span>
                <span class="hint">{selected.contextSize.toLocaleString()} tokens…</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function focusable(within: Element | null | undefined): HTMLElement[] {
  return [...(within?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? [])];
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
      <Ring used={u.promptTokens / u.contextSize} />
      <span class="context-label">
        {u.estimated ? '~' : ''}
        {formatTokens(u.promptTokens)} / {formatTokens(u.contextSize)}
      </span>
    </button>
  );
}

/** How full the context is. It turns to the warning color where the agent starts to compact (80%). */
function Ring({ used }: { used: number }) {
  const length = 2 * Math.PI * 5.5;
  return (
    <svg class={`ring${used >= 0.8 ? ' ring-high' : ''}`} viewBox="0 0 16 16" width="16" height="16" fill="none" stroke-width="2.5" aria-hidden="true">
      <circle class="ring-track" cx="8" cy="8" r="5.5" />
      <circle class="ring-used" cx="8" cy="8" r="5.5" stroke-dasharray={`${Math.min(1, used) * length} ${length}`} transform="rotate(-90 8 8)" />
    </svg>
  );
}
