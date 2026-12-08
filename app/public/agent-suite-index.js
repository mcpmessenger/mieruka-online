// agent-suite-index.js — which hosted receipt fills each cell of the agent-suite table (/agent-suite).
// Only receipt ids live here; every figure on the page is read from the receipt itself when the page is rendered.
// A task gets a column only when at least one of its cells has a receipt.
export const AGENT_SUITE_INDEX = {
  suite: 'agent-suite-v1',
  cells: [
    // { stack: 'glazyr', task: 'A1', receiptId: '...' },
  ],
};
