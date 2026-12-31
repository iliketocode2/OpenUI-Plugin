import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentController, type ControllerDeps } from '../../src/agent/controller';
import { promptForBaseUrl } from '../../src/config/settings';
import { parseModelList } from '../../src/owui/models';
import * as stub from './vscode-stub';

/** The controller with settings kept in memory, an Open WebUI that lists two models, and scripted input boxes. */
let dir: string;
let settings: Record<string, unknown>;
let controller: AgentController;

function memento() {
  const values = new Map<string, unknown>();
  return { get: (k: string, d?: unknown) => values.get(k) ?? d, update: async (k: string, v: unknown) => void values.set(k, v), keys: () => [...values.keys()] };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'owui-controller-'));
  settings = { baseUrl: 'http://localhost:8080' };
  vi.spyOn(stub.workspace, 'getConfiguration').mockImplementation(
    () =>
      ({
        get: (key: string, fallback: unknown) => settings[key] ?? fallback,
        update: async (key: string, value: unknown) => void (settings[key] = value),
      }) as never,
  );
  controller = new AgentController({
    client: { version: async () => '0.12.0', listModels: async () => parseModelList({ data: [{ id: 'alpha' }, { id: 'beta' }] }) },
    keys: { get: async () => 'sk-test' },
    globalState: memento(),
    workspaceState: memento(),
    globalStorage: dir,
    backupsRoot: path.join(dir, 'backups'),
    paths: () => ({}),
  } as unknown as ControllerDeps);
  await controller.refresh();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await controller.currentSession.dispose();
  await rm(dir, { recursive: true, force: true });
});

describe('context size', () => {
  it('is saved for the selected model when the request does not name one (the button on the "does not fit" error)', async () => {
    await controller.selectModel('beta');
    vi.spyOn(stub.window, 'showInputBox').mockResolvedValue('32,768');
    await controller.setContextSize('');
    expect(settings.models).toEqual({ beta: { contextSize: 32768 } });
    expect(controller.viewState().models.find((m) => m.id === 'beta')).toMatchObject({ contextSize: 32768, contextSource: 'setting' });
  });

  it('is saved for the model the request names, and not at all when the box is dismissed', async () => {
    const box = vi.spyOn(stub.window, 'showInputBox').mockResolvedValue(undefined);
    await controller.setContextSize('beta');
    expect(settings.models).toBeUndefined();
    box.mockResolvedValue('8192');
    await controller.setContextSize('beta');
    expect(settings.models).toEqual({ beta: { contextSize: 8192 } });
  });
});

describe('server address', () => {
  it('is checked while typing, trimmed, and saved; dismissing the box changes nothing', async () => {
    const box = vi.spyOn(stub.window, 'showInputBox').mockResolvedValue(undefined);
    await promptForBaseUrl();
    expect(settings.baseUrl).toBe('http://localhost:8080');
    const { value, validateInput } = box.mock.calls[0]![0]!;
    expect(value).toBe('http://localhost:8080');
    expect(validateInput!('  ')).toMatch(/Enter the address/);
    expect(validateInput!('localhost:8080')).toMatch(/must start with http/);
    expect(validateInput!('https://user:pw@owui.example')).toMatch(/must not contain credentials/);
    expect(validateInput!(' https://owui.example/chat ')).toBeUndefined();
    box.mockResolvedValue(' https://owui.example ');
    await promptForBaseUrl();
    expect(settings.baseUrl).toBe('https://owui.example');
  });
});
