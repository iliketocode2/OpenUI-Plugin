/** What the chat view shows until the user has read it; SOVEREIGNTY_NOTICE has the details. */
export const SOVEREIGNTY_SUMMARY =
  'OWUI Agent sends your prompts and files only to the Open WebUI server you choose. That server decides where the model runs, and commands the agent runs can reach the internet.';

export const SOVEREIGNTY_NOTICE = [
  'OWUI Agent sends prompts, file contents and tool output only to the Open WebUI URL you configure. History, checkpoints and memory stay on this machine.',
  'It cannot tell whether a model in Open WebUI runs locally or is proxied to a cloud provider. Full data sovereignty requires that the selected model runs on infrastructure you control. Mark such models as "local" to show the sovereignty indicator.',
  'Commands the agent runs in your shell (for example npm install) can still reach the internet. They ask for your approval first, unless you added them to your allowlist.',
];
