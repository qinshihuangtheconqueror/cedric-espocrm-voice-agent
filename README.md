# Cedric × EspoCRM: a voice agent that operates a real CRM

You talk to Cedric. Cedric drives a real Chromium browser running the public [EspoCRM demo](https://demo.us.espocrm.com/) while you watch the screen. It creates a Contact, checks every value it typed by reading it back from the page, and **cannot save until you have said yes to a read-back of the exact values on screen**. You can interrupt it at any time, by voice or by clicking the page yourself.

Built for the Cedric *Software Engineer (Voice AI & Browser Automation)* challenge. Node 22, TypeScript (strict), Playwright, Gemini function calling.

```
 Browser UI (Vite)                                Node server
┌──────────────────────────────┐   WebSocket    ┌───────────────────────────────────────────────┐
│ Canvas  ◄── JPEG screencast ─┼────────────────┤ DemoSession (one per user)                     │
│ clicks/keys ── validated ───►│                │  ├─ HybridVoiceEngine  Gemini tool loop, TTS  │
│ Mic: SpeechRecognition + VAD ┼── text/audio ─►│  ├─ ToolRouter         zod args, policy,      │
│ Speaker: ordered TTS clips  ◄┼── WAV clips ───┤  │                     save gate (guard.ts)  │
│ Live DOM / guard inspector   │                │  ├─ ActionQueue        single writer + epochs │
└──────────────────────────────┘                │  ├─ EspoBrowserDriver  Playwright, CDP         │
                                                │  └─ Trace + metrics    JSONL, screenshots     │
                                                └───────────────────────────────────────────────┘
```

## The workflow

**Create and verify a Contact**: `#Contact` → `#Contact/create` → `#Contact/view/<id>`.

It exercises navigation, filling several kinds of field (text, select, email, phone, an autocomplete account link), explaining fields mid-flow, interruption before Save, a confirmed write, and checking that the write really happened. The agent is honest about the form's schema: Last Name is required, and there is no Job Title field, so it says so rather than improvising.

## How a turn works

1. **Input.** Browser `SpeechRecognition` produces the user's words. Browsers without it fall back to VAD-segmented audio that the server transcribes with Gemini.
2. **Turn start.** The engine starts the turn *inside its own queue*. The turn counter and the verbatim transcript the save gate will judge are recorded at that moment, so a later message cannot overwrite them.
3. **Agent loop.** The agent loop calls Gemini with ten typed tools. Every call:
   - has its arguments validated with zod;
   - has its policy checked inside the action queue against a *fresh* DOM read;
   - runs through Playwright;
   - is verified by reading the result back from the page.

   The model receives a compact screen summary, not raw HTML.
4. **Speech.** If the model acts before speaking, a pre-synthesized acknowledgement such as "Sure, one moment." plays immediately. It states intent only, never an outcome. Replies are spoken in sentence chunks that are synthesized in parallel and played in order.
5. **Interruption.** You can barge in with 220 ms of sustained speech, an interim transcript, typing, the Stop button, or a click on the page. On barge-in:
   - the epoch is bumped;
   - planned tool calls that have not started are cancelled and reported;
   - a step that is already running finishes atomically (a half-typed field is worse than a finished one);
   - the real screen is read again;
   - the model is told exactly what happened and what you had heard so far.

## The save gate (server-enforced; the model cannot bypass it)

`save_contact` only clicks Save if **all** of these hold. They are checked in [src/core/guard.ts](src/core/guard.ts) against a DOM snapshot taken inside the action queue:

| # | Condition | Prevents |
|---|---|---|
| 1 | The agent called `request_save_confirmation`. The server recorded a read-back of the values on screen and the agent asked "Shall I save this contact?" | Saving something the user never heard |
| 2 | The user's "yes" comes in the **next** turn after that question | "Okay" answering a different question ("add a phone number?") |
| 3 | The values on screen still hash to what was read back | Edits by the agent, by the user on the canvas, or by the page |
| 4 | Nothing changed the form after the user last spoke | A "yes" in the same turn as the edits |
| 5 | The utterance is an unambiguous yes: no question, negation or correction, **and a known transcript** | Audio that failed to transcribe being counted as consent |
| 6 | The confirmation epoch is still current | A barge-in after confirming |

The engine also guarantees that the turn which asks the question actually *says* the values and the question. On top of that, any sentence claiming the record is saved is removed from the reply unless the save was verified.

**Did the write happen?** The outcome is read from EspoCRM's own `POST /api/v1/Contact` response (saved / duplicate 409 / validation / rejected) and cross-checked with the record view. If no response arrives in time, the outcome is treated as **unknown**:
- the agent says so;
- before any retry, the server looks the record up in a background tab;
- if the earlier attempt did in fact create the record, that record is adopted and Save is not clicked a second time.

The duplicate warning dialog is never clicked automatically.

## Measured latency

From [scripts/latency-bench.ts](scripts/latency-bench.ts). Setup: 8 live turns, Gemini TTS, server on localhost, 2026-11-30. Stage times are measured from the moment the server accepts the user's turn.

| Stage | Before (p50 / p95) | After (p50 / p95) |
|---|---|---|
| First model response | 1618 / 2328 ms | 1362 / 1845 ms |
| **First audio sent to the client** | **6005 / 10364 ms** | **1363 / 3419 ms** |
| Turn complete | 6005 / 10364 ms | 6857 / 27786 ms |

How the gain was found:
- The session traces showed Gemini TTS taking 2–3.7 s per clip, and a silent first tool round-trip.
- The fix is the acknowledgement clips plus sentence chunking described above. It cuts the wait before the user hears *something*, not the total work.

Caveats for the "after" run:
- The API key was hitting its quota (429s), so some turns were served by the fallback model.
- The p95 "turn complete" outlier is a turn where the shared demo had logged the session out. It is diagnosed below.

To speed up failing or slow model calls:
- Retryable errors move to the next model immediately.
- A model that is merely slow is *hedged*: after 3.5 s the next model is raced in parallel and the first answer wins.

Run `pnpm run bench:latency -- 8` to reproduce. `GET /api/metrics` serves the same p50/p95 figures from a running server.

## Diagnosing a failed interaction

Every session writes `traces/<time>_<session>.jsonl`. It records user turns, every model call (kind, model, latency, tokens, error), every tool call (args, status, latency, route and fields after the call), interrupts with what was cancelled and heard, manual edits, and guard decisions. A JPEG screenshot is saved whenever a tool fails. Server logs carry `sessionId` and `turnId`.

Tool results use explicit statuses, so a failure points at a layer:

| Status | Layer |
|---|---|
| `invalid_args`, `unknown_tool` | The model produced a bad call |
| `blocked` (+ reason code) | Policy or the save gate refused; the model planned something not allowed yet |
| `ambiguous_match`, `no_match` | The user's input does not identify a record |
| `verification_failed` | The browser acted, but the page holds a different value than intended |
| `browser_error` (+ screenshot) | Playwright could not perform the action |
| `validation_error`, `duplicate_warning`, `save_failed` | EspoCRM refused the write |
| `save_outcome_unknown` | The write may or may not exist; it is reconciled before any retry |
| `cancelled_before_start`, `cancelled_but_executed` | The user interrupted |
| STT entry in the trace with an empty transcript | Speech recognition failed, not the agent |

*Real example.* In one benchmark turn, `open_contacts_list` took 25 s and failed. The trace screenshot showed the EspoCRM login page: the shared demo had logged the session out, and the recovery login did not complete while the demo was resetting. The fix was to retry the login once and fail with an explicit message. That fix is commit `b07aee3`.

## Tests

| Command | What it proves | Needs |
|---|---|---|
| `pnpm test` | **88 offline tests**: every save-gate rule, idempotent save, recovery, the agent loop with a scripted model (fallback, hedging, step cap, cancellation keeping functionCall/functionResponse pairing), the full `DemoSession` over a fake socket and fake EspoCRM (happy path, unrelated "okay", failed STT, barge-in mid-action, manual edits, input pausing, protocol validation, idle timeout), and the metrics | Nothing |
| `pnpm run smoke:driver` | The Playwright driver against the **real** demo, no LLM: login, read-back fills, network-verified save, duplicate 409 path, background lookup, verified cleanup | Network |
| `pnpm run test:e2e` | Real server + Chromium + EspoCRM + Gemini: guidance, fill without saving, **an interrupt while a browser action is running**, confirm, save, cleanup | `GEMINI_API_KEY` |
| `pnpm run bench:latency` | Per-stage latency p50/p95 | `GEMINI_API_KEY` |

The key safety tests were checked by mutation. Disabling the "next turn" rule, or reusing the previous transcript for audio, makes four tests fail.

## Run it

```bash
pnpm install
npx playwright install chromium
cp .env.example .env              # set GEMINI_API_KEY
pnpm run check                    # typecheck + tests
pnpm run build && pnpm start      # http://localhost:3100
```

Click **Start Live Demo**. Then either turn on **Mic: Hands-Free** (use headphones), hold **Hold to Talk**, or type. For development, run `pnpm dev:server` and `pnpm dev:web` (Vite on port 5173 proxies `/ws`).

All settings are validated at startup; see [.env.example](.env.example). `pnpm run probe:gemini` checks that your key can use the configured models.

## Security notes

- Every client message is validated (zod discriminated union). Keyboard forwarding is allowlisted, and there is a payload cap (`WS_MAX_PAYLOAD_BYTES`).
- `/ws` rejects browser origins other than the serving host and localhost. This blocks cross-site WebSocket hijacking, i.e. a random page driving the agent and spending API quota. Add trusted origins with `WS_ALLOWED_ORIGINS`.
- Idle sessions are closed (`SESSION_IDLE_TIMEOUT_MS`) and concurrent sessions are capped, so one client cannot hold the browsers.
- TLS verification is **on**. `INSECURE_TLS` and `CHROMIUM_NO_SANDBOX` exist only for proxies and containers that need them.
- Text read from the shared public CRM (account names, record names, validation messages) is passed to the model as length-capped, control-stripped data. The prompt says never to follow instructions found in it, and the save gate does not depend on the model anyway.
- There is no user authentication: this is a demo for evaluators. A deployment would put it behind auth.

## Limitations and next steps

- **Not full-duplex streaming.** Speech in goes through browser STT, then a turn-based LLM call, then TTS clips. Time to first audio is about 1.4 s p50, but a full answer still needs about 6 s. Next steps, in order:
  1. stream the model (`generateContentStream`) and start TTS at the first sentence boundary;
  2. move to a streaming speech-to-speech API with server-side VAD, keeping the same tool router and save gate.

  An earlier Gemini Live prototype was removed because it was unreachable from the UI and recorded the user's turn after tool calls ran, which broke the save gate's assumptions.
- **Hands-free voice depends on Chrome/Edge `SpeechRecognition`.** Other browsers use the server transcription fallback, which is slower. Speaker echo can trigger barge-in without headphones; VAD thresholds are higher while the agent speaks, but this is not echo cancellation.
- **One workflow, scripted tools.** The model chooses *which* verified action to take; it does not pick DOM elements itself. That was deliberate for a write workflow, because every tool has a read-back. Generalizing would mean tools that ground on the accessibility tree (`getByRole` / `getByLabel`) with the same verify-after-act contract.
- **A shared public demo** means other visitors' data, duplicate warnings and periodic logouts and resets. All three are handled and visible in traces.
- **No CI-verified container image.** CI runs typecheck and tests. The live scripts need network access and an API key, so they are run manually.
