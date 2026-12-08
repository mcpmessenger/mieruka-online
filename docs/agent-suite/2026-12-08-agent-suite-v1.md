# Hosted agent suite `agent-suite-v1`: task definitions (2026-12-08)

- **Date:** 2026-12-08
- **Ruling:** Will, 2026-12-08 (Phase B v2; mieruka-online copy only)
- **Code:** `harness/hosted/agent-suite.js`. This document and the code were committed before the first suite run, and no task, value, match rule or cap changes after a run.

## What this suite is

Agent versions of two committed scripted scenarios. A model (`gemini-3.5-flash`, the same for every stack) drives every stack toward the same goal, given in words. These runs are a **separate dataset** from the committed scripted table (`app/state/runs.json`, scripted, with no model in the loop). They are never merged into it, compared with it, or mixed with the books-task acceptance receipts. They are shown on their own page, `/agent-suite`, built from their receipts.

- **Stacks, in run order:** Glazyr MCP, Playwright MCP, AX Tree, raw CDP, Browser Use, Stagehand.
- **Model key:** a paid-tier Gemini key for every run, recorded on each receipt as the label `keyLabel: "paid"`, never the key. The tier changes rate limits, not the measurement.
- **Launch:** operator launches only. A job names only its task id; the intake takes the URL, goal and expected end state from `agent-suite.js`.

## Caps (identical for every stack and task)

The same caps as the books acceptance task: the hosted task caps, `infra/box/supervisor.mjs` `CAPS.task`.

| Cap | Value |
|---|---|
| Tokens (served, and model, each) | 200,000 |
| Wall clock | 10 minutes (600,000 ms) |
| Model calls | 40 |

Provider retries follow amendments [2026-12-06](../amendments/2026-12-06-provider-retry.md) and [2026-12-08](../amendments/2026-12-08-timeout-retry.md): classes `{429, 503, timeout-no-response}`, at most 4 retries after 15, 30, 60 and 120 s, all inside the caps. Browser Use's own model client is not covered (see the 2026-12-06 amendment).

## A1: agent form submit (agent version of S1)

- **Start URL:** `https://httpbin.org/forms/post`
- **Goal given to the agent:** "On this pizza order form, enter exactly these values: Customer name "Ada Lovelace"; Telephone "555-0100"; E-mail address "ada@example.com"; Pizza Size "Medium"; Pizza Toppings "Mushroom" (select only this topping); Delivery instructions "Leave at the door". Leave the preferred delivery time empty. Then submit the order, and stop on the page that shows the submitted order."
- **Verifier `httpbin-echo/v1`:** the page state is read from the browser itself (page-state/v2), not counted in the run's tokens. **PASS** only when both hold:
  1. The final URL is `https://httpbin.org/post`. The echo exists only after a submit, so it can never be text from an earlier page.
  2. The echo's `form` object holds each field with exactly this value (surrounding whitespace ignored, case kept):

     | Field | Value |
     |---|---|
     | `custname` | `Ada Lovelace` |
     | `custtel` | `555-0100` |
     | `custemail` | `ada@example.com` |
     | `size` | `medium` |
     | `topping` | `mushroom`, as the single value (a second topping is a miss) |
     | `comments` | `Leave at the door` |

- **On the receipt:** the expected and observed value for every field, and the final URL.

## A4: agent extraction (agent version of S4)

- **Start URL:** `https://en.wikipedia.org/wiki/Plain_text`
- **Goal given to the agent:** "Read this Wikipedia article and give its opening paragraph (the first paragraph of the article text), word for word, as your finish summary. Do not summarise, shorten or reword it."
- **The agent's answer:** its finish summary, the claim recorded on the receipt.
- **Reference:** the verifier fetches the article's opening paragraph itself, at verification time on the runner box, from `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|info&exintro=1&explaintext=1&redirects=1&format=json&formatversion=2&titles=Plain_text`. It takes the first non-empty paragraph of the intro extract and records it on the receipt with the page's revision id.
- **Match rule `wiki-lead/v1`, fixed before any run:**
  - Both texts are normalised: Unicode NFKC, lower case, citation markers removed (`[1]`, `[a]`, `[citation needed]`, `[note 1]`), every character that is not a letter or digit turned into a space, and runs of spaces collapsed.
  - **PASS** when the normalised reference paragraph is contained in the normalised answer.
  - A paraphrase, a shortened paragraph or a different paragraph is a miss. An empty answer is a miss.
  - The reference must be at least 20 words. If it is shorter, or cannot be fetched, that is a **verifier error**: the suite stops and is reported, and the run is not scored as the stack's FAIL.
- **On the receipt:** the expected paragraph, the observed answer, and how many reference words matched in order.

## Not in this suite

- **A2** (multi-fact research): it needs a multi-fact verifier first.
- **S3** (session stitch): it has no agent version. An agent loop cannot be killed and resumed mid-flight. The table shows S3 as "Cannot attempt — agent loops cannot be killed and resumed mid-flight" for every stack, by design, with no runs.

## Stop rules (from the ruling)

- A stack's FAIL that isn't a provider error is data. It is recorded with full forensics and the suite goes on.
- A failure that implicates the task definition or the verifier stops everything. Examples: an end state that can't be reached by construction, or a verifier error.
- A provider-error ending (after retries) is "No verdict — provider error". It is left out of the tallies, the suite moves on, and it is not rerun without a ruling.
