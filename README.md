# Cedric × EspoCRM — a realtime voice agent that operates a real CRM

You talk to Cedric; Cedric drives a real Chromium browser running the public [EspoCRM demo](https://demo.us.espocrm.com/) while you watch the screen. It creates a Contact, verifies every value it typed by reading it back from the page, explores the rest of the CRM when you ask, and **cannot save anything until you have said yes to a read-back of the exact values on screen** — a rule enforced by the server, not by the prompt. You can talk over it at any time.

Built for the Cedric *Software Engineer (Voice AI & Browser Automation)* challenge. Node 22 · TypeScript strict · Playwright · Gemini Live (full-duplex audio) with a turn-based fallback.

```
 Browser UI (Vite)                                   Node server
┌──────────────────────────────────┐  WebSocket    ┌──────────────────────────────────────────────────────┐
│ Canvas ◄─ JPEG screencast (CDP) ─┼───────────────┤ DemoSession (one per user)                            │
│ mic ── 16 kHz PCM, continuous ──►│               │  ├─ LiveVoiceEngine   Gemini Live: audio in/out, VAD, │
│ speaker ◄─ 24 kHz PCM stream ────┼───────────────┤  │                    tools mid-conversation         │
│ live captions, guard inspector   │               │  ├─ HybridVoiceEngine turn-based fallback             │
│ clicks/keys ── validated ───────►│               │  ├─ ToolRouter        zod args · policy · SAVE GATE   │
└──────────────────────────────────┘               │  ├─ ActionQueue       single writer to the browser    │
                                                   │  ├─ EspoBrowserDriver Playwright · network-verified   │
                                                   │  └─ traces + metrics  JSONL · screenshots · p50/p95   │
                                                   └──────────────────────────────────────────────────────┘
```

## What it does

**The workflow:** create and verify a Contact — `#Contact` → `#Contact/create` → `#Contact/view/<id>` — with navigation, text/select/email/phone fields, an autocomplete account link, explanations of fields mid-flow, interruption before Save, a confirmed write, and proof the write happened. The agent states the form's real schema (Last Name required; no Job Title field) instead of improvising.

**Beyond the workflow:** "show me the accounts", "search the contacts for Smith" — the agent reads the page as a screen reader would (`observe_page`: roles + accessible names + refs) and acts with `click_element` / `type_into`, verifying each action. EspoCRM's navigation is icon-only (empty accessible names), so links are named from their targets in the ARIA tree. These generic tools **only navigate and read**: a policy refuses anything that saves, deletes, sends or confirms, and refuses typing into the Create Contact form, so they cannot route around the save gate.

## Realtime voice (default)

Gemini Live (`gemini-3.8-live`, fallback `gemini-3.1-flash-live-preview`): the mic streams continuously, the model's VAD decides end-of-turn and barge-in, agent audio streams back as it is generated, and tools run over the same socket. The hard parts are keeping the save gate's guarantees in a stream that has no clean "turns":

- **The user's turn is committed the moment the model starts responding** — before any tool of that turn — with whatever transcript has arrived.
- **Transcription lags audio.** Speech arriving after the agent started answering is a *new* utterance only if the server measured fresh mic energy after that point; otherwise it is the late tail of the turn being answered and reaches the consent check ("Yes," … "wait, don't save" is not a yes).
- **Consent tools wait** for a non-empty transcript that has gone quiet on both transcript and mic.
- **Speech said over an agent answer that was *not* interrupted** (e.g. an "okay" over the read-back) is kept as context for the next turn but is never part of the words consent is judged on.
- **The save question is verified against what the agent actually said:** if the spoken reply contains every value currently on screen plus the question, that turn counts as the question — so a re-ask after a barge-in works even if the model did not call the tool again, and a partial read-back never counts.
- **Interruptions are applied synchronously** when reported (epoch bump, cancelled actions, gate invalidation), so the barge-in turn's own tool calls are never cancelled by it.
- **Model continuations are not user turns** (a tool call after a short narration); **the turnComplete Gemini sends after `interrupted` is swallowed**; a turn stays open while the model owes a reply to tool results.
- **If the agent says "saved" when it is not, it is made to correct itself** (and the violation is traced).
- Session resumption + context compression; reconnects never deliver a dead socket's tool results into the new one; if Live is unavailable or lost, the session falls back to turn-based voice and says so.

Turn-based mode (browser SpeechRecognition → Gemini tool loop → TTS clips) remains for keys without Live access; there, intent-only acknowledgement clips and sentence-chunked TTS cut first audio from 6.0 s to 1.4 s (p50).

## The save gate (server-enforced — the model cannot bypass it)

`save_contact` clicks Save only if **all** hold, checked in [src/core/guard.ts](src/core/guard.ts) against a DOM snapshot taken inside the action queue:

| # | Condition | Prevents |
|---|---|---|
| 1 | The agent called `request_save_confirmation`: the server recorded a read-back of the values on screen and the question "Shall I save this contact?" | Saving something the user never heard |
| 2 | The user's yes comes in the **next** turn (a full spoken re-ask re-dates the question) | "Okay" answering a different question |
| 3 | The values on screen still hash to what was read back | Edits by the agent, the user on the canvas, or the page |
| 4 | Nothing changed the form after the user last spoke | A "yes" in the same turn as the edits |
| 5 | The utterance is an unambiguous yes — no question, negation or correction — **from a known transcript** | Untranscribed audio counted as consent |
| 6 | The confirmation epoch is current | A barge-in after confirming |

**Did the write happen?** The outcome comes from EspoCRM's own `POST /api/v1/Contact` response (saved / 409 duplicate / validation / rejected); a dispatched request is never classified by a UI marker; 5xx and missing responses are **unknown**. A pending attempt is recorded **before** Save is clicked and cleared only by a definitive outcome. Unknown outcomes are reconciled by a background-tab lookup that distinguishes *found / not found / lookup failed*, excludes the existing records EspoCRM listed in its 409 payload, matches exact names, and trusts "not found" only after a settle window — EspoCRM has no idempotency key, so a retry is refused while an in-flight write could still land.

## Measured

All on the live system (localhost server, public EspoCRM demo, Gemini API), 2026-11-30.

| Metric | Value | Source |
|---|---|---|
| Realtime voice-to-voice (user stops speaking → agent audio) | **p50 361–452 ms · p95 807–931 ms** (3 runs, n=7 each) | `test:e2e:voice` |
| Realtime barge-in detected after the user starts talking over the agent | **304–347 ms** | `test:e2e:voice` |
| Live probe: user turn → tool call / first audio | 320 ms / 783 ms (`gemini-3.8-live`) | `probe:live` |
| Turn-based first audio, before → after acks + chunked TTS | p50 6005 → 1364 ms · p95 10364 → 3419 ms | `bench:latency` |

Caveats: the voice E2E "user" is synthesized speech (Windows SAPI) streamed as mic frames at real-time pace — real audio through the real pipeline, but a clean voice; the API key hit quota (429) during some runs, where the fallback model served turns.

## Diagnosing a failed interaction

Every session writes `traces/<time>_<session>.jsonl` — user turns, every model call (kind, model, latency, tokens, error), the shape of every realtime server event, every tool call (args, status, latency, route and fields after), interrupts (what was cancelled, what the user had heard, whether the save question survived), manual edits, guard decisions and policy violations — plus a screenshot whenever a tool fails. Logs carry `sessionId`/`turnId`.

| Tool status | Points at |
|---|---|
| `invalid_args`, `unknown_tool`, `unknown_ref` | The model produced a bad call |
| `blocked` (+ reason) | Policy or save gate refused |
| `ambiguous_match`, `no_match` | The user's input does not identify a record |
| `verification_failed`, `no_visible_change` | The browser acted but the page does not show the intended result |
| `browser_error` (+ screenshot) | Playwright could not act |
| `validation_error`, `duplicate_warning`, `save_failed` | EspoCRM refused the write |
| `save_outcome_unknown` | The write may exist; reconciled before any retry |
| `cancelled_*` | The user interrupted |

Real examples from building this: a 25 s tool failure whose screenshot showed the demo had logged the session out (→ login retry); a realtime trace showing Gemini's `turnComplete` after `interrupted` wiping the barge-in speech (→ swallowed); users cut off between sentences by an aggressive end-of-speech setting (→ model default end-of-turn, high start sensitivity).

## How it was verified

| Command | What it proves | Needs |
|---|---|---|
| `pnpm test` | **151 offline tests**: every save-gate rule; idempotent save under unknown outcomes, failed lookups, crashes and duplicates; the turn-based loop with a scripted model (fallback, hedging, step cap, cancellation pairing); the realtime engine against a fake Live server (setup race, late transcripts vs barge-in, consent settling, swallowed turnComplete, continuations, deferred turnComplete, reconnect isolation, forced corrections); the full session over a fake socket and fake EspoCRM; the generic-tool policy against a real EspoCRM ARIA snapshot | nothing |
| `pnpm run smoke:driver` | The Playwright driver against the **real** demo, no LLM: login, read-back fills, network-verified save, 409 duplicate payload ids, background lookup, verified cleanup | network |
| `pnpm run test:e2e:voice` | **Realtime voice with real speech**: explore by voice, open the form, dictate, barge in mid-explanation, correct, confirm and save by voice, cleanup | Live-enabled key, Windows |
| `pnpm run test:e2e` | Turn-based: server + Chromium + EspoCRM + Gemini, including an interrupt while a browser action runs | key |
| `pnpm run test:conversations` | **Adversarial conversations** against the live system — unsupported request, destructive request, save demanded without consent, change of mind, out-of-order question, "maybe" is not a yes, no early "saved" claim, happy path: 22 behavioural checks | Live-enabled key |
| `pnpm run smoke:public <url>` | The three reviewer scenarios against a **deployed** demo over its public URL, in realtime mode; the record is verified, then deleted | deployed demo |
| `pnpm run bench:latency`, `probe:live`, `probe:gemini` | Latency p50/p95; model availability on your key | key |

Key safety tests were mutation-checked (disabling the rule makes them fail). The realtime path and the save/idempotency path were each **cross-reviewed by a different model** (Antigravity/Gemini and Codex); every finding was reproduced in a test before it was fixed — 18 in total. The real-speech E2E then found what no review did: Gemini folding speech said over a still-talking agent into the next turn, which is why overlapped speech is context-only.

## Run it

```bash
pnpm install
npx playwright install chromium
cp .env.example .env              # set GEMINI_API_KEY
pnpm run probe:live               # does your key have Gemini Live? (otherwise DEFAULT_VOICE_MODE=hybrid)
pnpm run check                    # typecheck + tests
pnpm run build && pnpm start      # http://localhost:3100
```

Click **Start Live Demo**, turn on **Mic** (headphones recommended) and just talk — or type. The header switches between Realtime and Turn-based.

**Putting it online:** see [DEPLOY.md](DEPLOY.md) (quick tunnel, container host, or Cloudflare Containers as used by the live demo). Technical notes: [docs/technical-notes.html](docs/technical-notes.html), rendered to PDF with `node scripts/render-notes.mjs`.

**Container:** `docker build -t cedric-agent . && docker run --rm -p 3100:3100 --shm-size=1g -e GEMINI_API_KEY=... cedric-agent` (official Playwright base image matching the bundled Chromium; health check on `/health`). The image has not been built in CI yet.

## Security

- Every client message is validated (zod discriminated union); mic frames are size/shape checked; keyboard forwarding is allowlisted.
- `/ws` rejects foreign browser origins (cross-site WebSocket hijacking would let any page drive the agent and spend the API quota); `WS_ALLOWED_ORIGINS` adds trusted ones. Idle sessions close; concurrent sessions are capped.
- TLS verification on; `INSECURE_TLS` / `CHROMIUM_NO_SANDBOX` are explicit opt-ins (the container sets the latter; see the Dockerfile note).
- Text read from the shared public CRM reaches the model only as capped, control-stripped data, and the save gate does not depend on the model anyway.
- No end-user authentication: this is a demo for evaluators; a deployment would sit behind auth.

## Limitations

- **One write workflow.** Exploration is generic (accessibility tree), but the only write the agent can perform is creating a Contact, through dedicated, read-back-verified tools. A second write workflow would reuse the gate with its own field map.
- **The shared public demo** brings other visitors' data, duplicate warnings and periodic logouts/resets — all handled and visible in traces, but they make live runs noisier than a private instance.
- **Speaker echo** can trigger barge-in without headphones; the browser's echo cancellation is the only defence.
- **Turn-based mode** still needs ~6 s for a full multi-tool answer; it exists for keys without Live access.
- The container image is written but not yet built in CI.
