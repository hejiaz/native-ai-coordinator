# Contributing

Thank you for helping. Native AI Coordinator gets more useful with every AI product it can hand work to, and
provider pages change often, so two kinds of help matter most:

1. **Add a new vendor or mode** that people already pay for: another chat, a research mode, a general-work agent,
   an official command-line client.
2. **Keep the existing ones working** when a provider changes its page: report what broke, or send the fix.

Bug reports, documentation, translations and Windows or Linux testing are welcome too.

## Ground rules

Every route drives a product the way its account holder would, on that person's own account. A change cannot be
merged if it:

- calls a model API, or adds an API-key or per-token route, even as a fallback;
- reads cookies, session tokens or OAuth credentials, or replays a provider's private network calls;
- exposes a model API to other software, or pools, shares or rotates accounts;
- bypasses a product's own quotas, approvals or permission prompts.

[docs/access-posture.md](docs/access-posture.md) explains why. Each product is also labelled with how its terms
treat personal automation, so users can decide for themselves.

## Report a broken provider page

Open an issue with the **Broken provider page** template and include:

- the product and mode (for example "Grok chat" or "Gemini Deep Research");
- the failure text from the task view. It names what the app saw: which control was missing or covered,
  and what the page showed;
- the app version (shown in **Settings**) and the date.

Please do not attach full page HTML, screenshots of your conversations, or anything that shows your account. If
markup helps, cut it down to the few elements involved and replace text with placeholders.

## Add a new vendor

Open an issue with the **New vendor** template first, so we can agree on the route before you build it. Then:

### A browser product (a web chat, research or work mode)

The browser side is one declarative contract per provider, read by the extension's shared page code. No new
operation code is usually needed.

1. **Provider contract.** Add an entry to
   [`provider-contracts.js`](native-ai/packages/native-bridge/extension/provider-contracts.js), modelled on a similar
   provider (DeepSeek is a small one):
   - `providerOrigin` and `newChatUrl`;
   - `identity`: how the page shows the signed-in account (a name, an email, or an avatar address read as an opaque
     id), what it shows when signed out, and where the conversation id lives in the URL;
   - `selection`: how to pick a mode or model, if the page offers a choice;
   - `controls`: the composer, the send button, a busy marker, how a user turn and a reply are drawn, and any
     failure notice (such as a usage-limit message, `response.limited`);
   - `modes`: each mode's `metadata` (`kind`, `planner`, `capacityPoolId`, `quotaPoolId`, an `accountGroup` constant
     such as `DEEPSEEK_ACCOUNT`, `label`, `displayName`, `termsStance`, `dataPath`) and its `runLength`.

   Then add the contract to the `PROVIDER_CONTRACTS` list at the end of the file.
2. **Terms stance.** Add the product's stance to
   [`provider-terms.js`](native-ai/packages/native-bridge/extension/provider-terms.js), citing the clause it rests on.
3. **Origins.** Add the origin to the extension's
   [`manifest.json`](native-ai/packages/native-bridge/extension/manifest.json) in all three places:
   `host_permissions` (in `PROVIDER_CONTRACTS` order), the content script's `matches`, and the web-accessible
   resources' `matches`.
4. **Provider entry.** Add the provider to
   [`manifest.ts`](native-ai/packages/endpoint/src/providers/manifest.ts) with its connection method and surfaces.
   The coordinator never branches on a provider name, so nothing else in the core changes.
5. **Tests.** In `native-ai/packages/native-bridge/tests/`:
   - add the page's shape to `provider-page-shapes.test.js`: a signed-in page, a two-turn chat, a finished reply and
     any failure notice, as minimal markup with placeholder text;
   - add the provider to the tests that list every provider: `surface-profile.test.js` (the contract count),
     `account-identify.test.js` (the provider ids) and `page-identity.test.js` (a signed-in and a signed-out page for
     the origin);
   - for the real-Chrome tests, add the page to `chrome/pages/providers.js`, and to `SURFACES` in
     `chrome/reliability-matrix.test.js` if it should run there;
   - add a fixture under `fixtures/` for anything unusual.

   Optional: a monogram and tint in the desktop's `renderer/components/monogram.tsx` (it falls back to a neutral
   one), and seed model notes in `native-ai/packages/policy/src/model-notes.seed.json` (a refresh fills them).
6. **Product list.** Add a row to [docs/providers.md](docs/providers.md) and the README's table.

Say in the pull request which account plan you tried it with, and what you checked by hand on the real page. The
automated tests do not reach provider pages.

### An official command-line client

Official clients live in
[`official-client/`](native-ai/packages/endpoint/src/providers/official-client/). A client can be enabled only when
the app can check, before every turn, **which account** the client is signed in to and that the turn is **billed to
that subscription**, not to an API key. Clients the app cannot check this way are listed under "Not built yet" in
[docs/providers.md](docs/providers.md#not-built-yet); a contribution that adds the missing check is a good way to enable one.

## Development

Use the Node release in `.node-version`.

```bash
cd native-ai
npm ci
npm run typecheck
npm test
npm run smoke
```

Chrome extension tests run in a real Chrome when `CHROME_PATH` names one that can load an unpacked extension:

```bash
CHROME_PATH="/path/to/chrome" npm run test:chrome
```

The whole offline gate, from the repository root:

```bash
bash validation/run-offline.sh
```

No test calls a live provider.

## Pull requests

- Keep each pull request to one change, with a test that fails without it.
- Prefer fixing the one place that owns a fact over adding a second copy or a special case.
- Describe what you checked by hand, and what you could not check.
- Never include credentials, cookies, account names or private conversation text, in code, tests or screenshots.

By contributing you agree that your contribution is licensed under the [Apache-2.0](LICENSE) license.
