import React from 'react';

/** Every glyph the app draws: line icons on a 20 px grid, stroked in the text colour around them. */
const GLYPHS = {
  'chevron-down': <path d="M6 8l4 4 4-4" />,
  'chevron-right': <path d="M8 6l4 4-4 4" />,
  'chevron-up': <path d="M6 12l4-4 4 4" />,
  plus: <path d="M10 4.5v11M4.5 10h11" />,
  close: <path d="M6 6l8 8M14 6l-8 8" />,
  warn: <><path d="M10 3.6l7 12.4H3z" /><path d="M10 8.6v3.2" />
    <circle className="glyph-fill" cx="10" cy="14" r=".6" /></>,
  check: <path d="M5 10.5l3.2 3L15 7" />,
  sliders: <><path d="M4 6.5h7.5M15.5 6.5H16M4 13.5h1M8.5 13.5H16" /><circle cx="13.5" cy="6.5" r="2" />
    <circle cx="6.5" cy="13.5" r="2" /></>,
  person: <><circle cx="10" cy="7.5" r="3" /><path d="M4.5 16.2c1-2.6 3.1-3.9 5.5-3.9s4.5 1.3 5.5 3.9" /></>,
  file: <><path d="M6 3.2h5.4L15 6.8v10H6z" /><path d="M11.2 3.4v3.6h3.6" /></>,
  pause: <path d="M7.5 5.5v9M12.5 5.5v9" />,
  play: <path className="glyph-fill" d="M7 5.2l8 4.8-8 4.8z" />,
  resume: <path d="M7 5.2l8 4.8-8 4.8z" />,
  restart: <><path d="M4.6 9.4A5.6 5.6 0 1 1 6 14" /><path d="M4.2 4.8v4.6h4.6" /></>,
  stop: <rect height="9" rx="1.6" width="9" x="5.5" y="5.5" />,
  copy: <><rect height="8.6" rx="1.6" width="8.6" x="7.2" y="7.2" />
    <path d="M4.2 12.6V5.8a1.6 1.6 0 0 1 1.6-1.6h6.8" /></>,
  external: <path d="M11.5 4.2h4.3v4.3M15.6 4.4L9.5 10.5M14 12.2v3.6H4.2V6h3.6" />,
  refresh: <><path d="M15.6 9.2A5.6 5.6 0 1 0 14 13.8" /><path d="M15.8 4.6v4.6h-4.6" /></>,
  info: <><circle className="glyph-fill" cx="10" cy="10" r="7" /><path className="glyph-cut" d="M10 9.2v4.4" />
    <circle className="glyph-cut-fill" cx="10" cy="6.7" r=".9" /></>,
  question: <><circle cx="10" cy="10" r="6.8" />
    <path d="M8.2 8.1a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.5" />
    <circle className="glyph-fill" cx="10" cy="13.7" r=".6" /></>,
  'x-circle': <><circle cx="10" cy="10" r="6.8" /><path d="M7.7 7.7l4.6 4.6M12.3 7.7l-4.6 4.6" /></>,
  globe: <><circle cx="10" cy="10" r="6.8" /><path d="M3.4 10h13.2M10 3.2c2 2 2.9 4.3 2.9 6.8s-.9 4.8-2.9 6.8" />
    <path d="M10 3.2C8 5.2 7.1 7.5 7.1 10s.9 4.8 2.9 6.8" /></>,
  app: <><rect height="12" rx="2" width="13.6" x="3.2" y="4" /><path d="M3.2 7.4h13.6" /></>,
  lock: <><rect height="7.4" rx="1.6" width="10.4" x="4.8" y="9" /><path d="M7.2 9V6.8a2.8 2.8 0 0 1 5.6 0V9" /></>,
  phone: <><rect height="14" rx="2.2" width="8.4" x="5.8" y="3" /><path d="M9 14.6h2" /></>,
  folder: <path d="M3.4 6.2a1.4 1.4 0 0 1 1.4-1.4h3.3l1.6 1.8h5.5a1.4 1.4 0 0 1 1.4 1.4v6.6
    a1.4 1.4 0 0 1-1.4 1.4H4.8a1.4 1.4 0 0 1-1.4-1.4z" />,
  'step-back': <path d="M6 5v10M15 5l-6 5 6 5z" />,
  'step-forward': <path d="M14 5v10M5 5l6 5-6 5z" />,
  'chevron-left': <path d="M12 6l-4 4 4 4" />,
  send: <path d="M10 15.5v-11M5.5 9l4.5-4.5L14.5 9" />,
  offline: <><path d="M3.5 8.2a9.5 9.5 0 0 1 13 0M6 10.9a6 6 0 0 1 8 0M8.5 13.6a2.4 2.4 0 0 1 3 0" />
    <path d="M4 4l12 12" /></>,
} satisfies Record<string, React.ReactNode>;

export type GlyphName = keyof typeof GLYPHS;

/** One glyph, hidden from assistive technology: the control or word beside it carries the meaning. */
export function Glyph({ name, small = false }: { name: GlyphName; small?: boolean }): React.JSX.Element {
  return <svg aria-hidden="true" className={`icon${small ? ' small' : ''}`} focusable="false" viewBox="0 0 20 20">
    {GLYPHS[name]}
  </svg>;
}
