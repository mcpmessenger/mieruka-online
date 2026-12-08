# Harness amendment v2, 2026-12-08: retry a model call that timed out with no response

- **Date:** 2026-12-08
- **Ruling:** Will, 2026-12-08 (mieruka-online copy only; the submitted repo is not changed)
- **Extends:** [amendment 2026-12-06](2026-12-06-provider-retry.md). Everything in it stays in force except where this amendment extends it.
- **Applies:** to runs made by builds from this amendment's commit forward. Never retroactively: no recorded run is re-run, edited or deleted.

## Why

Raw CDP acceptance run `826c0a02-4b78-4f09-991b-c959d1cf6c1e` (2026-12-06, 21:47:58Z) ended on its first model call with `model API unreachable: The operation was aborted due to timeout`. No response was received within the 120 s request timeout. Under the 2026-12-06 amendment only 429 and 503 were retried, so the run ended with no retry and no verdict.

## The change

- **One new retried class:** `timeout-no-response`. This is a model call that was aborted by the request timeout (120 s) before **any** response was received: no status line, no headers.
- **Same bounds as 429/503:**
  - same model, no fallback;
  - up to 4 retries per model call, after 15 s, 30 s, 60 s and 120 s;
  - every attempt inside the run's existing wall-clock, token and model-call caps.
- **The retried set is exactly `{429, 503, timeout-no-response}`** (`RETRY_CLASSES` in `harness/hosted/providers.js`).
- **Not retried:**
  - a timeout after a partial response, where the status and headers had arrived (`timeout-partial-response`);
  - a connection that failed for another reason (`unreachable`: DNS, reset, refused);
  - any other HTTP status.
  These still end the run as a provider error, with no verdict.

## Error classes on the receipt

Every model-call error has a class, recorded on its own and never grouped with another:

| Class | Meaning | Retried |
|---|---|---|
| `429`, `503` | the API answered with that HTTP status | yes |
| `timeout-no-response` | no response at all within the request timeout | yes (from this amendment) |
| `timeout-partial-response` | the response had started when the timeout hit | no |
| `unreachable` | the connection failed before any response | no |
| `500`, `502`, `504`, … | the API answered with that HTTP status | no |

## What each retry and provider-error ending records

- **Each retry** (`agent.retries[]`): the call, retry number, `errorClass`, HTTP status if any, the error text, the delay, the time, and the `outcome` of the next attempt: `succeeded` or `failed: <class>`.
- **A run that ends on a provider error** (`agent.providerFailure`):
  - the ending call's error class and which call it was (agent model call, or a Stagehand `act()` call);
  - that call's payload: the tokens (cl100k) and characters sent to the model;
  - the time elapsed from the run's start to the failure;
  - the number of attempts on that call, and every retry with its outcome.
- **The receipt shows:**
  - "Provider retries used: N (class ×n, …)" for every outcome;
  - a retry table with class and outcome columns;
  - the forensics table above on a provider-error ending.
- **On a FAIL,** the summary shows the expected text and URL against the observed ones, the last completed call, the agent's final action and the one-line reason.
