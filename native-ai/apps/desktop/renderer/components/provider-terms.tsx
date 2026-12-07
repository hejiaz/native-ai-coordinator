import React from 'react';

import type { DesktopAppState } from '../controller.ts';
import { TERMS_TONES, TERMS_WORDS, toneOf, wordFor } from '../format.ts';
import { termsDisclosureGroups } from '../provider-setup-model.ts';
import { Status } from '../view-primitives.tsx';
import { Monogram } from './monogram.tsx';

type Disclosures = NonNullable<DesktopAppState['providerSetup']>['termsDisclosures'];

/**
 * How each product's terms read for personal automation, highest tension first: the product, why it reads so, and a
 * dot and a word only where its terms conflict or are unclear. It informs; it never gates a run.
 */
export function ProviderTermsList({ disclosures }: { disclosures: Disclosures }): React.JSX.Element {
  return <div className="list-rows terms-rows">
    {termsDisclosureGroups(disclosures).flatMap(({ disclosures: group }) => group).map((disclosure) =>
      <div className="list-row" key={`${disclosure.providerId}:${disclosure.nativeModeId}`}>
        <span className="list-row-main"><Monogram product={disclosure.displayName} providerId={disclosure.providerId}
          small /><span><strong>{disclosure.displayName}</strong>
          <small className="terms-rationale">
            {disclosure.personalUseRationale}</small></span></span>
        <Status text={wordFor(TERMS_WORDS, disclosure.label)} tone={toneOf(TERMS_TONES, disclosure.label)} />
      </div>)}
  </div>;
}
