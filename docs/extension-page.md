<!-- The extension's page inside VS Code (packaged as its README by scripts/package-vsix.mjs). VS Code and the
     Marketplace refuse SVG images here, so it stays plain Markdown; the GitHub front page is README.md. -->
# OWUI Agent

An autonomous coding agent for VS Code whose only model backend is **your own Open WebUI server**. Give it a multi-step task; it plans, asks clarifying questions, edits files, runs commands and tests, fixes its own mistakes, and finishes with an honest report of what it built, what it tested and what it did not.

Full installation and server setup: [docs/SETUP.md](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/docs/SETUP.md). Source, releases and issues: [github.com/iliketocode2/OpenUI-Plugin](https://github.com/iliketocode2/OpenUI-Plugin). OWUI Agent is open source under the [MIT license](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/LICENSE).

![The OWUI Agent chat view in VS Code's sidebar. The agent has read src/server.ts, added a /health route and written a test, and now asks "Run this command?" for npm test, with Allow, Always allow, Deny and Deny with feedback buttons. A task list below shows two tasks done and one in progress.](https://raw.githubusercontent.com/iliketocode2/OpenUI-Plugin/main/assets/shot-approve-light.png)

## Data sovereignty

- **One destination.** The extension's network traffic goes only to the Open WebUI URL you configure. All requests pass through a single module that refuses any other origin and any redirect away from it. There is no telemetry, analytics, crash reporting, update check, CDN or font download. (VS Code itself checks the Marketplace for updates to installed extensions, as it does for every extension; you can turn that off with `extensions.autoCheckUpdates`.)
- **Local storage.** History, checkpoints, file backups and memory stay on your machine (VS Code storage and your workspace). The API key is kept in the OS keychain via VS Code SecretStorage. Diagnostics (connection results, request timings, errors) go to the **OWUI Agent** output channel, without keys, prompts or file contents.
- **Local browser only.** The browser tool opens `localhost` pages in your installed Chrome or Edge with a throwaway profile. Every HTTP and WebSocket request to another host is blocked, including the browser's own background traffic to Google or Microsoft. WebRTC can't send UDP around that block, and host names other than local ones aren't looked up at all. The tool asks once for each local address and port before it opens or uses a page there.
- **Web access is opt-in and goes through your server.** Web search and page fetches are off by default. When enabled they run on your Open WebUI server (ideally backed by a self-hosted SearXNG), and you approve or edit every query and URL first.

What the extension cannot guarantee:

- **The model's location.** It cannot tell whether a model in Open WebUI runs locally or is proxied to a cloud provider. Mark models that run on your own hardware as *local*; the header shows **Local** or **Unverified** accordingly.
- **Commands the agent runs.** Commands you approve, and allow-listed commands that run without asking, execute in your shell with your privileges and can reach the internet like any program you run (for example `npm install` or `git push`).

## Features

- **Chat panel** with streaming Markdown, code highlighting, collapsible reasoning, timestamps and a context-usage meter.
- **Steer while it works.** Send a message while the agent is busy, without stopping it. It waits above the message box, where you can edit or remove it, and reaches the agent before its next step.
- **Live progress.** While a reply is on its way, it shows what it waits for (the model loading, or reading the request), a clock, and what the model is doing (thinking, writing, writing a tool call) with its speed in tokens per second. Afterwards the line under it shows the time taken.
- **Code blocks you can use.** Every complete fenced code block in a finished answer has **Copy** and **Insert at cursor**, which puts the code where your cursor is in the editor.
- **Agent loop** with tools to read, list, find and search files (ripgrep), write and edit files, run commands (Git Bash, PowerShell, cmd, bash, zsh), manage background processes (dev servers), view images, keep a task list, and ask you questions.
- **Permission modes:**
  - **Plan:** read-only. The agent investigates and asks questions, then replies with a plan. `/plan <task>` switches to Plan mode and sends the task; **Implement this plan**, under the agent's answer, switches back to your earlier mode and asks the agent to carry the plan out.
  - **Ask before edits** (default): each change is shown as a diff to Apply or Deny.
  - **Auto-accept edits:** workspace changes apply immediately.
  - **Auto-accept, review at end:** changes apply immediately, then you keep or revert each file.

  Use the auto-accept modes only on repositories you trust. File changes apply without asking and allow-listed commands run with your privileges, and instructions hidden in files, command output or web pages can steer the model. File changes to `.git/`, `.vscode/`, `.owui/` (project memory and skills) and `AGENTS.md` always ask (commands that write to them are checked like any other command).
- **Command safety.** Commands always ask unless allow-listed. Commands that change Git history or configuration, publish, launch apps, start containers or services, or use `sudo` always ask, with a warning, however the program name is spelled. Commands with redirection, substitution, nested shells, environment prefixes or paths outside the workspace also always ask, and so does any command run in the agent's scratchpad, where it writes files without asking. The allowlist is read from your user settings only, so a repository cannot add to it.
- **Checkpoints and rewind.** Before the agent first changes a file after each of your messages, the file's previous content is backed up in extension storage. Rewind code, conversation or both from any message: this undoes the agent's file edits (not changes made by shell commands), warns about files you changed after the agent did, and never deletes a file it could not back up. Any change can be opened in VS Code's diff view.
- **Project memory.** `.owui/memory/MEMORY.md` plus topic files, loaded at the start of each session and kept up to date by the agent with your approval. A root `AGENTS.md` is loaded as project instructions, marked as coming from the repository rather than from you.
- **Skills.** Folders with a `SKILL.md`, in `.owui/skills/` or `~/.owui-agent/skills/`. The model sees their names and descriptions and loads one when it is relevant. If a repository has a skill with the same name as one of yours, yours is used. Run **OWUI Agent: Install Example Skill (dataviz)** for a data-visualization guide with a color-palette validator.
- **Run summary.** After each run that changed files or ran commands, a card lists the files the agent changed, each command with its exit code, warnings found in command output (failed commands, npm audit findings, deprecated packages) and whether anything ran after the last file change. The extension fills it in from what it recorded, so it stays accurate when a small model's own report is not. It is never sent to the model.
- **Context management.** The context size (16k by default, or what you or Open WebUI set) is sent to Ollama as `num_ctx` with every request, so the model always runs with the size the extension plans for. Token usage is tracked per model. Prompts that would not fit are compacted automatically (old tool output first, then a model-written summary, and as a last resort the newest tool output is shortened), or on demand with `/compact`. Truncation by the server is detected and reported.
- **Fast on slow hardware.** The instructions and tool list stay byte-identical for the whole session (the task list, permission mode and memory updates go into the conversation instead), so Ollama can reuse its prompt cache instead of re-reading the conversation on every step.
- **History.** Conversations are saved locally. Search, resume, rename, delete and export them (Markdown or JSON) from the History view.
- **Accessible, theme-aware UI.** Follows your VS Code theme (light, dark, high contrast) and is fully keyboard accessible: `Enter` sends (or queues a message for the agent's next step while it works), `Ctrl+Enter` or `Shift+Enter` adds a new line, `Up`/`Down` recall earlier messages, `Esc` stops, and **OWUI Agent: Add Selection to Chat** is bound to `Ctrl+Shift+Alt+K` (`Cmd+Alt+K` on macOS).

## Requirements

- VS Code 1.96 or newer.
- An Open WebUI server you can reach, an API key, and a model that is good at tool calling (see `docs/SETUP.md`).
- Google Chrome or Microsoft Edge, optionally, for the browser tool.

## Quick start

1. Install OWUI Agent from the Extensions view (search for `iliketocode2.owui-agent`), or download the `.vsix` from [Releases](https://github.com/iliketocode2/OpenUI-Plugin/releases) and use **Install from VSIX…** in the Extensions view's `…` menu.
2. Open the **OWUI Agent** view (the chat bubble with `>UI` in the activity bar). It asks for your Open WebUI address, for example `http://localhost:8080` (there is no default), and then for your API key.
3. Pick a model, and describe what you want built.

The agent runs commands and reads instructions from workspace files, so it only runs in folders you trust. It is turned off in Restricted Mode and in virtual workspaces.

For models served by Ollama, turn on the model's **Usage** capability in Open WebUI. The extension asks Ollama for a 16k context unless you set another size (click the context meter). Both are explained in `docs/SETUP.md`.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `owuiAgent.baseUrl` | (none; required) | Your Open WebUI URL, for example `http://localhost:8080`; the only network destination. |
| `owuiAgent.models` | `{}` | Per model: `contextSize` (sent to Ollama as `num_ctx`; default 16384), `vision`, `local`, `thinking`. |
| `owuiAgent.shell.windows` / `.posix` | `auto` | Shell for commands. On Windows, `auto` uses Git Bash when installed, otherwise PowerShell. |
| `owuiAgent.commands.allowlist` | `[]` | Command prefixes that run without asking, for example `npm test`. User settings only. |
| `owuiAgent.commands.timeoutSeconds` | `120` | Default command timeout. |
| `owuiAgent.agent.maxIterations` | `50` | Model turns before the agent pauses and asks to continue. |
| `owuiAgent.skills.userDir` | `~/.owui-agent/skills` | Personal skills folder. |
| `owuiAgent.web.enabled` | `false` | Web search and fetch through Open WebUI. |
| `owuiAgent.web.autoApproveSearches` | `false` | Send searches without asking; page fetches always ask. |
| `owuiAgent.browser.enabled` | `false` | Localhost browser tool. |
| `owuiAgent.browser.channel` | `auto` | Chrome or Edge. |
| `owuiAgent.browser.extraHosts` | `[]` | Extra dev hosts the browser may open. |
| `owuiAgent.request.firstResponseTimeoutSeconds` | `1200` | Wait for a slow (for example CPU-only) model to start answering. |
| `owuiAgent.request.stallTimeoutSeconds` | `300` | Abort when a running response goes silent. |

## Limitations

- **Model quality.** Agent quality depends on the model. Small or heavily quantized models lose track of multi-step tasks.
- **Slow hardware.** On CPU-only machines each step can take minutes; turning off a reasoning model's **Thinking** in the model menu helps a lot.
- **Command safety rules are a guardrail, not a sandbox.** The checks recognize common risky commands by their text. Review approvals carefully. Allow-listing a test or build runner (for example `npm test`) lets whatever the project defines as that script run without asking.
- **Ending a session stops the servers the agent's commands left running.** Starting a new session, opening another from history or closing VS Code stops what the agent started with `start_process` that is still running, and anything a command left running in the background that still holds its output (`npm run dev &`, `start /b`), so nothing keeps holding a port. A program a command started fully on its own is left alone, so you don't lose work in it: a browser window or document it opened, a daemon such as Gradle or adb, or a process started with `nohup`, `Start-Process` or with its output redirected to a file. To stop one of those, close it yourself. To keep a server running after the session, start it yourself in a terminal.
- **Rewind covers the agent's file edits only.** Files that commands create, change or delete (installs, generators, formatters, `rm`), files over 20 MB, and databases or services are not rewound. Use Git for anything you need to get back.
- **Platforms.** Tested on Windows 11. macOS and Linux are supported by the code and the CI workflow but have not been tested on real machines yet.

## Development

```bash
npm ci
npm run build           # dist/extension.js and dist/webview
npm test                # unit and egress tests (fast; no browser)
npm run test:browser    # tests that drive your installed Chrome or Edge
npm run check           # type-check, lint, all of the above, VS Code integration tests
npm run package         # owui-agent-<version>.vsix
npm run notices         # regenerate THIRD_PARTY_NOTICES.md after changing dependencies
```

Releases are published from version tags by CI; see [docs/RELEASING.md](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/docs/RELEASING.md).

- **Unit and egress tests** (Vitest): tool layer, stream parser, compaction, permissions, history, the chat view's state and Markdown sanitizing, and the network-egress guards. The browser tool, its egress guard and the chat view page itself (hostile model output, approval focus, Esc) are tested separately in a real headless browser (`npm run test:browser`).
- **Integration tests:** run inside VS Code against a mock Open WebUI that replays scripted tool-calling conversations. CI runs them on the oldest supported VS Code (1.96) and the current release; locally, set `VSCODE_TEST_VERSION=stable` to test the current one.
- **Live checks** against a real server (reads `OWUI_BASE_URL`, `OWUI_MODEL` and `OWUI_API_KEY` from the environment):
  - `npm run smoke:live` covers protocol details.
  - `npm run smoke:agent` runs a short agent task; set `OWUI_TASK=web` for a search-and-fetch task.
  - `npm run smoke:web` checks web search and fetch.
- **Runtime dependencies:**
  - Bundled into the extension: `preact`, `markdown-it` (and its small dependencies), `highlight.js`, `diff`.
  - Shipped unbundled: `playwright-core`, used only for the browser tool. It never downloads browsers.
  - A test fails if the dependency list changes without review, and another fails if any source file outside `src/net/` imports a network module.

## Feedback and contributing

OWUI Agent is in preview. [Report a bug or suggest an idea](https://github.com/iliketocode2/OpenUI-Plugin/issues/new/choose), especially if you use macOS or Linux. To contribute code, see [CONTRIBUTING.md](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/CONTRIBUTING.md). Report security problems privately; see [SECURITY.md](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/SECURITY.md).

## License

OWUI Agent is an independent project. It is not affiliated with or endorsed by Open WebUI.

[MIT](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/LICENSE). The licenses of the bundled and shipped packages are in [THIRD_PARTY_NOTICES.md](https://github.com/iliketocode2/OpenUI-Plugin/blob/main/THIRD_PARTY_NOTICES.md).
