# Contributing

Thanks for helping! Bug reports, docs fixes and code are all welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Reporting a bug or idea

[Open an issue](https://github.com/iliketocode2/OpenUI-Plugin/issues/new/choose). The template asks for your version, OS, model and the log (**View → Output → OWUI Agent**). Report security problems privately; see [SECURITY.md](SECURITY.md).

Testing on **macOS or Linux** is especially useful. The extension has so far only been used day to day on Windows.

## Your first change

Issues labeled [`good first issue`](https://github.com/iliketocode2/OpenUI-Plugin/labels/good%20first%20issue) are small and well scoped. For anything bigger, open an issue first so we can agree on the approach before you write code.

## Setup

You need Node.js 22, Git and VS Code. Chrome or Edge is needed only for the browser tests.

```bash
git clone https://github.com/iliketocode2/OpenUI-Plugin.git
cd OpenUI-Plugin
npm ci
npm run build
```

Press **F5** in VS Code to start an Extension Development Host with your build. You'll need an Open WebUI server to chat with; see the [setup guide](docs/SETUP.md). Most changes can be tested without one: the integration tests use a mock server.

## Before you open a pull request

```bash
npm run check   # type-check, lint, unit, browser and VS Code integration tests
```

- **Tests.** Add or update tests for what you change. A bug fix should come with a test that fails without it.
- **Changelog.** Add a line under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md) for anything a user would notice. Write it for users, not for developers.
- **Docs.** For a new feature or setting, update both [README.md](README.md) and [docs/extension-page.md](docs/extension-page.md) (the page shown inside VS Code).
- **Keep it focused.** One change per pull request is easier to review.

## Ground rules for the code

These are what the extension promises users, and tests enforce most of them:

- **Network.** The only network destination is the user's Open WebUI server. Only code in [`src/net/`](src/net/) may open connections. No telemetry, analytics or other new destinations.
- **Ask before risky actions.** Anything that changes files or runs commands goes through the permission checks in [`src/agent/`](src/agent/).
- **Dependencies.** Avoid new runtime dependencies. If one is needed, explain why in the pull request and run `npm run notices`.

The README's **Development** section maps the source folders. Releases are made by the maintainer; see [docs/RELEASING.md](docs/RELEASING.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
