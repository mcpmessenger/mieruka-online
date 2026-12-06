# Harness amendment 2026-12-06: provider errors have no verdict; bounded provider retry

- **Date:** 2026-12-06
- **Ruling:** Will, 2026-12-06 (mieruka-online copy only; the submitted repo is not changed)
- **Applies:** to runs made by builds from this amendment's commit forward. Never retroactively: no recorded run is re-run, edited or deleted.

## Why

Two acceptance runs of the raw CDP stack on 2026-12-06 were ended by the model provider, not by the stack or the agent. Both used `gemini-3.5-flash` on two different keys:

| Receipt | Started | Key | Provider answer |
|---|---|---|---|
| `d27ce6b4-b4e6-4695-b452-e36275837f07` | 08:09Z | 1 | `model API error 503: This model is currently experiencing high demand…` (after 4 model calls) |
| `46d661a5-c57a-4f32-870a-c554281c979a` | 20:49Z (ended 20:52Z) | 2 | the same 503, on the first model call |

Both were recorded with the verdict FAIL. Neither result measures the stack.

## 1. Verdict taxonomy

- A run that ends on a **provider error** is classified **"No verdict — provider error"**. A provider error is when the model API answered 429, 500, 502, 503 or 504, or could not be reached.
- Such a run is **not a FAIL**:
  - it is left out of pass/fail tallies everywhere verdicts are counted or listed;
  - its tokens per correct task stay `null`;
  - its served tokens are still reported as measured.
- **FAIL** is kept for runs where the agent acted and missed the expected end-state, and for agent-side errors.
- **New runs:** the harness writes the classification into the record when the run ends: `classification: "no-verdict-provider-error"`, `classificationLabel`. The receipt shows it plainly.
- **Recorded runs:** their records are not edited. The site reads the label from each receipt's own recorded `agent.error` with the same rule (`PROVIDER_ERROR_RE` in `harness/hosted/providers.js` and `app/public/render-hosted.js`). Receipts `d27ce6b4` and `46d661a5` therefore show "No verdict — provider error", while their stored records stay byte-identical.

## 2. Bounded provider retry

- **What is retried:** a model call answered **429 or 503**, and only those. It is retried with the **same model**: no fallback model, and no change to any stack, task or cap.
- **How often:** up to **4 retries** per model call, after **15 s, 30 s, 60 s and 120 s**.
- **Inside the caps:**
  - A retry happens only if waiting and calling again stay inside the run's 10-minute wall-clock cap.
  - Each attempt counts as a model call against the 40-call cap.
  - Retries never extend a run past its caps.
- **Recorded:** every retry goes on the receipt (`agent.retries`): which call, the retry number, the provider's error, the delay and the time.
- **If retries run out,** or a cap stops them, the run ends on the provider error and is classified "No verdict — provider error". Its receipt is kept as written.
- **Where it applies:**
  - the agent loop's model calls (`harness/hosted/agent.js`), which covers Glazyr MCP, Playwright MCP, AX Tree, raw CDP and Stagehand's agent;
  - the model calls Stagehand's `act()` makes through the harness hook (`harness/hosted/stagehand.js`). Those are bounded by the run's wall clock and recorded as `actCall` retries.
- **Not covered:** the Browser Use stack. Its model client is browser-use's own, inside `browser_use_adapter.py`, and this amendment does not change that stack.
