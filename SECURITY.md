# Security

OWUI Agent edits files, runs commands and drives a browser for a model, so security reports matter a lot to us.

## Reporting a problem

Please **don't open a public issue**. Report it privately through [GitHub's security advisories](https://github.com/iliketocode2/OpenUI-Plugin/security/advisories/new). Include the version, the steps to reproduce, and what an attacker could do.

You'll get a reply within a week. Fixes go into a patch release, and you'll be credited unless you'd rather not be.

## What counts

For example:

- the extension contacting anything other than the configured Open WebUI server;
- a file change or command that should need approval going through without one;
- the browser tool showing the model a page or address the user hasn't allowed;
- the API key or file contents ending up in logs, history or the model's context when they shouldn't.

The command checks are a guardrail, not a sandbox (see **Limitations** in the README). A model that's allowed to run commands can do what those commands can do. Ways around a check that should have asked are still worth reporting.

## Supported versions

Only the latest release gets fixes.
