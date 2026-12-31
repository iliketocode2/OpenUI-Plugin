export type SovereigntyLevel = 'local' | 'unverified' | 'none';

export type AgentMode = 'plan' | 'ask' | 'auto' | 'review';

export type RewindScope = 'code' | 'conversation' | 'both';

export interface ModelView {
  id: string;
  name: string;
  local: boolean;
  vision: boolean;
  thinking: boolean;
  contextSize: number;
  contextSource: 'setting' | 'server' | 'default';
  maxContext?: number;
}

export interface UsageView {
  promptTokens: number;
  contextSize: number;
  contextSource: 'setting' | 'server' | 'default';
  estimated: boolean;
}

export type ToolStatus = 'pending' | 'awaiting-approval' | 'running' | 'done' | 'error' | 'denied' | 'cancelled';

export interface ApprovalRequest {
  kind: 'edit' | 'command' | 'read' | 'write' | 'web' | 'browser';
  question: string;
  warnings: string[];
  allowAlways?: string;
  editable?: { label: string; value: string };
}

export interface ApprovalDecision {
  decision: 'allow' | 'allowAlways' | 'deny';
  feedback?: string;
  edited?: string;
}

export interface WebStatusView {
  enabled: boolean;
  engine?: string;
  verification: 'verified' | 'unverified' | 'other-engine' | 'disabled-on-server' | 'unavailable';
  detail?: string;
}

export interface ToolCardUpdate {
  title?: string;
  status?: ToolStatus;
  input?: string;
  output?: string;
  diff?: string;
  image?: string;
  exitCode?: number | null;
  diffId?: string;
  /** How long the tool ran, not counting the wait for approval. */
  durationMs?: number;
  /** How long the tool waited for the user's approval. */
  waitedMs?: number;
}

export interface AskUserQuestion {
  question: string;
  header?: string;
  options?: string[];
  multiSelect?: boolean;
}

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export type TranscriptItem =
  | {
      id: string;
      kind: 'user';
      text: string;
      ts: number;
      checkpoint?: string;
      /** Sent while the agent worked (a steering message): it continues the request before it rather than starting one. */
      steering?: boolean;
    }
  | {
      id: string;
      kind: 'assistant';
      text: string;
      reasoning: string;
      /** When the request was sent. */
      ts: number;
      streaming: boolean;
      /** When the server's first response arrived (reset by a retry). Before it, the model is loading or reading. */
      firstAt?: number;
      /** When the reply ended (finished, stopped or failed). */
      endedAt?: number;
      /** About how many tokens the model reads before answering (the request as estimated before sending). */
      promptTokens?: number;
      /** Output tokens as the server counted them; absent when it reports no usage (the view estimates). */
      outputTokens?: number;
      /** While the model writes tool calls (which stream no text): the newest call's name and its argument
       * characters so far, updated about once a second. */
      toolName?: string;
      toolChars?: number;
      interrupted?: string;
      stopped?: boolean;
    }
  | ({ id: string; kind: 'tool'; ts: number; tool: string; title: string; status: ToolStatus; approval?: ApprovalRequest } & ToolCardUpdate)
  | { id: string; kind: 'question'; ts: number; questions: AskUserQuestion[]; answers?: string[][]; status: 'open' | 'answered' | 'cancelled' }
  | {
      id: string;
      kind: 'review';
      ts: number;
      checkpoint: string;
      files: ReviewFile[];
      status: 'open' | 'done';
      /** Set since 0.7.1: each file's `written` says what the agent had written (absent: no write of it was recorded). */
      hashed?: boolean;
    }
  | ({ id: string; kind: 'summary'; ts: number } & RunSummary)
  | { id: string; kind: 'error'; text: string; ts: number; action?: 'setApiKey' | 'openSettings' | 'retry' | 'continue' | 'setContextSize' }
  | { id: string; kind: 'warning'; text: string; ts: number }
  | { id: string; kind: 'notice'; text: string; ts: number };

/** Facts about a finished run, recorded by the extension; shown to the user, never sent to the model. */
export interface RunSummary {
  files: SummaryFile[];
  commands: SummaryCommand[];
  warnings: string[];
  /** Files changed after the last command that exited with code 0. */
  unverified: boolean;
}

export interface SummaryFile {
  absolute: string;
  display: string;
  action: 'added' | 'modified' | 'deleted';
}

export interface SummaryCommand {
  command: string;
  status: ToolStatus;
  exitCode?: number | null;
  /** Started with start_process: its exit code is not known when the run ends. */
  background: boolean;
}

export interface ReviewFile {
  absolute: string;
  display: string;
  action: 'modified' | 'added';
  decision?: 'kept' | 'reverted';
  diffId?: string;
  /** The hash of what the agent had last written to the file when it was offered for review (null: it deleted the
   * file). A later write by the agent is offered again. */
  written?: string | null;
}

export interface ConnectionView {
  baseUrl: string;
  baseUrlError?: string;
  insecure: boolean;
  hasKey: boolean;
  /** The server refused the stored key (HTTP 401 or 403), so the fix is a new key rather than settings. */
  keyRejected?: boolean;
  status: 'unknown' | 'connecting' | 'ok' | 'error';
  error?: string;
  serverVersion?: string;
}

export interface HistoryEntry {
  id: string;
  title: string;
  updated: number;
  messages: number;
  preview: string;
  match?: string;
}

/** A background warm-up of the selected model (see AgentController.warmUp). */
export interface WarmUpView {
  status: 'warming' | 'failed';
  modelId: string;
  startedAt: number;
  error?: string;
}

export interface QueuedMessage {
  id: string;
  text: string;
}

export interface ViewState {
  sessionId: string;
  connection: ConnectionView;
  models: ModelView[];
  selectedModel?: string;
  busy: boolean;
  mode: AgentMode;
  transcript: TranscriptItem[];
  /** Messages the user sent while the agent works, waiting for its next step. */
  queued?: QueuedMessage[];
  todos: TodoItem[];
  /** The agent finished without completing or updating the list. */
  todosStale?: boolean;
  usage?: UsageView;
  sovereignty: SovereigntyLevel;
  noticeAcknowledged: boolean;
  web: WebStatusView;
  warmUp?: WarmUpView;
  /** The extension's clock when this state was made. Times in the state come from it; the view's own clock can differ
   * (Remote SSH, WSL, Codespaces), so the view measures elapsed time against this one. */
  now?: number;
}

export type ToWebview =
  | { type: 'state'; state: ViewState }
  /** The state without its transcript, the ids of all transcript items in order, and the items that changed since
   * the last state the page received. Items not in `changed` are the page's own copies. */
  | { type: 'statePatch'; state: Omit<ViewState, 'transcript'>; order: string[]; changed: TranscriptItem[] }
  | { type: 'delta'; id: string; kind: 'content' | 'reasoning'; text: string }
  | { type: 'toolUpdate'; id: string; patch: ToolCardUpdate }
  | { type: 'insertText'; text: string }
  | { type: 'history'; entries: HistoryEntry[]; query: string }
  | { type: 'showHistory' }
;

export type FromWebview =
  | { type: 'ready' }
  | { type: 'send'; text: string }
  | { type: 'stop' }
  /** Takes back a queued message; with edit, its text returns to the message box. */
  | { type: 'unqueue'; id: string; edit: boolean }
  | { type: 'selectModel'; id: string }
  | { type: 'setModelLocal'; id: string; local: boolean }
  | { type: 'setModelThinking'; id: string; thinking: boolean }
  | { type: 'setContextSize'; id: string }
  | { type: 'setMode'; mode: AgentMode }
  | { type: 'implementPlan' }
  | { type: 'setBaseUrl' }
  | { type: 'setApiKey' }
  | { type: 'openSettings' }
  | { type: 'refreshModels' }
  | { type: 'acknowledgeNotice' }
  | { type: 'retry' }
  | { type: 'continue' }
  | { type: 'approve'; id: string; decision: ApprovalDecision }
  | { type: 'answer'; id: string; answers: string[][] }
  | { type: 'openFile'; path: string }
  | { type: 'openDiff'; diffId: string }
  | { type: 'rewind'; itemId: string; scope: RewindScope }
  | { type: 'review'; id: string; absolute?: string; decision: 'keep' | 'revert' }
  | { type: 'openLink'; href: string }
  | { type: 'copyText'; text: string }
  /** Insert at cursor on a code block: put the text in the active editor, replacing its selection. */
  | { type: 'insertCode'; text: string }
  | { type: 'listHistory'; query: string }
  | { type: 'resumeSession'; id: string }
  | { type: 'renameSession'; id: string }
  | { type: 'deleteSession'; id: string }
  | { type: 'exportSession'; id: string }
