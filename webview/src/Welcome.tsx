import { Logo } from './icons';

/** Each fills the message box, so the user can change it before sending. */
const EXAMPLES = [
  { label: 'Explain how this project is structured', text: 'Explain how this project is structured.' },
  { label: 'Run the tests and fix any that fail', text: 'Run the tests and fix any that fail.' },
  { label: 'Find untested code and write tests for it', text: 'Find an important function without tests and write tests for it.' },
  { label: 'Plan a change before making it', text: '/plan ', atStart: true },
];

export function Welcome({ onPick }: { onPick(text: string, atStart?: boolean): void }) {
  return (
    <section class="welcome" aria-labelledby="welcome-title">
      <Logo />
      <h2 id="welcome-title">What do you want to build?</h2>
      <p>The agent reads your code, makes changes and runs your tests, using the model on your server.</p>
      <ul>
        {EXAMPLES.map((e) => (
          <li key={e.label}>
            <button class="example" onClick={() => onPick(e.text, e.atStart)}>
              {e.label}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
