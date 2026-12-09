// agent-suite-index.js — which hosted receipt fills each cell of the agent-suite table (/agent-suite).
// Only receipt ids live here; every figure on the page is read from the receipt itself when the page is rendered.
// A task gets a column only when at least one of its cells has a receipt.
// agent-suite-v1 is final (rulings 2026-12-09): definitions c8335a3; no third attempt at any cell without a new ruling.
export const AGENT_SUITE_INDEX = {
  suite: 'agent-suite-v1',
  cells: [
    // the seven original verdicts (run 2026-12-09 01:41–02:19Z)
    { stack: 'glazyr', task: 'A1', receiptId: '6bece396-dea4-4c54-91b2-496f7d31a91f' },
    { stack: 'glazyr', task: 'A4', receiptId: 'a4faf1a7-1733-4f57-b8a7-e194193d28ae' },
    { stack: 'playwright', task: 'A1', receiptId: 'a5aa50ea-dab4-47c4-b0cc-1e2f94352769' },
    { stack: 'playwright', task: 'A4', receiptId: 'cdc41c64-4c9a-4c56-b797-8628d99b96b6' },
    { stack: 'axtree', task: 'A1', receiptId: 'ce536850-e774-4c5d-8272-a6796b2ecf86' },
    { stack: 'axtree', task: 'A4', receiptId: 'c23fc422-5586-4110-a1ed-4788d685b284' },
    { stack: 'stagehand', task: 'A4', receiptId: 'c99b9833-cb36-4322-84e0-ee0543f1e93b' },
    // the five-cell rerun (2026-12-09 03:31–03:56Z): raw CDP A1, raw CDP A4, Browser Use A1
    { stack: 'cdp', task: 'A1', receiptId: 'cf62e57d-d480-47ce-8166-b91b1fffd931' },
    { stack: 'cdp', task: 'A4', receiptId: 'e3f41e5d-ae98-4438-a53b-c1e7b2d0c031' },
    { stack: 'browser-use', task: 'A1', receiptId: '8427519c-6b93-4429-92cf-6f33f58e354e' },
    // the final two cells (2026-12-09 05:01–05:12Z, image ami-01b9bba7c03a3088f)
    { stack: 'browser-use', task: 'A4', receiptId: '6c4b3ed1-b78f-4fe1-b113-c427eef20874' },
    { stack: 'stagehand', task: 'A1', receiptId: 'f0929d96-af44-45fb-93a1-c2c1ca7a8a06' },
  ],
};
