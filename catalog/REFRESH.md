# Refreshing the product catalog

The catalog (`packages/core/src/catalog/catalog.json`) holds dated facts about savings rates, I bonds and credit cards.
The app and the assistant read product facts only from it, show each entry's as-of date and source, and flag anything
older than 30 days. Nothing in the catalog is a ranking or a recommendation, and nothing is added from memory.

## When
A weekly GitHub Action (`.github/workflows/catalog-freshness.yml`) runs `npm run catalog:check -w @ft/server -- --fresh`
and opens an issue when an entry is older than 30 days. Refresh when that issue appears, or before relying on a rate.

## How (by hand, or by an agent whose changes you review)
For each entry:
1. Open its `source` link and read the current figure. Use the primary source where there is one (TreasuryDirect for I
   bonds, the issuer's page for cards). A news or comparison page is fine for a reference rate, and the entry's name says
   it is a reference, not a product.
2. Update the numbers and set `asOf` to the date you checked. Do not change `asOf` without actually checking.
3. Keep facts, not opinions: APY, minimum, fees, insurer, promotion end date and conditions, annual fee, reward rates
   (effective percent per dollar), sign-up bonus value. If a fact isn't available, leave it out (a card whose reward rates
   aren't captured stays `"incomplete": true` and is skipped by the tools).
4. Add a new entry only when the owner asked for that product. Give it an `id`, a `source` link and today's `asOf`.
5. Run `npm run catalog:check -w @ft/server -- --fresh` and `npm test`. Commit the change as a pull request for review.

An agent doing this must cite the page it read for every changed number and must not invent figures it could not find.
