import type { ComponentChildren } from 'preact';

/** The view's icons, drawn here so it needs no icon font: 16 px, one stroke width, in the color of the text around them. */
const SHAPES = {
  check: <path d="M3.5 8.5l3 3 6-7" />,
  cross: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
  question: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.3 6.4a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1M8 11.2v.1" />
    </>
  ),
  denied: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M3.8 3.8l8.4 8.4" />
    </>
  ),
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1" fill="currentColor" />,
  more: <path d="M4 8h.01M8 8h.01M12 8h.01" />,
  chevronRight: <path d="M6.5 4.5L10 8l-3.5 3.5" />,
  chevronDown: <path d="M4.5 6.5L8 10l3.5-3.5" />,
  send: <path d="M8 13V3.5M4 7.5l4-4 4 4" />,
  circle: <circle cx="8" cy="8" r="4.5" />,
  half: (
    <>
      <circle cx="8" cy="8" r="4.5" />
      <path d="M8 3.5a4.5 4.5 0 0 1 0 9z" fill="currentColor" />
    </>
  ),
  warning: <path d="M8 2.5l6 10.5H2zM8 6.5v3M8 11.2v.1" />,
} satisfies Record<string, ComponentChildren>;

export type IconName = keyof typeof SHAPES;

/** Decorative: the element around it carries the accessible name. */
export function Icon({ name }: { name: IconName }) {
  return (
    <svg class="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {SHAPES[name]}
    </svg>
  );
}

/** The mark from media/icon.svg, in the theme's colors. */
export function Logo() {
  return (
    <svg class="logo" viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5 4.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-4 3.5v-3.5H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z" />
      <path d="M6.5 9l2 2-2 2M11 9v2.5a1.75 1.75 0 0 0 3.5 0V9M17.5 9v4" />
    </svg>
  );
}
