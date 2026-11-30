import type { AgentMode, ApprovalRequest } from '../shared/protocol';
import type { Access } from '../tools/types';
import type { ResolvedPath } from '../workspace/paths';
import { assessCommand, isAllowlisted, suggestAllowEntry } from './commandPolicy';

export type PolicyDecision = { kind: 'allow' } | { kind: 'ask'; request: ApprovalRequest };

export interface PolicyInput {
  mode: AgentMode;
  access: Access;
  allowlist: string[];
  autoApproveSearches?: boolean;
}

function controlWarning(p: ResolvedPath): string {
  if (p.instructions) {
    return /(^|[\\/])AGENTS\.md$/i.test(p.display)
      ? 'This is AGENTS.md. Later sessions load it as project instructions, so a change here can steer the agent long after this conversation.'
      : "This is the file the workspace's AGENTS.md links to. Later sessions load it as project instructions, so a change here can steer the agent long after this conversation.";
  }
  const display = p.display;
  if (/(^|[\\/])\.owui([\\/]|$)/i.test(display)) {
    return 'This is OWUI Agent project memory or skills. Later sessions load it as instructions, so a change here can steer the agent long after this conversation.';
  }
  return 'This is Git or VS Code configuration. Changes here can make Git or the editor run programs, or change what the agent may do without asking.';
}

const WEB_WARNING = 'This leaves your machine: your Open WebUI server sends it to its search engine or the website, and from there to the public internet. Do not include secrets or internal names.';

export function decide({ mode, access, allowlist, autoApproveSearches }: PolicyInput): PolicyDecision {
  switch (access.kind) {
    case 'web':
      if (access.action === 'search' && autoApproveSearches) return { kind: 'allow' };
      return {
        kind: 'ask',
        request: {
          kind: 'web',
          question: access.action === 'search' ? 'Send this web search?' : 'Fetch this web page?',
          warnings: [WEB_WARNING],
          editable: { label: access.action === 'search' ? 'Query' : 'URL', value: access.value },
        },
      };
    case 'browser':
      // In every mode, once per origin: local services such as database consoles or router pages often need no login,
      // so opening one lets the agent click and type in it like you could.
      return {
        kind: 'ask',
        request: {
          kind: 'browser',
          question:
            access.action === 'open'
              ? `Let the browser tool open ${access.origin}?`
              : access.action === 'read'
                ? `The open page is now on ${access.origin}, which you haven't allowed. Let the browser tool read it?`
                : `Let the browser tool click and type on ${access.origin}?`,
          warnings: [`For the rest of this session the agent can open, click and type on any page of ${access.origin} without asking again. Allow it only for the app you are developing.`],
        },
      };
    case 'none':
      return { kind: 'allow' };
    case 'read': {
      const outside = access.paths.filter((p) => p.zone === 'outside');
      const sensitive = access.paths.filter((p) => p.sensitive);
      if (!outside.length && !sensitive.length) return { kind: 'allow' };
      const target = (outside[0] ?? sensitive[0])!;
      const warnings: string[] = [];
      if (outside.length) warnings.push('This path is outside the workspace and the scratchpad.');
      if (sensitive.length) warnings.push('This file may contain secrets.');
      warnings.push('Its contents will be sent to the model.');
      return { kind: 'ask', request: { kind: 'read', question: `Allow the agent to read ${target.display}?`, warnings } };
    }
    case 'write': {
      const outside = access.paths.filter((p) => p.zone === 'outside');
      const sensitive = access.paths.filter((p) => p.sensitive);
      const scratchOnly = access.paths.every((p) => p.zone === 'scratchpad');
      const target = access.paths[0]!;
      if (outside.length) {
        return {
          kind: 'ask',
          request: { kind: 'write', question: `Allow a change to ${target.display}?`, warnings: ['This file is outside the workspace and the scratchpad.'] },
        };
      }
      if (sensitive.length) {
        return { kind: 'ask', request: { kind: 'edit', question: `Apply this change to ${target.display}?`, warnings: ['This file may contain secrets or credentials.'] } };
      }
      const control = access.paths.find((p) => p.control);
      if (control) {
        return {
          kind: 'ask',
          request: { kind: 'edit', question: `Apply this change to ${control.display}?`, warnings: [controlWarning(control)] },
        };
      }
      if (scratchOnly || mode === 'auto' || mode === 'review') return { kind: 'allow' };
      return { kind: 'ask', request: { kind: 'edit', question: `Apply this change to ${target.display}?`, warnings: [] } };
    }
    case 'command': {
      const a = assessCommand(access.command);
      const warnings = [...a.warnings];
      if (access.cwd.zone === 'outside') warnings.push(`Runs in ${access.cwd.display}, outside the workspace.`);
      // The agent writes to its scratchpad without asking, so an allow-listed "npm test" or "git status" there would
      // run whatever package.json or git config it just wrote. Only the workspace counts for the allowlist.
      if (access.cwd.zone === 'scratchpad') warnings.push('Runs in the agent\'s scratchpad, where it can write files without asking, so the allowlist does not apply.');
      if (!warnings.length && access.cwd.zone === 'workspace' && isAllowlisted(access.command, allowlist)) return { kind: 'allow' };
      if (a.complex) warnings.push('Contains substitution, grouping, a nested shell or unusual characters that the allowlist cannot check; review it carefully.');
      const request: ApprovalRequest = {
        kind: 'command',
        question: access.background ? 'Start this background process?' : 'Run this command?',
        warnings,
      };
      const entry = warnings.length ? undefined : suggestAllowEntry(access.command);
      if (entry) request.allowAlways = entry;
      return { kind: 'ask', request };
    }
  }
}
