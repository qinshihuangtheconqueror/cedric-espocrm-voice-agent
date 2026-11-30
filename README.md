# Cedric × EspoCRM — Live Voice AI Onboarding Agent

An interactive, voice-driven AI onboarding agent that operates EspoCRM's public live demo (`https://demo.us.espocrm.com/`) through a real Playwright Chromium browser streamed to a split-screen web UI.

Built for Cedric's **Software Engineer (Voice AI & Browser Automation)** challenge.

---

## Chosen Workflow: Create & Verify a Contact (`#Contact` → `#Contact/create` → `#Contact/view/<id>`)

- **Why this workflow**: It demonstrates live navigation from the Dashboard/Contacts list, multi-field form filling (`Salutation`, `First Name`, `Last Name`, `Email`, `Phone`, `Account`, `Address`, `Description`), real-time field highlighting & explanations, confidence-gated disambiguation for linked Accounts, mid-flow voice interruptions before `Save`, and verifiable persistence on `#Contact/view/<id>`.
- **EspoCRM DOM Grounding**: Inspected directly against `https://demo.us.espocrm.com/`. Notably, EspoCRM's default Create Contact form requires `Last Name` and does **not** include a standalone `Job Title` field — the agent states this honestly rather than hallucinating or clicking arbitrary controls.

---

## System Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                   Split-Screen Browser UI (Vite + Canvas)                   │
│  ┌───────────────────────────────────────┐ ┌──────────────────────────────┐ │
│  │ Live EspoCRM Stage (Canvas 1280×720)  │ │ Cedric Voice & Guard Panel   │ │
│  │ • Binary 0x01 CDP JPEG Screencast     │ │ • Amplitude-reactive Orb     │ │
│  │ • Animated Cursor + Highlight Overlay │ │ • SpeechRec + RMS VAD Barge  │ │
│  │ • Mouse / Wheel / Key Forwarding      │ │ • Live DOM State & Lock Pill │ │
│  └──────────────────▲────────────────────┘ └───────────────▲──────────────┘ │
└─────────────────────┼──────────────────────────────────────┼────────────────┘
                      │ WebSocket (/ws: Binary + JSON Events)│
┌─────────────────────┴──────────────────────────────────────┴────────────────┐
│                      Node.js / TypeScript Orchestrator                      │
│                                                                             │
│  1. Voice Engines (`src/voice/hybrid.ts`, `src/voice/live.ts`):             │
│     • Default Hybrid Mode (`gemini-3-flash-preview` + fallback chain,       │
│       `gemini-3.8-flash-lite-tts` Aoede voice / instant Browser TTS).       │
│     • Optional Gemini Live (`bidiGenerateContent`) mode with auto-fallback. │
│                                                                             │
│  2. Barge-In, FSM & Hard Save Guard (`src/core/guard.ts`, `actions.ts`):    │
│     • Strictly sequential `ActionQueue` with monotonic `epoch` counter.     │
│     • `confirm_contact_details` hashes live DOM + binds `confirmEpoch`      │
│       and requires `userTurnSeq > lastMutationTurnSeq`.                     │
│     • Any edit, manual screen click, or interrupt invalidates confirmation. │
│     • Duplicate warning modal requires explicit user confirmation.          │
│                                                                             │
│  3. Playwright + CDP Driver (`src/browser/espo.ts`, `screencast.ts`):       │
│     • Typed verified tools (`pressSequentially` + DOM readback check).      │
│     • Account autocomplete confidence-gated disambiguation.                 │
│     • `Page.startScreencast` + injected `#cedric-cursor` / `#cedric-hl`.    │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Key Technical Choices & Trade-offs

1. **CDP Screencast (`Page.startScreencast`) instead of an `<iframe>`**:
   - *Why*: Public SaaS apps commonly block embedding via `X-Frame-Options` / CSP, and an iframe does not let a server-side agent inspect DOM validation state or inject a synchronized visual pointer. Streaming 1280×720 JPEG frames as binary WebSocket messages (`0x01`) while forwarding scaled mouse/wheel/key events gives evaluators a real, clickable browser session.
   - *Trade-off*: Each active session runs a headless Chromium context (~350–450 MB RAM), so concurrency is capped via `MAX_CONCURRENT_SESSIONS` (default `2`).

2. **Server-Authoritative Sequential `ActionQueue` + Epoch Save Guard**:
   - *Why*: Running tool calls in parallel (`Promise.allSettled`) breaks page transitions (e.g., typing before `#Contact/create` mounts). Instead, every browser step runs sequentially through `ActionQueue` and captures `epoch`.
   - When the user interrupts (`voice.interrupted`), `epoch++` drops all queued not-yet-started actions, awaits any in-flight atomic action to finish cleanly (`queue.whenIdle()`), reads a fresh DOM snapshot as the **single source of truth**, and injects `[INTERRUPT CONTEXT]` (what had actually been spoken + which actions were dropped + current DOM fields) into the model.
   - `save_contact` is blocked both by phase policy (`AWAIT_CONFIRM` only) and cryptographic DOM hash + epoch equality (`confirmedHash === computeFormHash(liveDom.fields)` and `confirmEpoch === epoch`). Even EspoCRM's duplicate-contact confirmation dialog requires a fresh confirmation turn rather than being auto-clicked.

3. **Hybrid Voice Engine with Automatic Model & TTS Fallbacks**:
   - *Why*: API keys without `bidiGenerateContent` Live WebSocket access (such as standard Gemini API keys on `v1beta`) cannot open `ai.live.connect`. `HybridVoiceEngine` works reliably out-of-the-box using continuous browser `SpeechRecognition` + AudioWorklet RMS VAD for `<50ms` local barge-in (with multimodal WAV utterance fallback for browsers without `SpeechRecognition`), `gemini-3-flash-preview` with automatic fallback to `gemini-flash-lite-latest` / `gemini-3.1-flash-lite-preview`, and `gemini-3.8-flash-lite-tts` (`Aoede`) with instant browser `speechSynthesis` fallback.
   - *Trade-off*: Non-bidi turn-based LLM + TTS adds ~1.5–3s latency compared to native full-duplex audio WebSockets. Switching `DEFAULT_VOICE_MODE=live` enables `GeminiLiveEngine` when using a Live-capable key.

4. **Known Limitations**:
   - **Speaker Echo without Headphones**: Browser `SpeechRecognition` does not always benefit from `getUserMedia` acoustic echo cancellation on all OS audio drivers. Using headphones or Push-to-Talk (`Hold to Talk`) avoids self-interruption from speakers.
   - **Shared Public Sandbox State**: `https://demo.us.espocrm.com/` is a public demo environment that periodically resets or shows duplicate warnings if identical contact names/emails were previously saved.
   - **Local Chromium Flags**: Local development launches headless Chromium with `--ignore-certificate-errors` and `--no-sandbox` for proxy/container compatibility; in hardened production deployments, run inside an isolated container without disabling TLS verification.

---

## Quick Start

### 1. Prerequisites
- Node.js `>= 22` and `pnpm`
- Playwright Chromium installed (`npx playwright install chromium`)
- A valid `GEMINI_API_KEY`

### 2. Configure & Install
```bash
cd cedric-espocrm-voice-agent
cp .env.example .env
# Edit .env and set GEMINI_API_KEY=...
pnpm install
```

### 3. Verify & Run
```bash
# Run unit tests (FSM, Save Guard, ActionQueue, StuckDetector)
pnpm test

# Build frontend (Vite) + backend (TypeScript)
pnpm run build

# Start server on http://localhost:3100
pnpm start
```

Open `http://localhost:3100`, click **Start Live Demo**, and either:
- Click **Mic: Hands-Free ON** (or hold **Hold to Talk**) and speak naturally, or
- Type / click the quick-test chips to test walkthrough, mid-flow interruption before `Save`, and mid-flow questions.

### 4. Diagnostic & E2E Scripts
```bash
pnpm run probe:gemini   # Verifies v1beta tool-calling models + Gemini TTS
pnpm run probe:espo     # Verifies live EspoCRM login, create, verify, and cleanup
pnpm run test:e2e       # End-to-end WebSocket test covering all 3 evaluation scenarios
```
