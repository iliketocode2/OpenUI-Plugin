import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { OwuiClient, RetryInfo } from '../owui/client';
import { HttpError, MissingApiKeyError, isAbortError } from '../owui/errors';
import type { ResolvedModel } from '../owui/models';
import { stripThinkTags } from '../owui/reasoning';
import type { StreamDelta } from '../owui/streamAssembler';
import { CHARS_PER_TOKEN, checkTruncation, measurePrompt, outputReserve, preflight, tokensFor } from '../owui/tokens';
import type { AssistantTurn, ContentPart, ToolDefinition, Usage, WireMessage } from '../owui/types';
import { contentHash, type CheckpointManager, type PlannedChange, type RewindResult } from '../checkpoints/checkpoints';
import { describeSkills, type Skill } from '../skills/discovery';
import type { SessionRecord } from '../storage/history';
import { COMPACTION_PROMPT, compact } from './compaction';
import type { DiffStore } from '../diff/diffStore';
import type {
  AgentMode,
  ApprovalDecision,
  AskUserQuestion,
  ReviewFile,
  RewindScope,
  TodoItem,
  ToolCardUpdate,
  TranscriptItem,
  UsageView,
} from '../shared/protocol';
import type { BrowserSession } from '../browser/session';
import type { OwuiWeb } from '../owui/web';
import { allowedInMode, type ToolRegistry } from '../tools/registry';
import { truncateMiddle } from '../tools/shell/output';
import type { ProcessManager } from '../tools/shell/processManager';
import type { ShellRegistry } from '../tools/shell/shells';
import { isPrepared, type ImageAttachment, type Tool, type ToolContext, type ToolResult, type ToolSettings } from '../tools/types';
import { coerceArgs, parseArguments, validateArgs } from '../tools/validate';
import { realPath, type PathGuard } from '../workspace/paths';
import { decide } from './permissions';
import { buildRunSummary } from './runSummary';
import { modeNote, scratchpadNote } from './systemPrompt';
import { describeError, log } from '../log';
import { formatDuration } from '../shared/format';

type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;
type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;
type QuestionItem = Extract<TranscriptItem, { kind: 'question' }>;
/** A note for the model about something the user did (a rewind, a revert), and the transcript item it is about. */
type PendingNote = { text: string; item: string | null };
type TurnStart = { wire: number; transcript: number; appendAt?: number; notes?: PendingNote[] };

export interface SessionEvents {
  changed(): void;
  delta(id: string, delta: StreamDelta): void;
  toolUpdate(id: string, patch: ToolCardUpdate): void;
  usage(model: ResolvedModel, usage: Usage | null): void;
  /** Messages the user queued that a run ended without delivering, to put back in the message box. */
  unsent?(text: string): void;
}

export interface AgentEnv {
  client: OwuiClient;
  tools: ToolRegistry;
  shells: ShellRegistry;
  paths: PathGuard;
  processes: ProcessManager;
  scratchpad: string;
  ripgrep: string | undefined;
  checkpoints: CheckpointManager;
  diffs: DiffStore;
  web: OwuiWeb;
  browser: () => BrowserSession;
  closeBrowser: () => Promise<void>;
}

export interface RunContext {
  model: ResolvedModel;
  /** The agent's instructions, including the sections for enabled features such as web access. */
  systemPrompt(): string;
  mode(): AgentMode;
  allowlist(): string[];
  toolSettings: ToolSettings;
  maxIterations: number;
  warnOnce(key: string, text: string): void;
  addAllowlistEntry(entry: string): Promise<void>;
  loadContext(): Promise<{ sections: string[]; skills: Skill[] }>;
  onWorkspaceDirCreated(dir: string): void;
  toolEnabled(name: string): boolean;
  autoApproveSearches(): boolean;
  /** Whether the file is open in an editor with unsaved changes, which a write to disk would conflict with. */
  hasUnsavedChanges?(absolute: string): boolean;
}

interface PendingCall {
  id: string;
  name: string;
  arguments: string;
}

/** The system message and tools for a session. Rebuilt only when the model or tool set changes, so every
 * request in between starts with byte-identical text and Ollama can reuse its prompt cache. */
interface FrozenPrompt {
  key: string;
  system: string;
  tools: Tool[];
  defs: ToolDefinition[];
}

const USAGE_HELP =
  'Open WebUI did not report token usage for this model, so prompt-truncation detection is unavailable. ' +
  'To enable it: Admin Panel → Settings → Models → edit the model → Capabilities → enable "Usage", then Save.';

const REPEAT_LIMIT = 3;
/** Compact when the conversation would fill this much of its budget. */
const COMPACT_AT = 0.8;
/** Bounds for the correction of the character-based estimate; outside them the server's count is not plausible. */
const MIN_CORRECTION = 0.5;
const MAX_CORRECTION = 3;
/** Smaller prompts give a noisy ratio, dominated by the chat template's own tokens. */
const MIN_SAMPLE_TOKENS = 500;

export class AgentSession {
  readonly transcript: TranscriptItem[] = [];
  /** Messages the user sent while the agent worked, oldest first, waiting for the next model request. */
  readonly queued: { id: string; text: string }[] = [];
  /** A run is going (not just a compaction), so a message sent now can be queued for it. */
  private running = false;
  todos: TodoItem[] = [];
  /** The last run ended with unfinished items that the agent did not update: the list may no longer be accurate. */
  todosStale = false;
  usage: UsageView | undefined;
  private readonly wire: WireMessage[] = [];
  private controller: AbortController | undefined;
  private readonly approvals = new Map<string, (d: ApprovalDecision) => void>();
  private readonly questions = new Map<string, (answers: string[][] | undefined) => void>();
  /** Where each user message starts. `appendAt` is set when the message went into the user message before it (the wire
   * must not hold two in a row): a rewind cuts that message back to this length (text) or number of parts. `notes` are
   * the notes for the model that went out with this request (its message, or a Continue of it): a rewind that removes
   * them puts back those about what is still in the conversation. */
  private readonly turnStarts = new Map<string, TurnStart>();
  private runCheckpoint: string | undefined;
  /** Where "Auto-accept with review" starts: the checkpoint of the message the user sent. A steering message starts a new
   * request mid-run, and a Continue a new run, but the review still covers everything since that message, so a file
   * reviewed once is not offered again. */
  private reviewStart: string | undefined;
  /** Where the user's latest request starts in the transcript; a Continue belongs to the same request. */
  private requestStart = 0;
  private contextSections: string[] = [];
  private skills: Skill[] = [];
  private contextLoad: Promise<void> | undefined;
  /** Local origins the user allowed the browser tool to use; asked again in a new or reloaded session. */
  private readonly browserOrigins = new Set<string>();
  /** See ToolContext.approvedReads. */
  private readonly approvedReads = new Set<string>();
  private frozen: FrozenPrompt | undefined;
  private disposing: Promise<void> | undefined;
  /** Per model: the server's token count for the last request divided by the character-based estimate for it. Every
   * estimate is scaled by it, so planning uses the model's real tokenizer instead of a fixed ratio. Kept per model,
   * because tokenizers differ: after a switch, a ratio learned from another model could let a request overflow. */
  private readonly corrections = new Map<string, number>();
  private announcedMode: AgentMode | undefined;
  /** What the user did that the model must hear about (a code-only rewind, files reverted during review). Sent at the
   * start of the next user message, so the model is never shown a reply it did not write. */
  private pendingNotes: PendingNote[] = [];
  created: number = Date.now();
  private lastCallKey = '';
  private repeatCount = 0;
  /** Where the time of the current run went, for one log line when it ends. */
  private runStats = { turns: 0, modelMs: 0, toolMs: 0, waitMs: 0 };

  constructor(
    private readonly env: AgentEnv,
    private readonly events: SessionEvents,
    readonly id: string = randomUUID(),
  ) {}

  get scratchpad(): string {
    return this.env.scratchpad;
  }

  get busy(): boolean {
    return this.controller !== undefined;
  }

  wireMessages(): readonly WireMessage[] {
    return this.wire;
  }

  stop(): void {
    this.controller?.abort();
  }

  resolveApproval(itemId: string, decision: ApprovalDecision): void {
    this.approvals.get(itemId)?.(decision);
  }

  resolveQuestion(itemId: string, answers: string[][]): void {
    this.questions.get(itemId)?.(answers);
  }

  async rewindPreview(userItemId: string): Promise<(PlannedChange & { display: string })[] | undefined> {
    const item = this.transcript.find((t) => t.id === userItemId);
    if (!item || item.kind !== 'user' || !item.checkpoint) return undefined;
    const plan = await this.env.checkpoints.plan(item.checkpoint);
    return plan.map((c) => ({ ...c, display: this.env.paths.classify(c.absolute).display }));
  }

  async rewind(userItemId: string, scope: RewindScope): Promise<{ text: string; result?: RewindResult } | undefined> {
    if (this.busy) return undefined;
    const index = this.transcript.findIndex((t) => t.id === userItemId);
    const item = this.transcript[index];
    if (!item || item.kind !== 'user') return undefined;
    let result: RewindResult | undefined;
    // A message compacted into the summary cannot leave the conversation, so the messages after it stay, and so must
    // the checkpoints their own Rewind buttons need.
    const conversationRewinds = scope !== 'code' && this.turnStarts.has(userItemId);
    if (scope !== 'conversation' && item.checkpoint) {
      result = await this.env.checkpoints.rewind(item.checkpoint, { keepCheckpoints: !conversationRewinds });
      const display = (files: string[]) => files.map((f) => this.env.paths.classify(f).display).join(', ');
      if (result.skipped.length) this.pushWarning(`Not restored because they were not backed up (larger than 20 MB, or not regular files): ${display(result.skipped)}.`);
      if (result.failed.length) this.pushWarning(`Could not restore: ${display(result.failed)}. Check whether another program has them open.`);
    }
    if (scope !== 'code' && !this.turnStarts.has(userItemId)) {
      // The conversation stays, so the model must hear that the files changed under it, as after a code-only rewind.
      if (result) this.pendingNotes.push({ text: rewoundNote(item.text), item: item.id });
      this.pushWarning(
        result
          ? 'The code was rewound, but the conversation before that message was compacted into a summary, so it could not be rewound. Start a new session if the model should forget it.'
          : 'The conversation before that message was compacted into a summary, so it cannot be rewound. Start a new session if the model should forget it.',
      );
      this.events.changed();
      return result ? { text: '', result } : undefined;
    }
    if (scope !== 'code') {
      const start = this.turnStarts.get(userItemId);
      if (start) {
        const merged = start.appendAt === undefined ? undefined : this.wire[start.wire];
        this.wire.splice(merged ? start.wire + 1 : start.wire);
        if (merged) this.wire[start.wire] = { ...merged, content: cutContent(merged.content, start.appendAt!) };
        this.transcript.splice(start.transcript);
        this.announcedMode = undefined;
        // A note about a message or review still in the conversation stays true: the files changed under it. That holds
        // for notes not sent yet, and for notes that went out with a message this rewind removes.
        const kept = new Set(this.transcript.map((t) => t.id));
        const removed = [...this.turnStarts].filter(([id]) => !kept.has(id));
        const notes = [...removed.flatMap(([, s]) => s.notes ?? []), ...this.pendingNotes];
        this.pendingNotes = notes.filter((n, i) => n.item !== null && kept.has(n.item) && notes.findIndex((m) => m.text === n.text && m.item === n.item) === i);
        for (const [id] of removed) this.turnStarts.delete(id);
        this.followLatestRequest();
      }
    } else if (result) {
      this.pushWarning(
        `Restored the code to before "${truncateLabel(item.text)}": ${result.restored.length} file(s) restored, ${result.deleted.length} deleted. The conversation was kept; tell the agent what changed.`,
      );
      this.pendingNotes.push({ text: rewoundNote(item.text), item: item.id });
    }
    this.events.changed();
    return { text: item.text, ...(result ? { result } : {}) };
  }

  async reviewDecision(itemId: string, absolute: string | undefined, decision: 'keep' | 'revert'): Promise<void> {
    const item = this.transcript.find((t) => t.id === itemId);
    if (!item || item.kind !== 'review' || this.busy) return;
    // Review files are stored by real path (checkpoints track them that way); accept any spelling of the same file.
    const target = absolute === undefined ? undefined : realPath(absolute);
    for (const f of item.files) {
      if (f.decision || (target !== undefined && f.absolute !== target)) continue;
      if (decision === 'revert' && !(await this.env.checkpoints.revertFile(item.checkpoint, f.absolute).catch(() => false))) {
        this.pushWarning(`Could not revert ${f.display}.`);
        f.decision = 'kept';
        continue;
      }
      f.decision = decision === 'revert' ? 'reverted' : 'kept';
    }
    if (item.files.every((f) => f.decision)) {
      item.status = 'done';
      const reverted = item.files.filter((f) => f.decision === 'reverted').map((f) => f.display);
      if (reverted.length) this.pendingNotes.push({ text: `[During review the user reverted these files to their earlier state: ${reverted.join(', ')}.]`, item: item.id });
    }
    this.events.changed();
  }

  /** Points the run summary and review at the newest request still in the transcript, so a Continue after a rewind or
   * a restore reports against that request's checkpoint rather than one that was rewound or never set. */
  private followLatestRequest(): void {
    let index = -1;
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      if (this.transcript[i]!.kind === 'user') {
        index = i;
        break;
      }
    }
    const user = this.transcript[index];
    this.requestStart = Math.max(0, index);
    this.runCheckpoint = user?.kind === 'user' ? user.checkpoint : undefined;
    // The review covers the whole request, as during the run (see send): a steering message continues the one before.
    this.reviewStart = this.runCheckpoint;
    for (let i = index; i >= 0; i--) {
      const t = this.transcript[i]!;
      if (t.kind !== 'user') continue;
      if (t.checkpoint && this.env.checkpoints.get(t.checkpoint)) this.reviewStart = t.checkpoint;
      if (!t.steering) break;
    }
  }

  canResume(): boolean {
    const last = this.wire[this.wire.length - 1];
    return !this.busy && !!last && last.role !== 'assistant';
  }

  async send(text: string, ctx: RunContext): Promise<void> {
    if (this.busy) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.controller = new AbortController();
    this.startRequest(trimmed, ctx);
    this.reviewStart = this.runCheckpoint;
    await this.run(ctx);
  }

  /** Adds a message the user sent while the agent works. It is delivered before the agent's next model request (see
   * run), so the user can steer without stopping. Returns false when no run is going (send it instead). */
  enqueue(text: string): boolean {
    const trimmed = text.trim();
    if (!this.running || !trimmed) return false;
    this.queued.push({ id: randomUUID(), text: trimmed });
    this.events.changed();
    return true;
  }

  /** Takes a queued message back before it is delivered; returns its text, or undefined if it was already sent. */
  unqueue(id: string): string | undefined {
    const i = this.queued.findIndex((q) => q.id === id);
    if (i === -1) return undefined;
    const [q] = this.queued.splice(i, 1);
    this.events.changed();
    return q!.text;
  }

  /** A new request from the user: a message with its own checkpoint (so Rewind works on it) and run summary. */
  private startRequest(text: string, ctx: RunContext, wireText = text, steering = false): void {
    const id = randomUUID();
    const transcriptStart = this.transcript.length;
    const user: Extract<TranscriptItem, { kind: 'user' }> = { id, kind: 'user', text, ts: Date.now(), ...(steering ? { steering: true } : {}) };
    this.requestStart = this.transcript.length;
    this.transcript.push(user);
    const cp = this.env.checkpoints.begin(text);
    user.checkpoint = cp.id;
    this.runCheckpoint = cp.id;
    const notes = this.pendingNotes;
    const at = this.pushUser(this.withNotes(wireText, ctx.mode()));
    this.turnStarts.set(id, {
      wire: at.wire,
      transcript: transcriptStart,
      ...(at.appendAt === undefined ? {} : { appendAt: at.appendAt }),
      ...(notes.length ? { notes } : {}),
    });
    this.lastCallKey = '';
    this.repeatCount = 0;
    this.events.changed();
  }

  /** Delivers the queued messages as one request, closing the summary of the request the agent was working on. */
  private deliverQueued(ctx: RunContext): void {
    const texts = this.queued.splice(0).map((q) => q.text);
    if (!texts.length) return;
    this.pushSummary();
    const text = texts.join('\n\n');
    // The model sees why a new message arrives in the middle of its work, and that it changes what to do next.
    this.startRequest(text, ctx, `[The user sent this while you were working. Take it into account from now on; it may change or replace the task.]\n\n${text}`, true);
  }

  /** Adds user text to the wire. Right after another user message (images from view_image, a request the model gave an
   * empty reply to) it goes into that message instead: some chat templates refuse two user messages in a row. */
  private pushUser(text: string): { wire: number; appendAt?: number } {
    const last = this.wire[this.wire.length - 1];
    if (last?.role !== 'user') {
      this.wire.push({ role: 'user', content: text });
      return { wire: this.wire.length - 1 };
    }
    const wire = this.wire.length - 1;
    const content = last.content ?? '';
    if (Array.isArray(content)) {
      this.wire[wire] = { ...last, content: [...content, { type: 'text', text }] };
      return { wire, appendAt: content.length };
    }
    this.wire[wire] = { ...last, content: content ? `${content}\n\n${text}` : text };
    return { wire, appendAt: content.length };
  }

  async resume(ctx: RunContext): Promise<void> {
    if (!this.canResume()) return;
    if (ctx.mode() !== this.announcedMode || this.pendingNotes.length) {
      // The notes go out inside the request being continued, and leave the conversation with it on a rewind.
      const notes = this.pendingNotes;
      this.pushUser(this.withNotes('Continue.', ctx.mode()));
      const request = this.transcript[this.requestStart];
      const start = request && this.turnStarts.get(request.id);
      if (start && notes.length) start.notes = [...(start.notes ?? []), ...notes];
    }
    await this.run(ctx);
  }

  /** Puts the pending notes, and the permission mode when it changed, in front of a user message. They go in the
   * conversation rather than the system prompt, so a change appends text instead of invalidating the cached prefix. */
  private withNotes(text: string, mode: AgentMode): string {
    const notes = mode === this.announcedMode ? [] : [modeNote(mode)];
    // The mode is unannounced at the start of a session and whenever the model may no longer see earlier notes
    // (after compaction, a rewind or a restore): the scratchpad note goes with it then.
    if (this.announcedMode === undefined) notes.push(scratchpadNote(this.env.scratchpad));
    this.announcedMode = mode;
    notes.push(...this.pendingNotes.map((n) => n.text));
    this.pendingNotes = [];
    return notes.length ? `${notes.join('\n')}\n\n${text}` : text;
  }

  /** Ends the run and stops the session's processes and browser. A second call (VS Code disposing the controller while
   * deactivate waits for the same session) gets the same promise, so it really waits for the processes to stop. */
  dispose(): Promise<void> {
    this.disposing ??= (async () => {
      this.stop();
      await Promise.all([this.env.processes.stopAll(), this.env.closeBrowser()]);
    })();
    return this.disposing;
  }

  async compactNow(ctx: RunContext): Promise<void> {
    if (this.busy) return;
    if (this.wire.length < 3) {
      this.pushNotice('Nothing to compact yet.');
      this.events.changed();
      return;
    }
    this.controller = new AbortController();
    this.events.changed();
    try {
      await this.maybeCompact(ctx, this.controller.signal, true);
    } finally {
      this.controller = undefined;
      this.events.changed();
    }
  }

  toRecord(title: string, model: string | undefined, mode: AgentMode): SessionRecord {
    const record: SessionRecord = {
      version: 1,
      id: this.id,
      title,
      created: this.created,
      updated: Date.now(),
      mode,
      transcript: this.transcript,
      wire: this.wire,
      todos: this.todos,
      checkpoints: this.env.checkpoints.serialize(),
      ...(this.todosStale ? { todosStale: true } : {}),
      scratchpad: this.env.scratchpad,
      turns: [...this.turnStarts],
    };
    if (model) record.model = model;
    if (this.pendingNotes.length) {
      record.notes = this.pendingNotes.map((n) => n.text);
      record.noteItems = this.pendingNotes.map((n) => n.item);
    }
    if (this.queued.length) record.queued = this.queued.map((q) => q.text);
    return record;
  }

  restore(record: SessionRecord): void {
    this.created = record.created;
    this.transcript.splice(0, this.transcript.length, ...record.transcript);
    this.wire.splice(0, this.wire.length, ...record.wire);
    this.todos = record.todos ?? [];
    this.todosStale = record.todosStale ?? false;
    this.pendingNotes = (record.notes ?? []).map((text, i) => ({ text, item: record.noteItems?.[i] ?? null }));
    this.announcedMode = undefined;
    this.env.checkpoints.restore(record.checkpoints ?? []);
    this.turnStarts.clear();
    for (const [id, start] of record.turns ?? []) this.turnStarts.set(id, start);
    this.followLatestRequest();
    for (const t of this.transcript) {
      if (t.kind === 'tool' && (t.status === 'awaiting-approval' || t.status === 'running' || t.status === 'pending')) {
        t.status = 'cancelled';
        t.approval = undefined;
      }
      if (t.kind === 'question' && t.status === 'open') t.status = 'cancelled';
      if (t.kind === 'assistant' && t.streaming) {
        t.streaming = false;
        t.stopped = true;
      }
    }
    // Sessions saved before 0.7.0 can hold arguments that are not JSON, which servers may refuse on every later request.
    for (let i = 0; i < this.wire.length; i++) {
      const m = this.wire[i]!;
      if (m.role !== 'assistant' || !m.tool_calls?.some((c) => wireArguments(c.function.arguments) !== c.function.arguments)) continue;
      this.wire[i] = { ...m, tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: wireArguments(c.function.arguments) } })) };
    }
    const answered = new Set(this.wire.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
    for (let i = 0; i < this.wire.length; i++) {
      const m = this.wire[i]!;
      if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
      const missing = m.tool_calls.filter((c) => !answered.has(c.id));
      if (!missing.length) continue;
      let at = i + 1;
      while (at < this.wire.length && this.wire[at]!.role === 'tool') at++;
      this.wire.splice(at, 0, ...missing.map((c) => ({ role: 'tool' as const, tool_call_id: c.id, content: 'Not run: the session was closed before this tool finished.' })));
      for (const [id, start] of this.turnStarts) if (start.wire >= at) this.turnStarts.set(id, { ...start, wire: start.wire + missing.length });
    }
    // Saved while the agent worked, with messages it had not delivered yet: they go back to the message box.
    const queued = record.queued ?? [];
    if (queued.length) {
      const one = queued.length === 1;
      this.pushNotice(`The session closed before your queued message${one ? ' was' : 's were'} delivered, so ${one ? 'it is' : 'they are'} back in the message box.`);
      this.events.unsent?.(queued.join('\n\n'));
    }
  }

  /** Project instructions, memory and skills are read once per session; a memory change made with update_memory is
   * already in the conversation as that tool's result. */
  private loadContextOnce(ctx: RunContext): Promise<void> {
    // Every caller waits for the same load: a second message sent while it runs (or the warm-up racing the first
    // message) must not build a prompt without AGENTS.md, memory and skills, which would then stay frozen.
    this.contextLoad ??= (async () => {
      try {
        const loaded = await ctx.loadContext();
        this.contextSections = loaded.sections;
        this.skills = loaded.skills;
      } catch (e) {
        log.warn(`Could not load AGENTS.md, project memory or skills: ${describeError(e)}`);
        this.contextSections = [];
        this.skills = [];
      }
    })();
    return this.contextLoad;
  }

  private async prompt(ctx: RunContext): Promise<FrozenPrompt> {
    await this.loadContextOnce(ctx);
    const tools = this.env.tools.select({ vision: ctx.model.vision, hasSkills: this.skills.length > 0, enabled: (name) => ctx.toolEnabled(name) });
    const instructions = ctx.systemPrompt();
    const shells = this.env.shells.available().map((s) => s.id);
    // The instructions name the shell commands run in and the enabled features, so a settings change (a switch to
    // PowerShell, web access turned on) must rebuild the prompt. The date is left out of the key: the prompt stays
    // byte-identical for the rest of a session that runs past midnight, so the server can keep reusing its cache.
    const key = JSON.stringify([ctx.model.id, tools.map((t) => t.name), shells, instructions.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')]);
    if (this.frozen?.key === key) return this.frozen;
    const defs = this.env.tools.definitions(tools, { shells });
    const parts = [instructions, ...this.contextSections];
    const skills = describeSkills(this.skills);
    if (skills) parts.push(skills);
    this.frozen = { key, system: parts.join('\n\n'), tools, defs };
    return this.frozen;
  }

  /**
   * Loads the model and has the server read the instructions and tool definitions before the user sends anything, so
   * the first reply waits for neither (on CPU, about a minute each). The request matches the real ones up to the end
   * of the system message and sends the same num_ctx and think values, so Ollama keeps the model loaded and reuses
   * the cached prefix. `skip` sees a key for the prompt and model settings and returns true to skip the request
   * (for example when that exact prompt was warmed already). Returns whether a request was sent.
   */
  async warmUp(ctx: RunContext, opts: { skip?: (key: string) => boolean; signal?: AbortSignal } = {}): Promise<boolean> {
    if (this.busy) return false;
    const { system, defs } = await this.prompt(ctx);
    const think = ctx.model.thinking;
    const padded = resumesFromCheckpoints(ctx.model.id);
    // Per session: a new session's first message diverges from the previous conversation where its own does, so the
    // server needs a fresh checkpoint there (see warmUpMessage).
    const key = createHash('sha256')
      .update(JSON.stringify([this.id, ctx.model.id, ctx.model.contextSize, think ?? null, system, defs]))
      .digest('hex');
    if (opts.skip?.(key)) return false;
    const started = Date.now();
    await this.env.client.chat(
      {
        model: ctx.model.id,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: warmUpMessage(padded) },
        ],
        tools: defs,
        ...(think !== undefined ? { think } : {}),
        numCtx: ctx.model.contextSize,
        maxTokens: 1,
      },
      // A failed warm-up costs nothing but a slower first reply, so it is not worth retrying.
      { maxRetries: 0 },
      opts.signal,
    );
    log.info(`${ctx.model.id}: warmed up in ${((Date.now() - started) / 1000).toFixed(1)}s (model loaded, instructions and tools cached).`);
    return true;
  }

  private async maybeCompact(ctx: RunContext, signal: AbortSignal, force = false): Promise<void> {
    const { system, defs } = await this.prompt(ctx);
    // The budget is what the conversation may use: the context minus room for the answer, instructions and tools.
    const correction = this.correctionFor(ctx.model.id);
    const estimate = (msgs: WireMessage[]) => this.estimate(ctx.model.id, msgs);
    const budget = Math.max(1, ctx.model.contextSize - outputReserve(ctx.model.contextSize) - this.estimate(ctx.model.id, [{ role: 'system', content: system }], defs));
    if (!force && estimate(this.wire) < budget * COMPACT_AT) return;
    const summarize = async (transcript: string, previous: string | undefined): Promise<string> => {
      const content = previous ? `Previous summary:\n${previous}\n\nNext part of the transcript:\n${transcript}` : transcript;
      const turn = await this.env.client.chat(
        {
          model: ctx.model.id,
          messages: [
            { role: 'system', content: COMPACTION_PROMPT },
            { role: 'user', content },
          ],
          ...(ctx.model.thinking !== undefined ? { think: ctx.model.thinking } : {}),
          numCtx: ctx.model.contextSize,
          maxTokens: outputReserve(ctx.model.contextSize),
        },
        {},
        signal,
      );
      const text = stripThinkTags(turn.content).trim();
      if (!text) throw new Error('the model returned an empty summary');
      return text;
    };
    const notice: Extract<TranscriptItem, { kind: 'notice' }> = { id: randomUUID(), kind: 'notice', ts: Date.now(), text: 'Compacting the conversation to fit the context window…' };
    this.transcript.push(notice);
    this.events.changed();
    const startLength = this.wire.length;
    let result;
    try {
      result = await compact(
        this.wire,
        { estimate, summarize },
        {
          budget,
          threshold: 0,
          target: force ? 0.3 : 0.5,
          keepRecent: 6,
          maxChunkChars: Math.max(4000, Math.floor((budget * CHARS_PER_TOKEN * 0.5) / correction)),
          force,
          // Shortened tool results leave room below the automatic threshold, so the next turn does not compact again.
          fitTarget: COMPACT_AT - 0.1,
          isCancel: (e) => signal.aborted || isAbortError(e),
        },
      );
    } catch (e) {
      notice.text = signal.aborted ? 'Compaction canceled.' : `Compaction failed: ${(e as Error).message}. The conversation was left unchanged.`;
      if (!signal.aborted) log.warn(`Compaction failed: ${describeError(e)}`);
      this.events.changed();
      return;
    }
    if (signal.aborted) {
      notice.text = 'Compaction canceled.';
      this.events.changed();
      return;
    }
    if (result.stage === 'none' && !result.shortenedResults) {
      notice.text = result.summaryError
        ? `Compaction failed: ${result.summaryError}. The conversation was left unchanged.`
        : 'Compaction found nothing to shrink.';
      this.events.changed();
      return;
    }
    const appended = this.wire.slice(startLength);
    if (result.stage === 'summarized') {
      this.announcedMode = undefined;
      const headLength = result.wire.length - (startLength - result.summarizedMessages);
      for (const [id, start] of [...this.turnStarts]) {
        if (start.wire < result.summarizedMessages) this.turnStarts.delete(id);
        else this.turnStarts.set(id, { ...start, wire: start.wire - result.summarizedMessages + headLength });
      }
    }
    this.wire.splice(0, this.wire.length, ...result.wire, ...appended);
    const shortened = result.shortenedResults
      ? ` ${result.shortenedResults === 1 ? 'One recent tool result was' : `${result.shortenedResults} recent tool results were`} also shortened to fit; the model was told it can run the tool again on a smaller part.`
      : '';
    if (result.summaryError) log.warn(`Compaction: summarizing failed (${result.summaryError}); shortened ${result.shortenedResults} tool result(s) instead.`);
    notice.text = result.summaryError
      ? result.shortenedResults
        ? `Summarizing the conversation failed (${result.summaryError}), so ${result.shortenedResults === 1 ? 'a recent tool result was' : `${result.shortenedResults} recent tool results were`} shortened instead to fit the context window (about ${result.before} → ${result.after} tokens); the model was told it can run the tool again on a smaller part.`
        : `Summarizing the conversation failed (${result.summaryError}), so only old tool output was shortened to fit the context window (about ${result.before} → ${result.after} tokens).`
      : result.stage === 'summarized'
        ? `Compacted the conversation: summarized ${result.summarizedMessages} earlier messages (about ${result.before} → ${result.after} tokens). They stay visible here, but the model now sees a summary.${shortened}`
        : result.stage === 'elided'
          ? `Shortened old tool output to save context (about ${result.before} → ${result.after} tokens).${shortened}`
          : `Shortened ${result.shortenedResults === 1 ? 'a recent tool result' : `${result.shortenedResults} recent tool results`} to fit the context window (about ${result.before} → ${result.after} tokens); the model was told it can run the tool again on a smaller part.`;
    this.events.changed();
  }


  private async run(ctx: RunContext): Promise<void> {
    this.controller ??= new AbortController();
    const signal = this.controller.signal;
    this.events.changed();
    this.runStats = { turns: 0, modelMs: 0, toolMs: 0, waitMs: 0 };
    const runStarted = Date.now();
    // The agent is working on the list again; it only counts as stale if this run also leaves it unfinished.
    this.todosStale = false;
    let askedAgain = false;
    this.running = true;
    // A review at the end covers the whole run, also what the agent changed before a steering message started a new
    // request (and a new checkpoint): reverting a file then gives back its state from before the run.
    const reviewFrom = this.reviewStart ?? this.runCheckpoint;
    try {
      for (let iteration = 0; ; iteration++) {
        if (signal.aborted) break;
        // Messages the user sent while the agent worked go in before the next model request: they are new
        // instructions, so the step count starts again.
        if (this.queued.length) {
          this.deliverQueued(ctx);
          iteration = 0;
          askedAgain = false;
        }
        if (iteration >= ctx.maxIterations) {
          this.pushError(`Paused after ${ctx.maxIterations} steps so you can check on it. Continue lets the agent carry on, or send new instructions.`, 'continue');
          break;
        }
        const turn = await this.modelTurn(ctx, signal);
        // An empty reply is usually the model running out of room when the context is nearly full, and sometimes a
        // fluke. Ask once more, after compacting if the context was crowded, instead of leaving the user to resend.
        if (turn?.empty && !signal.aborted) {
          // A message the user queued meanwhile is a better next try than giving up.
          if (askedAgain && !this.queued.length) {
            this.pushWarning(
              'The model returned an empty reply again. Try rephrasing the request, start a new session, or raise the context size by clicking the context meter.',
            );
            break;
          }
          askedAgain = true;
          log.warn(`${ctx.model.id}: empty reply${turn.empty.crowded ? ' with the context nearly full' : ''}; asking again.`);
          this.pushNotice(
            turn.empty.crowded
              ? 'The model returned an empty reply with the context nearly full. Compacting the conversation, then asking again.'
              : 'The model returned an empty reply. Asking it again.',
          );
          if (turn.empty.crowded) await this.maybeCompact(ctx, signal, true);
          continue;
        }
        // Only two empty replies in a row end the run; one much later gets its own retry.
        askedAgain = false;
        // A failed request ends the run; what the user queued goes back to them (below) rather than into a retry loop.
        if (!turn) break;
        // The agent finished: a queued message is what to do next.
        if (!turn.calls.length) {
          if (this.queued.length) continue;
          break;
        }
        const proceed = await this.executeCalls(turn.calls, ctx, signal);
        // The user denied an action without saying why ("wait for instructions"): a queued message is those instructions.
        if (!proceed && !this.queued.length) break;
      }
    } finally {
      // Read before the run counts as finished (a few file reads, and only for files reverted in an earlier review), so
      // building the review below needs no file access on the extension host.
      const writtenBack = ctx.mode() === 'review' ? await this.writtenBackAfterRevert(reviewFrom).catch(() => new Set<string>()) : undefined;
      this.running = false;
      for (const resolve of this.approvals.values()) resolve({ decision: 'deny' });
      for (const resolve of this.questions.values()) resolve(undefined);
      this.controller = undefined;
      // Stopped or failed before the queued messages could go in: give them back instead of losing them.
      const unsent = this.queued.splice(0).map((q) => q.text);
      if (unsent.length) {
        this.pushNotice(`The run ended before your queued message${unsent.length === 1 ? ' was' : 's were'} delivered, so ${unsent.length === 1 ? 'it is' : 'they are'} back in the message box.`);
        this.events.unsent?.(unsent.join('\n\n'));
      }
      const st = this.runStats;
      if (st.turns) {
        log.info(
          `Run finished in ${formatDuration(Date.now() - runStarted)}: ${st.turns} model turn(s) ${formatDuration(st.modelMs)}, ` +
            `tools ${formatDuration(st.toolMs)}, waiting for approval ${formatDuration(st.waitMs)}.`,
        );
      }
      this.pushSummary();
      if (this.todos.some((t) => t.status !== 'completed')) this.todosStale = true;
      if (writtenBack) this.pushReview(reviewFrom, writtenBack);
      this.events.changed();
    }
  }

  /** Adds the facts of the request so far (files, commands, warnings) after the agent's own report. A request that was
   * continued keeps one summary: the newest replaces the earlier one. */
  private pushSummary(): void {
    const cpId = this.runCheckpoint;
    if (!cpId) return;
    const request = this.transcript.slice(this.requestStart);
    const cards = request.filter((t): t is ToolItem => t.kind === 'tool');
    const files = this.env.checkpoints.agentChangesSince(cpId).flatMap((c) => {
      const exists = existsSync(c.absolute);
      // No backup means the file did not exist before; created and then deleted again is no change.
      if (c.action === 'delete' && !exists) return [];
      const action = c.action === 'delete' ? ('added' as const) : exists ? ('modified' as const) : ('deleted' as const);
      return [{ absolute: c.absolute, display: this.env.paths.classify(c.absolute).display, action }];
    });
    const summary = buildRunSummary(cards, files);
    for (const old of request.filter((t) => t.kind === 'summary')) this.removeItem(old);
    if (summary) this.transcript.push({ id: randomUUID(), kind: 'summary', ts: Date.now(), ...summary });
  }

  /** Adds the end-of-run review. `writtenBack` (see writtenBackAfterRevert) lists the files reverted in an earlier review
   * whose content the agent wrote back since. */
  private pushReview(from: string | undefined, writtenBack: ReadonlySet<string>): void {
    const cpId = from ?? this.runCheckpoint;
    if (!cpId) return;
    // A file reviewed once under this checkpoint is offered again only when the agent wrote it after that review (a
    // Continue, a steering message): the user has not seen that edit. A reverted file is also offered again when the
    // agent wrote the reverted content back. Reviews saved before 0.7.1 did not record what was written, so their files
    // count as reviewed.
    const checkpoints = this.env.checkpoints;
    const seen = (absolute: string) =>
      this.transcript.some(
        (t) =>
          t.kind === 'review' &&
          t.checkpoint === cpId &&
          t.files.some(
            (f) =>
              f.absolute === absolute &&
              (!t.hashed || (f.written === checkpoints.lastWritten(absolute) && !(f.decision === 'reverted' && writtenBack.has(`${absolute}\0${f.written}`)))),
          ),
      );
    const changes = checkpoints.agentChangesSince(cpId).filter((c) => c.action !== 'skip' && !seen(c.absolute));
    if (!changes.length) return;
    const diffs = this.lastDiffs();
    const files: ReviewFile[] = changes.map((c) => {
      const resolved = this.env.paths.classify(c.absolute);
      const diffId = diffs.get(c.absolute);
      const hash = checkpoints.lastWritten(c.absolute);
      return {
        absolute: c.absolute,
        display: resolved.display,
        action: c.action === 'delete' ? 'added' : 'modified',
        ...(diffId ? { diffId } : {}),
        ...(hash !== undefined ? { written: hash } : {}),
      };
    });
    this.transcript.push({ id: randomUUID(), kind: 'review', ts: Date.now(), checkpoint: cpId, files, status: 'open', hashed: true });
  }

  /** For files reverted in earlier reviews under `cpId`: which ones the disk now holds the agent's content for again. Read
   * asynchronously before the run ends, so pushReview itself stays synchronous. */
  private async writtenBackAfterRevert(cpId: string | undefined): Promise<Set<string>> {
    const back = new Set<string>();
    if (!cpId) return back;
    for (const t of this.transcript) {
      if (t.kind !== 'review' || t.checkpoint !== cpId || !t.hashed) continue;
      for (const f of t.files) {
        const key = `${f.absolute}\0${f.written}`;
        if (f.decision !== 'reverted' || f.written === undefined || back.has(key)) continue;
        if ((await contentHash(f.absolute)) === f.written) back.add(key);
      }
    }
    return back;
  }

  /** Per file (by real path): the diff card of the agent's last finished edit of it. */
  private lastDiffs(): Map<string, string> {
    const ids = new Map<string, string>();
    for (const t of this.transcript) {
      if (t.kind !== 'tool' || !t.diffId || t.status !== 'done') continue;
      const diff = this.env.diffs.get(t.diffId);
      if (diff) ids.set(realPath(diff.absolute), t.diffId);
    }
    return ids;
  }

  /** `empty` is set when the model sent neither text nor tool calls; `crowded` when the context was nearly full then. */
  private async modelTurn(ctx: RunContext, signal: AbortSignal): Promise<{ calls: PendingCall[]; empty?: { crowded: boolean } } | undefined> {
    await this.maybeCompact(ctx, signal);
    if (signal.aborted) return undefined;
    const { system, defs } = await this.prompt(ctx);
    // Open WebUI 0.12 fails with HTTP 400 "'NoneType' object is not iterable" on an assistant message with neither
    // content nor tool calls. Earlier versions could save one, so skip them here to repair old sessions too.
    const messages: WireMessage[] = [{ role: 'system', content: system }, ...this.wire.filter((m) => !isEmptyAssistant(m))];
    const raw = tokensFor(measurePrompt(messages, defs));
    const estimate = Math.ceil(raw * this.correctionFor(ctx.model.id));
    const verdict = preflight(estimate, ctx.model.contextSize, outputReserve(ctx.model.contextSize));
    this.usage = { promptTokens: estimate, contextSize: ctx.model.contextSize, contextSource: ctx.model.contextSource, estimated: true };
    if (verdict.kind === 'over') {
      this.pushError(
        `The next request (about ${estimate} tokens including the agent's instructions and tool definitions) does not fit in ${ctx.model.name}'s context window ` +
          `(${ctx.model.contextSize} tokens, sent to Ollama as num_ctx). Raise the context size with the button below if the server has the memory for it, or start a new session.`,
        'setContextSize',
      );
      return undefined;
    }
    if (verdict.kind === 'near') {
      ctx.warnOnce(`near:${this.id}`, `The conversation is using about ${Math.round(verdict.fraction * 100)}% of the usable context window. Consider starting a new session soon.`);
    }

    // promptTokens shows what the model reads before it can answer: on a CPU that wait, not the answer, takes longest.
    const item: AssistantItem = { id: randomUUID(), kind: 'assistant', text: '', reasoning: '', ts: Date.now(), streaming: true, promptTokens: estimate };
    this.transcript.push(item);
    this.events.changed();

    let turn: AssistantTurn;
    const started = Date.now();
    let firstAt: number | undefined;
    let lastToolUpdate = 0;
    try {
      turn = await this.env.client.chat(
        {
          model: ctx.model.id,
          messages,
          tools: defs,
          ...(ctx.model.thinking !== undefined ? { think: ctx.model.thinking } : {}),
          // Always sent, and always the same value, so Ollama never silently uses a smaller default or reloads the model.
          numCtx: ctx.model.contextSize,
          // The preflight check keeps this much room free, so a model that loops cannot overflow the context or run forever.
          maxTokens: outputReserve(ctx.model.contextSize),
        },
        {
          onDelta: (d) => {
            item.interrupted = undefined;
            if (d.kind === 'reasoning') {
              item.reasoning += d.text;
              this.events.delta(item.id, d);
              return;
            }
            if (!d.text) return;
            item.text += d.text;
            this.events.delta(item.id, d);
          },
          onRetry: (info) => {
            firstAt = undefined;
            delete item.firstAt;
            delete item.toolName;
            delete item.toolChars;
            this.onRetry(item, info);
          },
          onToolProgress: ({ name, chars }) => {
            item.toolName = name;
            item.toolChars = chars;
            // Tool calls stream no text to the view, so refresh it now and then to show how far the call has got.
            if (Date.now() - lastToolUpdate >= 1000) {
              lastToolUpdate = Date.now();
              this.events.changed();
            }
          },
          onFirstEvent: () => {
            firstAt = Date.now();
            // The view switches from "waiting for the model" to its live progress.
            item.firstAt = firstAt;
            this.events.changed();
          },
        },
        signal,
      );
    } catch (e) {
      this.runStats.turns++;
      this.runStats.modelMs += Date.now() - started;
      item.streaming = false;
      item.endedAt = Date.now();
      if (isAbortError(e) || signal.aborted) {
        item.stopped = true;
        if (item.text.trim()) this.wire.push({ role: 'assistant', content: stripThinkTags(item.text) });
        return undefined;
      }
      if (e instanceof HttpError && e.toolsUnsupported) {
        this.removeItem(item);
        this.pushError(
          `${ctx.model.name} does not support tool calling through Open WebUI, so it cannot run the agent. Pick a model with tool support; docs/SETUP.md lists some that work well.`,
        );
        return undefined;
      }
      if (!item.text && !item.reasoning) this.removeItem(item);
      else item.interrupted = 'The response was interrupted.';
      log.error(`Request to ${ctx.model.id} failed: ${describeError(e)}`);
      this.pushError(describe(e), actionFor(e));
      return undefined;
    }

    item.streaming = false;
    item.interrupted = undefined;
    item.reasoning = turn.reasoning;
    let content = stripThinkTags(turn.content);
    item.text = turn.content;
    const calls: PendingCall[] = turn.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
    // A thinking model can spend its whole output limit reasoning and stop before answering. That reasoning is not an
    // answer: it stays in the reasoning panel, off the wire, and the user is told what to change (below).
    const thoughtUntilLimit = !calls.length && !content.trim() && !!turn.reasoning.trim() && turn.finishReason === 'length';
    // Some models (qwen3.5 through Ollama) occasionally put the whole final answer in the reasoning channel.
    // Show it as the answer rather than an empty reply the user never sees.
    if (!calls.length && !content.trim() && turn.reasoning.trim() && !thoughtUntilLimit) {
      content = turn.reasoning.trim();
      item.text = content;
      item.reasoning = '';
    }
    if (calls.length) {
      this.wire.push({
        role: 'assistant',
        content: content || null,
        tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: wireArguments(c.arguments) } })),
      });
    } else if (content.trim()) {
      this.wire.push({ role: 'assistant', content });
    }
    // Nothing at all: the run asks again (see run()). Nothing goes on the wire, so the retry sends the same request.
    const empty = !calls.length && !content.trim() && !thoughtUntilLimit;
    item.text = item.text.trim() ? item.text : '';
    if (!item.text && !item.reasoning) this.removeItem(item);
    const ended = Date.now();
    item.endedAt = ended;
    if (turn.usage?.completionTokens) item.outputTokens = turn.usage.completionTokens;
    this.runStats.turns++;
    this.runStats.modelMs += ended - started;
    log.info(
      `${ctx.model.id}: ${formatDuration(ended - started)}${firstAt !== undefined ? ` (first response after ${formatDuration(firstAt - started)}${generationRate(turn.usage, ended - firstAt)})` : ''}, ` +
        `${turn.usage ? `${turn.usage.promptTokens} prompt + ${turn.usage.completionTokens} output tokens` : `~${estimate} prompt tokens (estimated)`}, ${calls.length} tool call(s), finish ${turn.finishReason ?? 'unknown'}.`,
    );
    this.recordUsage(ctx, raw, estimate, turn.usage);
    if (thoughtUntilLimit) {
      this.pushWarning(
        `The model used its whole output limit (${outputReserve(ctx.model.contextSize)} tokens) thinking and stopped before answering. ` +
          'Turn off Thinking for this model, or raise its context size by clicking the context meter (the output limit grows with it), then ask again.',
      );
    } else if (!calls.length && turn.finishReason === 'length') {
      this.pushWarning('The model stopped because it reached its output limit. Ask it to continue, or raise the limit in Open WebUI.');
    }
    this.events.changed();
    return { calls, ...(empty ? { empty: { crowded: verdict.kind === 'near' } } : {}) };
  }

  private async executeCalls(calls: PendingCall[], ctx: RunContext, signal: AbortSignal): Promise<boolean> {
    // Tools keep their own output within the budget; this catches the rest, with room for their status lines and notes.
    const limit = ctx.toolSettings.maxOutputChars + 1000;
    const images: ImageAttachment[] = [];
    // Every call gets exactly one result, in order, on the wire as soon as it is known, so a failure later in the
    // batch can never leave an assistant tool call without its answer.
    const record = (call: PendingCall, result: ToolResult) => {
      this.wire.push({ role: 'tool', tool_call_id: call.id, content: truncateMiddle(result.content, limit).text });
      if (result.images) images.push(...result.images);
    };
    let proceed = true;
    for (const call of calls) {
      if (signal.aborted || !proceed) {
        record(call, { content: signal.aborted ? 'Canceled by the user.' : 'Not run because the user denied the previous action.', isError: true });
        continue;
      }
      const { result, stop } = await this.executeOne(call, ctx, signal);
      record(call, result);
      if (stop) proceed = false;
    }
    // Tool messages carry text only, so images from view_image follow as a user message.
    const imageParts: ContentPart[] = images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } }));
    if (imageParts.length) {
      this.wire.push({ role: 'user', content: [{ type: 'text', text: `Images requested with view_image: ${images.map((i) => i.path).join(', ')}` }, ...imageParts] });
    }
    this.events.changed();
    return proceed && !signal.aborted;
  }

  private async executeOne(call: PendingCall, ctx: RunContext, signal: AbortSignal): Promise<{ result: ToolResult; stop?: boolean }> {
    const tool = this.env.tools.get(call.name);
    const card: ToolItem = { id: randomUUID(), kind: 'tool', ts: Date.now(), tool: call.name, title: call.name, status: 'pending' };
    this.transcript.push(card);
    const finish = (status: ToolItem['status'], result: ToolResult, extra: { stop?: boolean } = {}) => {
      card.status = status;
      if (card.durationMs !== undefined) this.runStats.toolMs += card.durationMs;
      if (card.waitedMs !== undefined) this.runStats.waitMs += card.waitedMs;
      if (card.durationMs !== undefined || card.waitedMs !== undefined) {
        const parts: string[] = [status];
        if (card.durationMs !== undefined) parts.push(`ran ${formatDuration(card.durationMs)}`);
        if (card.waitedMs !== undefined) parts.push(`waited ${formatDuration(card.waitedMs)} for approval`);
        if (typeof card.exitCode === 'number') parts.push(`exit ${card.exitCode}`);
        // The tool name and timings only: arguments can hold file contents or secrets.
        log.info(`Tool ${call.name}: ${parts.join(', ')}.`);
      }
      if (status === 'error' && !card.output) card.output = result.content.slice(0, 4000);
      // Only the first line: later lines of an error can quote file contents or command output.
      if (status === 'error') log.warn(`Tool ${call.name} failed: ${result.content.split('\n', 1)[0]!.slice(0, 200)}`);
      this.events.changed();
      return { result, ...extra };
    };
    try {
      return await this.runTool(call, tool, card, finish, ctx, signal);
    } catch (e) {
      // Anything outside the tool's own try blocks (saving an allowlist entry, applying the user's edit) still ends
      // the card and produces a result instead of escaping and leaving the call unanswered.
      if (signal.aborted) return finish('cancelled', { content: 'Canceled by the user.', isError: true });
      return finish('error', { content: `${call.name} failed: ${(e as Error).message}`, isError: true });
    }
  }

  private async runTool(
    call: PendingCall,
    tool: Tool | undefined,
    card: ToolItem,
    finish: (status: ToolItem['status'], result: ToolResult, extra?: { stop?: boolean }) => { result: ToolResult; stop?: boolean },
    ctx: RunContext,
    signal: AbortSignal,
  ): Promise<{ result: ToolResult; stop?: boolean }> {
    if (tool && !ctx.toolEnabled(tool.name)) {
      return finish('error', { content: `${tool.name} is turned off in the OWUI Agent settings.`, isError: true });
    }
    const offered = this.frozen?.tools ?? [];
    if (!tool || !offered.includes(tool)) {
      const names = offered.map((t) => t.name).join(', ');
      return finish('error', { content: `Unknown tool "${call.name}". Available tools: ${names}.`, isError: true });
    }
    const parsed = parseArguments(call.arguments);
    if (parsed.error || !parsed.value) {
      // The call stays in the conversation with empty arguments (see wireArguments), so quote what was sent.
      const sent = call.arguments.length > 300 ? `${call.arguments.slice(0, 300)}…` : call.arguments;
      return finish('error', { content: `${parsed.error ?? 'Invalid arguments.'} The call was recorded with empty arguments; you sent: ${sent}`, isError: true });
    }
    const args = coerceArgs(tool.parameters, parsed.value);
    const errors = validateArgs(tool.parameters, args);
    card.title = safeTitle(tool, args);
    if (!allowedInMode(tool, ctx.mode())) {
      return finish('error', {
        content: `${tool.name} is not available in plan mode, which is read-only. Finish investigating, then reply with your plan; the user switches mode to implement it.`,
        isError: true,
      });
    }
    if (errors.length) return finish('error', { content: `Invalid arguments for ${tool.name}: ${errors.join('; ')}.`, isError: true });

    const key = `${tool.name}:${JSON.stringify(args)}`;
    this.repeatCount = key === this.lastCallKey ? this.repeatCount + 1 : 1;
    this.lastCallKey = key;
    if (this.repeatCount >= REPEAT_LIMIT && tool.category !== 'interactive') {
      return finish('error', {
        content: `You have called ${tool.name} with identical arguments ${this.repeatCount} times in a row. It will not run again; change your approach or explain what is blocking you.`,
        isError: true,
      });
    }

    const toolCtx = this.toolContext(card, ctx, signal);
    let prepared;
    try {
      prepared = await tool.prepare(args, toolCtx);
    } catch (e) {
      return finish('error', { content: `${tool.name} failed: ${(e as Error).message}`, isError: true });
    }
    if (!isPrepared(prepared)) return finish(prepared.isError ? 'error' : 'done', prepared);
    Object.assign(card, prepared.card ?? {});
    if (prepared.preview) {
      this.env.diffs.put({ id: card.id, ...prepared.preview });
      card.diffId = card.id;
    }
    const decision = decide({ mode: ctx.mode(), access: prepared.access, allowlist: ctx.allowlist(), autoApproveSearches: ctx.autoApproveSearches() });
    if (decision.kind === 'ask') {
      card.status = 'awaiting-approval';
      card.approval = decision.request;
      this.events.changed();
      const askedAt = Date.now();
      const answer = await waitFor<ApprovalDecision>(signal, { decision: 'deny' }, (resolve) => this.approvals.set(card.id, resolve));
      card.waitedMs = Date.now() - askedAt;
      this.approvals.delete(card.id);
      card.approval = undefined;
      if (signal.aborted) return finish('cancelled', { content: 'Canceled by the user.', isError: true });
      if (answer.decision === 'deny') {
        const feedback = answer.feedback?.trim();
        return finish(
          'denied',
          { content: feedback ? `The user denied this action and said: ${feedback}` : 'The user denied this action. Wait for further instructions.', isError: true },
          { stop: !feedback },
        );
      }
      if (answer.decision === 'allowAlways' && decision.request.allowAlways) await ctx.addAllowlistEntry(decision.request.allowAlways);
      if (answer.edited !== undefined && prepared.applyEdit && answer.edited !== decision.request.editable?.value) {
        const editError = prepared.applyEdit(answer.edited);
        if (editError) return finish('error', { content: `The user's edit was rejected: ${editError}`, isError: true });
      }
    }
    card.status = 'running';
    this.events.changed();
    const runStarted = Date.now();
    try {
      const result = await prepared.execute();
      card.durationMs = Date.now() - runStarted;
      if (signal.aborted) return finish('cancelled', { ...result, isError: true });
      return finish(result.isError ? 'error' : 'done', result);
    } catch (e) {
      card.durationMs = Date.now() - runStarted;
      if (signal.aborted) return finish('cancelled', { content: 'Canceled by the user.', isError: true });
      return finish('error', { content: `${tool.name} failed: ${(e as Error).message}`, isError: true });
    }
  }

  private toolContext(card: ToolItem, ctx: RunContext, signal: AbortSignal): ToolContext {
    return {
      signal,
      callId: card.id.slice(0, 8),
      paths: this.env.paths,
      shells: this.env.shells,
      processes: this.env.processes,
      scratchpad: this.env.scratchpad,
      ripgrep: this.env.ripgrep,
      settings: ctx.toolSettings,
      modelVision: ctx.model.vision,
      update: (patch) => {
        Object.assign(card, patch);
        this.events.toolUpdate(card.id, patch);
      },
      ask: (questions) => this.ask(questions, signal),
      beforeWrite: (absolute) => this.env.checkpoints.recordBeforeWrite(absolute),
      afterWrite: (absolute) => this.env.checkpoints.recordAfterWrite(absolute),
      hasUnsavedChanges: (absolute) => ctx.hasUnsavedChanges?.(absolute) ?? false,
      skills: this.skills,
      workspaceDirCreated: (dir) => ctx.onWorkspaceDirCreated(dir),
      browser: this.env.browser,
      browserOrigins: this.browserOrigins,
      approvedReads: this.approvedReads,
      web: this.env.web,
      setTodos: (todos) => {
        this.todos = todos;
        this.todosStale = false;
        this.events.changed();
      },
      todos: () => this.todos,
    };
  }

  private async ask(questions: AskUserQuestion[], signal: AbortSignal): Promise<string[][]> {
    const item: QuestionItem = { id: randomUUID(), kind: 'question', ts: Date.now(), questions, status: 'open' };
    this.transcript.push(item);
    this.events.changed();
    const answers = await waitFor<string[][] | undefined>(signal, undefined, (resolve) => this.questions.set(item.id, resolve));
    this.questions.delete(item.id);
    if (!answers) {
      item.status = 'cancelled';
      this.events.changed();
      throw new Error('The user did not answer.');
    }
    item.answers = answers;
    item.status = 'answered';
    this.events.changed();
    return answers;
  }

  private correctionFor(modelId: string): number {
    return this.corrections.get(modelId) ?? 1;
  }

  private estimate(modelId: string, messages: WireMessage[], defs?: ToolDefinition[]): number {
    return Math.ceil(tokensFor(measurePrompt(messages, defs)) * this.correctionFor(modelId));
  }

  private recordUsage(ctx: RunContext, raw: number, estimate: number, usage: Usage | null): void {
    this.events.usage(ctx.model, usage);
    if (!usage) {
      ctx.warnOnce(`usage:${ctx.model.id}`, USAGE_HELP);
      return;
    }
    this.usage = { promptTokens: usage.promptTokens + usage.completionTokens, contextSize: ctx.model.contextSize, contextSource: ctx.model.contextSource, estimated: false };
    const verdict = checkTruncation(estimate, usage.promptTokens, ctx.model.contextSize);
    if (verdict.kind === 'suspect') {
      this.pushWarning(
        `The server probably truncated the prompt: ${verdict.reason}. The model may not have seen the start of the conversation or its instructions. ` +
          'If this model runs on Ollama, raise its context length in Open WebUI (Admin Panel → Settings → Models → Advanced Params → Context Length).',
      );
      return;
    }
    if (raw >= MIN_SAMPLE_TOKENS) this.corrections.set(ctx.model.id, Math.min(MAX_CORRECTION, Math.max(MIN_CORRECTION, usage.promptTokens / raw)));
  }

  private onRetry(item: AssistantItem, info: RetryInfo): void {
    log.warn(`Retrying request (${info.attempt}/${info.maxRetries}) in ${Math.round(info.delayMs / 1000)}s: ${info.reason}`);
    if (info.discardedPartial) {
      item.text = '';
      item.reasoning = '';
    }
    item.interrupted = `Retrying (${info.attempt}/${info.maxRetries}) in ${Math.round(info.delayMs / 1000)}s: ${info.reason}`;
    this.events.changed();
  }

  private removeItem(item: TranscriptItem): void {
    const i = this.transcript.indexOf(item);
    if (i !== -1) this.transcript.splice(i, 1);
  }

  private pushNotice(text: string): void {
    this.transcript.push({ id: randomUUID(), kind: 'notice', text, ts: Date.now() });
  }

  private pushWarning(text: string): void {
    this.transcript.push({ id: randomUUID(), kind: 'warning', text, ts: Date.now() });
  }

  private pushError(text: string, action?: 'setApiKey' | 'openSettings' | 'retry' | 'continue' | 'setContextSize'): void {
    const err: TranscriptItem = { id: randomUUID(), kind: 'error', text, ts: Date.now() };
    if (action) err.action = action;
    this.transcript.push(err);
  }
}

/** Arguments as they go back to the server in the conversation: always a JSON object. A model that sends broken JSON
 * gets an error result for that call, but the broken text itself is not replayed: servers that parse the history
 * (Ollama turns arguments into an object) may refuse every later request in the session. */
export function wireArguments(raw: string): string {
  const parsed = parseArguments(raw);
  if (!parsed.value) return '{}';
  try {
    JSON.parse(raw);
    return raw;
  } catch {
    // Repaired by parseArguments (a code fence around the JSON, or nothing at all): send the repaired form.
    return JSON.stringify(parsed.value);
  }
}

function isEmptyAssistant(m: WireMessage): boolean {
  if (m.role !== 'assistant' || m.tool_calls?.length) return false;
  return typeof m.content === 'string' ? !m.content.trim() : !m.content?.length;
}

function waitFor<T>(signal: AbortSignal, onAbort: T, register: (resolve: (value: T) => void) => void): Promise<T> {
  if (signal.aborted) return Promise.resolve(onAbort);
  return new Promise<T>((resolve) => {
    const abort = () => resolve(onAbort);
    signal.addEventListener('abort', abort, { once: true });
    register((value) => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    });
  });
}

/** A user message's content cut back to what it was before another was added to it (see pushUser). */
function cutContent(content: WireMessage['content'], at: number): WireMessage['content'] {
  return Array.isArray(content) ? content.slice(0, at) : (content ?? '').slice(0, at);
}

function rewoundNote(text: string): string {
  return `[The user rewound the workspace files to the state before the message "${truncateLabel(text)}". Changes made after that point are gone; re-read files before relying on them.]`;
}

function truncateLabel(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 60 ? `${one.slice(0, 57)}…` : one;
}

function safeTitle(tool: Tool, args: Record<string, unknown>): string {
  try {
    return tool.title(args);
  } catch {
    return tool.name;
  }
}

function describe(e: unknown): string {
  if (e instanceof HttpError && e.isAuth) {
    return `Open WebUI rejected the request (${e.message}). Check the API key, that API keys are enabled for your account, and that the instance's API key endpoint restrictions allow /api/models and /api/chat/completions.`;
  }
  return e instanceof Error ? e.message : String(e);
}

function actionFor(e: unknown): 'setApiKey' | 'openSettings' | 'retry' {
  if (e instanceof MissingApiKeyError || (e instanceof HttpError && e.isAuth)) return 'setApiKey';
  return 'retry';
}

/** ", 7.1 tok/s" for a log line, when the server reported the output tokens. */
function generationRate(usage: Usage | null | undefined, generationMs: number): string {
  if (!usage?.completionTokens || generationMs <= 0) return '';
  return `, ${(usage.completionTokens / (generationMs / 1000)).toFixed(1)} tok/s`;
}

/** Tokens of padding in the warm-up message for models that resume from checkpoints (see warmUpMessage). */
export const WARM_UP_PADDING = 800;

/**
 * Hybrid models (attention plus recurrent layers, such as Qwen 3.5) cannot rewind their state to any position: the
 * server (llama-server in Ollama 0.40) resumes from checkpoints it saves 1024 tokens and 4 tokens before the end of
 * each prompt. The first real message differs from the warm-up right after the instructions, so with a short warm-up
 * message the only usable checkpoint is 1024 tokens back, and the first reply re-reads them (about 3.5 s on an
 * integrated GPU, much longer on a CPU). Padding the warm-up message moves that checkpoint to just before the end of
 * the instructions; measured: the first message re-reads 250 tokens instead of 1049. The padding stays well under
 * 1024 tokens ("ok" is one token in common tokenizers), because a checkpoint past the divergence point is unusable.
 * For other models it costs only the padding, read once in the background.
 */
export function warmUpMessage(padded: boolean): string {
  return padded ? `ok${' ok'.repeat(WARM_UP_PADDING - 1)}` : 'Hi';
}

/** Model families known to use recurrent layers; matched on the model id, so unknown names fall back to no padding. */
export function resumesFromCheckpoints(modelId: string): boolean {
  return /qwen3\.[5-9]|qwen3-next|granite-?4|lfm2|falcon-?h1|nemotron-?h|jamba|mamba/i.test(modelId);
}
