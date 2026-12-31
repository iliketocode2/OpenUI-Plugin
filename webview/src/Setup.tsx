import type { ConnectionView } from '../../src/shared/protocol';
import { post } from './api';

/** The server address or API key is missing (or the address is not one), so there is nothing to connect to yet. A server
 * that cannot be reached or refuses the key is a failure instead, shown as an error (see Connection). */
export function needsSetup(c: ConnectionView): boolean {
  return c.status === 'error' && (!!c.baseUrlError || !c.hasKey);
}

/** The steps to a first message, with a button only on the one to do next. */
export function SetupCard({ connection: c }: { connection: ConnectionView }) {
  const addressDone = !c.baseUrlError;
  const steps = [
    {
      title: 'Server address',
      done: addressDone,
      detail: addressDone ? c.baseUrl : c.baseUrl ? c.baseUrlError : 'The address you open Open WebUI at in your browser.',
      invalid: !addressDone && !!c.baseUrl,
      action: { label: 'Set server address', run: () => post({ type: 'setBaseUrl' }) },
    },
    {
      title: 'API key',
      done: c.hasKey,
      detail: c.hasKey ? 'Saved in your system keychain.' : 'Create one in Open WebUI: Settings → Account → API keys.',
      action: { label: 'Set API key', run: () => post({ type: 'setApiKey' }) },
    },
    { title: 'Model', done: false, detail: 'Pick one from your server once it is connected.' },
  ];
  const current = steps.findIndex((s) => !s.done);
  return (
    <section class="setup" aria-labelledby="setup-title">
      <h2 id="setup-title">Connect to your Open WebUI</h2>
      <ol>
        {steps.map((s, i) => (
          <li key={s.title} class={`setup-step ${s.done ? 'setup-done' : i === current ? 'setup-current' : ''}`} aria-current={i === current ? 'step' : undefined}>
            <span class="setup-mark" aria-hidden="true">
              {s.done ? '✓' : i + 1}
            </span>
            <div class="setup-text">
              <div class="setup-name">
                {s.title}
                {s.done && <span class="sr-only"> (done)</span>}
                {s.done && s.action && i === 0 && (
                  <button class="link" onClick={s.action.run} aria-label="Change server address">
                    Change
                  </button>
                )}
              </div>
              <div class={s.invalid ? 'setup-invalid' : 'setup-detail'}>{s.detail}</div>
              {i === current && s.action && (
                <button class="btn" onClick={s.action.run}>
                  {s.action.label}
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
