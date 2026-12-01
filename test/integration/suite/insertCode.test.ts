import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { insertAtCursor } from '../../../src/ui/chatViewProvider';

describe('Insert at cursor', () => {
  afterEach(async () => {
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('replaces the selection at the main cursor of the active editor, and Undo takes it out', async () => {
    const doc = await vscode.workspace.openTextDocument({ content: 'function a() {\n  TODO\n}\n' });
    const editor = await vscode.window.showTextDocument(doc);
    const todo = new vscode.Range(1, 2, 1, 6);
    // A second, older selection elsewhere is left alone.
    editor.selections = [new vscode.Selection(todo.start, todo.end), new vscode.Selection(0, 0, 0, 8)];
    await insertAtCursor('return 42;');
    assert.equal(doc.getText(), 'function a() {\n  return 42;\n}\n');
    await vscode.commands.executeCommand('undo');
    assert.equal(doc.getText(), 'function a() {\n  TODO\n}\n');
  });

  it('changes nothing that is not a file the user is editing', async () => {
    // A read-only virtual document, as the agent's diffs and VS Code's own panels are.
    const provider = vscode.workspace.registerTextDocumentContentProvider('owui-insert-test', { provideTextDocumentContent: () => 'generated\n' });
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse('owui-insert-test:/view.txt'));
      await vscode.window.showTextDocument(doc);
      await insertAtCursor('x');
      assert.equal(doc.getText(), 'generated\n');
    } finally {
      provider.dispose();
    }
    // No editor open at all: nothing to do, and no error.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await insertAtCursor('x');
  });
});
