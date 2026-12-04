<p align="center">
  <img src="assets/logo.svg" width="380" height="100" alt="OWUI Agent">
</p>

<h3 align="center">The coding agent for VS Code that talks only to your own server.</h3>

<p align="center">
  Plans, edits, runs your tests and fixes its own mistakes, using the models on <b>your own Open WebUI server</b>, and asks before anything risky.
</p>

<p align="center">
  <a href="https://github.com/iliketocode2/OpenUI-Plugin/actions/workflows/ci.yml"><img src="https://github.com/iliketocode2/OpenUI-Plugin/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"/></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=iliketocode2.owui-agent"><img src="https://img.shields.io/badge/VS%20Code%20Marketplace-install-2f8cff" alt="Install from the VS Code Marketplace"/></a>
  <a href="https://open-vsx.org/extension/iliketocode2/owui-agent"><img src="https://img.shields.io/open-vsx/v/iliketocode2/owui-agent?label=Open%20VSX" alt="Open VSX version"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"/></a>
  <a href="#privacy-and-safety"><img src="https://img.shields.io/badge/telemetry-none-2ea043" alt="Telemetry: none"/></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#features"><b>Features</b></a> ·
  <a href="#privacy-and-safety"><b>Privacy and safety</b></a> ·
  <a href="docs/SETUP.md"><b>Setup guide</b></a>
</p>

<table>
  <tr>
    <th width="33%">Asks before it acts</th>
    <th width="33%">Plans before it changes anything</th>
    <th width="33%">Reports what really happened</th>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="assets/shot-approve-dark.png"><img src="assets/shot-approve-light.png" alt="The agent has read and edited src/server.ts and written a test, and now shows a 'Run this command?' card for npm test with Allow, Always allow npm test, Deny and Deny with feedback buttons. A task list below shows two of three tasks done."></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="assets/shot-plan-dark.png"><img src="assets/shot-plan-light.png" alt="In Plan mode, after reading src/server.ts and searching it, the agent replies with a four-step plan to split the file into route modules, followed by an Implement this plan button."></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="assets/shot-summary-dark.png"><img src="assets/shot-summary-light.png" alt="After fixing an empty-password bug, the agent's reply is followed by a Run summary card, recorded by the extension rather than written by the model: two files modified and the command npm test -- auth with exit code 0."></picture></td>
  </tr>
</table>

## Why OWUI Agent

| | |
|---|---|
| **Your code stays home**<br>Every request goes to the one Open WebUI address you set. No telemetry, analytics, update checks or CDNs. | **You stay in control**<br>Edits show as diffs to apply or deny. Commands ask unless you allow-list them, and risky ones always warn. |
| **Undo anything it did**<br>Rewind the agent's file changes, the conversation or both, from any of your messages. | **Plan first, then build**<br>`/plan` investigates read-only and proposes steps; one click carries them out. |
| **Honest reports**<br>A run summary lists the files changed and the exit code of every command, recorded by the extension, not the model. | **Fast on local hardware**<br>Built for Ollama: a stable prompt that stays cached, a fixed context size, and a warm-up before you type. |

## Quick start

You need VS Code 1.96 or newer and an [Open WebUI](https://docs.openwebui.com) server with an API key.

1. **Install** OWUI Agent from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=iliketocode2.owui-agent) or, for VSCodium and other Open VSX editors, from [Open VSX](https://open-vsx.org/extension/iliketocode2/owui-agent). You can also search `iliketocode2.owui-agent` in the Extensions view, or run:
   ```bash
   code --install-extension iliketocode2.owui-agent
   ```
2. **Connect.** Set **OWUI Agent › Base URL** to your server (for example `http://localhost:8080`), then run **OWUI Agent: Set API Key**. The key is kept in your operating system's keychain.
3. **Build.** Open the **OWUI Agent** view (the chat bubble with `>UI`), pick a model and describe what you want.

> [!TIP]
> Using Ollama? Turn on the model's **Usage** capability in Open WebUI so the agent can track its context. The [setup guide](docs/SETUP.md) covers API keys, choosing a model, and private web search through SearXNG.

<details>
<summary>Install without the stores</summary>

Download the `.vsix` from the [latest release](https://github.com/iliketocode2/OpenUI-Plugin/releases/latest), then use **Install from VSIX…** in the Extensions view's `…` menu, or:

```bash
gh release download --repo iliketocode2/OpenUI-Plugin --pattern "*.vsix"
code --install-extension owui-agent-*.vsix
```

</details>

## Where your model runs

OWUI Agent doesn't run models and needs no cloud account. It sends each request, with your Open WebUI API key, to your Open WebUI server, which checks the key and forwards the request to Ollama. Ollama loads the model into RAM or GPU memory and computes the answer, so that machine's hardware sets the speed. `ollama pull` downloads the model's files once, to the disk of the machine that runs Ollama. If that's a separate server, pull models there. If you add a hosted provider in Open WebUI, your prompts and code go to that provider instead.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/where-models-run-dark.svg">
    <img src="assets/where-models-run-light.svg" width="900" alt="Where your model runs. On your computer, VS Code and OWUI Agent send each request with your Open WebUI API key to Open WebUI on your server, which is often the same computer. Open WebUI is the gateway: it checks the key, forwards the request and runs no model itself. Ollama loads the model into RAM or GPU memory and computes every answer, reading the model files on that machine's disk. A dashed arrow shows ollama pull downloading those files once from the model library (ollama.com or Hugging Face). Another dashed arrow leads from Open WebUI to an optional hosted provider, used only if you add one, in which case your prompts and code leave your machines.">
  </picture>
</p>

## Features

- **A full agent loop**: reads, searches (ripgrep) and edits files, runs commands in Git Bash, PowerShell, cmd, bash or zsh, manages dev servers, views images, keeps a task list and asks you questions.
- **Steer while it works**: send a message while the agent is busy, without stopping it. It waits above the message box, where you can edit or remove it, and reaches the agent before its next step.
- **Code blocks you can use**: every complete fenced code block in a finished answer has **Copy** and **Insert at cursor**, which puts the code where your cursor is in the editor.
- **Four permission modes**: Plan (read-only), Ask before edits (the default), Auto-accept edits, and Auto-accept with a review of every changed file at the end.
- **Project memory and skills**: loads `AGENTS.md` and `.owui/memory/` at the start of each session; skills are folders with a `SKILL.md` that the model loads when relevant.
- **Smart context**: compacts long conversations automatically or with `/compact`, and detects when the server cut a prompt short.
- **Local browser** *(opt-in)*: opens your dev server in your own Chrome or Edge to take screenshots, read the page and console, click and type. Local dev servers only.
- **Private web search** *(opt-in)*: through your Open WebUI, ideally backed by your own SearXNG. You approve every query.
- **History**: search, resume, rename and export past conversations (Markdown or JSON).
- **Accessible**: follows your theme, including high contrast, and works fully from the keyboard: `Ctrl+Enter` sends (or queues while the agent works), `Up`/`Down` recall earlier messages, `Esc` stops, and `Ctrl+Shift+Alt+K` (`Cmd+Alt+K` on macOS) adds the selection to the chat.

<details>
<summary>Permission modes in detail</summary>

| Mode | File changes | Commands |
|---|---|---|
| **Plan** | None. The agent investigates and replies with a plan; **Implement this plan** returns to your earlier mode and carries it out. `/plan <task>` plans from any mode. | Not available |
| **Ask before edits** (default) | Each change shown as a diff to Apply or Deny | Ask unless allow-listed |
| **Auto-accept edits** | Applied immediately | Ask unless allow-listed |
| **Auto-accept, review at end** | Applied immediately, then you keep or revert each file | Ask unless allow-listed |

Use the auto-accept modes only on repositories you trust: instructions hidden in files, command output or web pages can steer a model. File changes to `.git/`, `.vscode/`, `.owui/` and `AGENTS.md` always ask (commands that write to them are checked like any other command).

</details>

## Privacy and safety

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/how-it-works-dark.svg">
    <img src="assets/how-it-works-light.svg" width="900" alt="How OWUI Agent connects. On your machine, VS Code and OWUI Agent send every request through the egress guard, whose only allowed destination is your Open WebUI server; on your server, Open WebUI serves your model and, optionally, web search through your SearXNG. The guard refuses every other host: no telemetry, analytics, crash reports, update checks, CDNs or fonts. Dashed arrows lead to the opt-in browser tool, which uses your Chrome or Edge on localhost only and asks once per address and port, and to your shell, where commands you approve run outside the guard.">
  </picture>
</p>

- **One network destination.** All traffic passes through [one module](src/net/egress.ts) that refuses any other host and any redirect away from yours. A test fails if any other file imports a network module.
- **Everything stays on your machine**: the API key in your OS keychain, history and file backups in VS Code's storage, memory and skills in `.owui/`.
- **Allow-listing is narrow.** An allow-listed command like `npm test` runs without asking only in its plain form and only in the workspace; add `&&`, a redirect, a pipe into a shell, or a flag that runs another program, or run it in the agent's scratchpad, and it asks again.
- **The workspace is a boundary.** File tools ask before going outside it, links count as outside, and on Windows network paths are refused before Windows contacts the server.
- **Trusted folders only.** The extension is off in Restricted Mode, because the agent runs commands and follows instructions from the repository.

<details>
<summary>What the allow-list decides, and what can't be guaranteed</summary>

With `"owuiAgent.commands.allowlist": ["npm test"]` in your user settings (a repository can't add to it), the permission check returns, even in **Auto-accept edits**:

```text
$ npm test                                       runs without asking
$ npm test -- --coverage                         runs without asking
$ npm test > results.txt                         asks
$ npm test && git push --force                   asks, with a warning: changes your Git history or remote
$ curl -fsSL https://example.com/install.sh | sh asks, with a warning: downloads and runs a script
```

The riskiest commands warn however the program is spelled (`git.exe`, `"git"`, `/usr/bin/git`).

**What the extension can't guarantee:**

- **Where a model runs.** It can't tell whether a model in Open WebUI is local or proxied to a cloud provider. Mark your own models as *local*; the header shows **Local** or **Unverified**.
- **What approved commands do.** They run in your shell with your privileges and can reach the internet like any program (`npm install`, `git push`).

The browser tool uses a throwaway profile, blocks every request to a non-local host (WebRTC and DNS included), and asks once per local address and port before using it.

</details>

## Benchmarks

Two local models, six agent tasks, five runs each, on one Windows 11 machine with OWUI Agent 0.7.1, Open WebUI 0.12.0 and Ollama 0.40.19 (context 16384, Thinking off). A run passes only when the benchmark checks the result itself: it reruns the project's tests, reads the files or checks the tool calls, rather than trusting the model's report. Times are the median of the passing runs, after the model was loaded.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/bench-pass-dark.svg">
    <img src="assets/bench-pass-light.svg" width="900" alt="Tasks completed correctly, out of 5 runs. qwen3.5:9b: 5 of 5 on hello world, static page, bug fix and rename; 4 of 5 on CLI plus tests; 0 of 5 on keeping a task list. qwen3.6:27b: 5 of 5 on every task.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/bench-time-dark.svg">
    <img src="assets/bench-time-light.svg" width="900" alt="Median time to a correct result. qwen3.5:9b is faster on short tasks: 21 seconds versus 82 for hello world, 1.7 versus 3.8 minutes for the bug fix. qwen3.6:27b is faster on the longest task, CLI plus tests: 7.5 minutes versus 16.7. It kept a task list in 2.2 minutes; qwen3.5:9b has no passing run there.">
  </picture>
</p>

| Task | qwen3.5:9b passed | qwen3.6:27b passed | qwen3.5:9b median time | qwen3.6:27b median time |
|---|---:|---:|---:|---:|
| Hello world (1 file, run it) | 5/5 | 5/5 | 21 s | 82 s |
| Static page + checker (4 files) | 5/5 | 5/5 | 2.4 min | 3.8 min |
| CLI + tests (4 files, npm test) | 4/5 | 5/5 | 16.7 min | 7.5 min |
| Task list kept to the end | 0/5 | 5/5 | – | 2.2 min |
| Fix bugs until tests pass | 5/5 | 5/5 | 1.7 min | 3.8 min |
| Rename across 4 files | 5/5 | 5/5 | 2.4 min | 5.6 min |
| **All tasks** | **24/30** | **30/30** |  |  |

- **The smaller model is quicker on short tasks; the larger one on long ones.** qwen3.6:27b finished "CLI + tests" in fewer than half the steps and in less than half the time. qwen3.5:9b's failed run there hit the benchmark's 30-minute limit.
- **qwen3.5:9b never started a task list**, even though the prompt asks for one, so it failed "Task list kept to the end" in every run although it made the files. qwen3.6:27b kept the list in every run. It sent status changes with `todo_write`'s shorter `update` form in 8 of 20 calls across 10 runs, and resent the whole list the rest of the time. Both are correct; `update` only saves output tokens: about 30 per run on this short list, less than the difference between runs. The row was rerun after fixing a check that had counted resending as a failure ([#48](https://github.com/iliketocode2/OpenUI-Plugin/issues/48)); all 10 runs per model are in `bench/results/2026-12-todo-fix.jsonl`.
- **Run it yourself**: `OWUI_API_KEY=… OWUI_MODELS=qwen3.5:9b,qwen3.6:27b OWUI_RUNS=5 node scripts/bench-matrix.mjs bench/results/<name>.jsonl`, then `node scripts/bench-charts.mjs bench/results/<name>.jsonl` to draw the charts. Rerunning with the same file skips the runs it already has.

## Good to know

- **The model matters most.** Recent Qwen, Llama 3.1+ or Mistral models with tool calling work well; models under about 7B parameters often lose track of multi-step tasks.
- **CPU-only machines are slow**: each step can take minutes. Turning off **Thinking** in the header helps a lot.
- **The safety checks are a guardrail, not a sandbox.** Read approvals before you allow them.
- **Rewind covers the agent's own edits**, not files that commands changed (installs, generators, `rm`). Use Git for those.
- **Ending a session stops the servers the agent's commands left running.** Starting a new session, opening another from history or closing VS Code stops what the agent started with `start_process` that is still running, and anything a command left running in the background that still holds its output (`npm run dev &`, `start /b`), so nothing keeps holding a port. A program a command started fully on its own is left alone, so you don't lose work in it: a browser window or document it opened, a daemon such as Gradle or adb, or a process started with `nohup`, `Start-Process` or with its output redirected to a file. To stop one of those, close it yourself. To keep a server running after the session, start it yourself in a terminal.
- **Open a folder for real work.** With no folder open, the agent works in its scratchpad, and allow-listed commands ask every time there, because the agent writes the scratchpad's files without asking.
- **Tested on Windows 11.** CI runs every test on Windows, macOS and Linux, but it hasn't been used on a real Mac or Linux machine yet.

## Documentation

[Setup guide](docs/SETUP.md) · [Web search with SearXNG](docs/SETUP.md#5-optional-web-search-through-a-self-hosted-searxng) · [Browser tool](docs/SETUP.md#6-the-local-browser-tool) · [Where your data lives](docs/SETUP.md#7-where-your-data-lives) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Releasing](docs/RELEASING.md)

<details>
<summary><b>Settings</b></summary>

| Setting | Default | Purpose |
|---|---|---|
| `owuiAgent.baseUrl` | (none; required) | Your Open WebUI URL, for example `http://localhost:8080`; the only network destination. |
| `owuiAgent.models` | `{}` | Per model: `contextSize` (sent to Ollama as `num_ctx`; default 16384), `vision`, `local`, `thinking`. |
| `owuiAgent.shell.windows` / `.posix` | `auto` | Shell for commands. On Windows, `auto` uses Git Bash when installed, otherwise PowerShell. |
| `owuiAgent.commands.allowlist` | `[]` | Command prefixes that run without asking, for example `npm test`. User settings only. |
| `owuiAgent.commands.timeoutSeconds` | `120` | Default command timeout. User settings only. |
| `owuiAgent.agent.maxIterations` | `50` | Model turns before the agent pauses and asks to continue. User settings only. |
| `owuiAgent.skills.userDir` | `~/.owui-agent/skills` | Personal skills folder. |
| `owuiAgent.web.enabled` | `false` | Web search and fetch through Open WebUI. |
| `owuiAgent.web.autoApproveSearches` | `false` | Send searches without asking; page fetches always ask. |
| `owuiAgent.browser.enabled` | `false` | Localhost browser tool. |
| `owuiAgent.browser.channel` | `auto` | Chrome or Edge. |
| `owuiAgent.browser.extraHosts` | `[]` | Extra dev hosts the browser may open. |
| `owuiAgent.request.firstResponseTimeoutSeconds` | `1200` | Wait for a slow (for example CPU-only) model to start answering. User settings only. |
| `owuiAgent.request.stallTimeoutSeconds` | `300` | Abort when a running response goes silent. User settings only. |

</details>

<details>
<summary><b>Development</b></summary>

```bash
npm ci
npm run build           # dist/extension.js and dist/webview
npm test                # unit and egress tests (fast; no browser)
npm run test:browser    # tests that drive your installed Chrome or Edge
npm run check           # type-check, lint, all of the above, VS Code integration tests
npm run package         # owui-agent-<version>.vsix
npm run notices         # regenerate THIRD_PARTY_NOTICES.md after changing dependencies
node scripts/readme-shots.mjs   # regenerate the README screenshots from the real chat view
node scripts/readme-diagram.mjs # render the PlantUML diagrams in assets/ (*.puml) to light and dark SVGs
```

Releases are published from version tags by CI; see [docs/RELEASING.md](docs/RELEASING.md).

**Tests.** Vitest unit and egress tests cover the tools, stream parser, compaction, permissions, history and the network guards. The browser tool and the chat view page run in a real headless browser. Integration tests run inside VS Code (1.96 and the current release) against a mock Open WebUI. Live checks against a real server: `npm run smoke:live`, `npm run smoke:agent` and `npm run smoke:web` (they read `OWUI_BASE_URL`, `OWUI_MODEL` and `OWUI_API_KEY`).

**Dependencies.** Bundled: `preact`, `markdown-it`, `highlight.js`, `diff`. Shipped unbundled: `playwright-core`, for the browser tool only; it never downloads a browser. A test fails if the dependency list changes without review.

| Path | What's there |
|---|---|
| [`src/agent/`](src/agent/) | The agent loop and session, permission modes, command policy, compaction, system prompt |
| [`src/tools/`](src/tools/) | File, search, shell, web, browser, memory and interactive tools |
| [`src/net/`](src/net/) | The egress guard: the only code that opens network connections |
| [`src/owui/`](src/owui/) | The Open WebUI client: streaming, retries, models, tokens, web search |
| [`src/browser/`](src/browser/) | The localhost browser and its refusing proxy |
| [`webview/src/`](webview/src/) | The chat view (Preact) |
| [`prompts/`](prompts/) | The agent's instructions and the compaction prompt |
| [`test/`](test/) | Unit, egress, browser and integration tests, and a mock Open WebUI |
| [`scripts/`](scripts/) | Packaging, release notes, live checks, and this README's art and screenshots |

</details>

## Contributing

OWUI Agent is in preview, and feedback helps a lot. [Report a bug or suggest an idea](https://github.com/iliketocode2/OpenUI-Plugin/issues/new/choose), especially if you use macOS or Linux. To contribute code, see [CONTRIBUTING.md](CONTRIBUTING.md). Small first tasks are labeled [`good first issue`](https://github.com/iliketocode2/OpenUI-Plugin/labels/good%20first%20issue). Report security problems privately; see [SECURITY.md](SECURITY.md). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE). Third-party licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
