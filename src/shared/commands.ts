/** The slash commands the message box understands. Anything else starting with "/" ("/src/a.ts is wrong") is a message. */
export function isCommand(text: string): boolean {
  // As send() reads them when idle: "/compact" alone, "/plan" alone or with a task.
  return /^\/compact$|^\/plan(\s|$)/.test(text.trim());
}
