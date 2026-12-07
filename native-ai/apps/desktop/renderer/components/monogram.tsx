import React from 'react';

/** Two letters per product, so two products from one maker never share a badge. */
const MONOGRAMS: Readonly<Record<string, string>> = {
  ChatGPT: 'Ch', 'ChatGPT Chat': 'Ch', 'ChatGPT Work': 'Wo', Codex: 'Cx', 'Codex + Work': 'Cw', 'Claude Cowork': 'Cw', 'Claude Code': 'Cc',
  'Claude Research': 'Cr', Claude: 'Cl', 'Gemini Deep Research': 'Gd', Gemini: 'Ge', DeepSeek: 'Ds', Kimi: 'Ki',
};
const TINTED = new Set(['openai', 'anthropic', 'google', 'xai', 'moonshot', 'zhipu', 'deepseek']);

function letters(product: string): string {
  if (Object.hasOwn(MONOGRAMS, product)) return MONOGRAMS[product]!;
  const [first = '', second] = product.split(/\s+/);
  return second ? `${first.charAt(0)}${second.charAt(0).toLowerCase()}` : first.slice(0, 2);
}

/** The product's badge: its two letters, tinted by its provider. */
export function Monogram({ product, providerId, small = false }: {
  product: string; providerId: string; small?: boolean;
}): React.JSX.Element {
  return <span aria-hidden="true" className={`monogram provider-${TINTED.has(providerId) ? providerId : 'other'}${
    small ? ' small' : ''}`}>{letters(product)}</span>;
}
