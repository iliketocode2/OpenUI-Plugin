import type { AskUserQuestion, ToolCardUpdate, TodoItem } from '../shared/protocol';
import type { BrowserSession } from '../browser/session';
import type { OwuiWeb } from '../owui/web';
import type { Skill } from '../skills/discovery';
import type { PathGuard, ResolvedPath } from '../workspace/paths';
import type { ProcessManager } from './shell/processManager';
import type { ShellRegistry } from './shell/shells';

export type ToolCategory = 'read' | 'edit' | 'command' | 'interactive';

export interface JsonSchema {
  type?: 'object' | 'string' | 'integer' | 'number' | 'boolean' | 'array';
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  minItems?: number;
  additionalProperties?: boolean;
}

export interface ImageAttachment {
  path: string;
  mime: string;
  base64: string;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  images?: ImageAttachment[];
}

export interface ToolSettings {
  commandTimeoutSeconds: number;
  maxOutputChars: number;
  defaultShell: string | undefined;
}

export interface ToolContext {
  signal: AbortSignal;
  callId: string;
  paths: PathGuard;
  shells: ShellRegistry;
  processes: ProcessManager;
  scratchpad: string;
  ripgrep: string | undefined;
  settings: ToolSettings;
  modelVision: boolean;
  update(patch: ToolCardUpdate): void;
  ask(questions: AskUserQuestion[]): Promise<string[][]>;
  setTodos(todos: TodoItem[]): void;
  /** The task list as it is now, for status updates by item number. */
  todos(): TodoItem[];
  beforeWrite(absolute: string): Promise<void>;
  afterWrite(absolute: string): Promise<void>;
  /** Whether the file is open in an editor with changes the user hasn't saved. Absent outside VS Code. */
  hasUnsavedChanges?(absolute: string): boolean;
  skills: Skill[];
  workspaceDirCreated(dir: string): void;
  browser(): BrowserSession;
  /** Local origins the user allowed the browser tool to use in this session. */
  browserOrigins?: Set<string>;
  /** Files outside the workspace, or holding secrets, that read_file has read in this session (so with the user's
   * approval), by real path. edit_file looks into such a file only after that. */
  approvedReads?: Set<string>;
  web: OwuiWeb;
}

export type Access =
  | { kind: 'none' }
  | { kind: 'read'; paths: ResolvedPath[] }
  | { kind: 'write'; paths: ResolvedPath[] }
  | { kind: 'command'; command: string; cwd: ResolvedPath; background: boolean }
  | { kind: 'web'; action: 'search' | 'fetch'; value: string }
  /** The browser tool is about to open, act on or read a local origin (scheme, host and port) the user hasn't allowed yet. */
  | { kind: 'browser'; origin: string; action: 'open' | 'interact' | 'read' };

export interface FilePreview {
  absolute: string;
  display: string;
  before: string;
  after: string;
}

export interface Prepared {
  access: Access;
  card?: ToolCardUpdate;
  preview?: FilePreview;
  applyEdit?(value: string): string | undefined;
  execute(): Promise<ToolResult>;
}

export interface Tool<A = Record<string, unknown>> {
  name: string;
  category: ToolCategory;
  description: string;
  parameters: JsonSchema;
  title(args: A): string;
  prepare(args: A, ctx: ToolContext): Promise<Prepared | ToolResult>;
}

export function isPrepared(v: Prepared | ToolResult): v is Prepared {
  return typeof (v as Prepared).execute === 'function';
}

export function ok(content: string, extra: Partial<ToolResult> = {}): ToolResult {
  return { content, ...extra };
}

export function fail(content: string): ToolResult {
  return { content, isError: true };
}
