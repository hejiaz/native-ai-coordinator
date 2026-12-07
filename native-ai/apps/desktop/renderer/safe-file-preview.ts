import React from 'react';

import { TOO_LARGE_FOR_MARKDOWN, renderSafeMarkdown, rendersAsMarkdown } from './markdown.ts';

export interface SafeFilePreviewProps {
  mediaType: 'text' | 'markdown';
  content: string;
}

/** Renders only app-generated markup. Raw Markdown HTML and unsafe link schemes are escaped first. */
export function SafeFilePreview({ mediaType, content }: SafeFilePreviewProps): React.JSX.Element {
  if (mediaType === 'text') return React.createElement('pre', null, content);
  if (!rendersAsMarkdown(content)) {
    return React.createElement(React.Fragment, null,
      React.createElement('p', { className: 'muted' }, TOO_LARGE_FOR_MARKDOWN),
      React.createElement('pre', null, content));
  }
  return React.createElement('div', {
    className: 'markdown-preview',
    dangerouslySetInnerHTML: { __html: renderSafeMarkdown(content) },
  });
}
