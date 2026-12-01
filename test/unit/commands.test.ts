import { describe, expect, it } from 'vitest';
import { isCommand } from '../../src/shared/commands';

describe('isCommand', () => {
  it('knows /compact and /plan as the message box reads them, and nothing else that starts with a slash', () => {
    for (const t of ['/compact', ' /compact ', '/plan', '/plan add a test']) expect(isCommand(t), t).toBe(true);
    for (const t of ['/compact now', '/planning', '/src/a.ts is wrong', 'plan /compact', '/']) expect(isCommand(t), t).toBe(false);
  });
});
