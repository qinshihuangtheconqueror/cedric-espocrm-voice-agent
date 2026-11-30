export {};

declare global {
  interface Window {
    SpeechRecognition?: any;
    webkitSpeechRecognition?: any;
  }
}

/** Must match src/core/events.ts. */
const BINARY_FRAME = { SCREENCAST_JPEG: 0x01, PCM_24K_OUT: 0x02, PCM_16K_IN: 0x03, WAV_TTS_OUT: 0x04 } as const;
const WAV_HEADER_BYTES = 9;
const PCM_HEADER_BYTES = 5;

type VoiceMode = 'live' | 'hybrid';
/** Speech this long, followed by this much quiet, marks "the user finished speaking" (for latency). */
const SPEECH_MIN_MS = 200;
const SPEECH_END_QUIET_MS = 250;

/** Sustained speech needed before the user's voice interrupts the agent (rejects coughs/clicks). */
const BARGE_IN_MIN_SPEECH_MS = 220;
/** Short dips below threshold inside a word do not reset the speech timer. */
const VAD_HANGOVER_MS = 120;
/** Silence that ends an utterance in the no-SpeechRecognition fallback path. */
const UTTERANCE_END_SILENCE_MS = 700;
const RMS_THRESHOLD_IDLE = 0.022;
/** Higher while the agent speaks, to resist speaker bleed into the mic. */
const RMS_THRESHOLD_AGENT_SPEAKING = 0.068;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const lobbyEl = $('lobby');
const roomEl = $('room');
const startBtn = $<HTMLButtonElement>('start-btn');
const lobbyTtsSelect = $<HTMLSelectElement>('lobby-tts-select');
const lobbyModeSelect = $<HTMLSelectElement>('lobby-mode-select');
const modeSelect = $<HTMLSelectElement>('mode-select');
const ttsSelect = $<HTMLSelectElement>('tts-select');
const resetBtn = $<HTMLButtonElement>('reset-btn');
const canvas = $<HTMLCanvasElement>('crm-canvas');
const ctx = canvas.getContext('2d')!;
const canvasLoading = $('canvas-loading');
const routeTag = $('route-tag');
const crmUrlEl = $('crm-url');
const voiceOrb = $('voice-orb');
const statusBadge = $('status-badge');
const transcriptFeed = $('transcript-feed');
const domFieldsEl = $('dom-fields');
const traceListEl = $('trace-list');
const confirmLockPill = $('confirm-lock-pill');
const latencyPill = $('latency-pill');
const textForm = $<HTMLFormElement>('text-form');
const textInput = $<HTMLInputElement>('text-input');
const micBtn = $<HTMLButtonElement>('mic-btn');
const pttBtn = $<HTMLButtonElement>('ptt-btn');
const interruptBtn = $<HTMLButtonElement>('interrupt-btn');
const micStatusEl = $('mic-status');

let ws: WebSocket | null = null;
let audioCtx: AudioContext | null = null;
let currentEpoch = 1;
let isAgentBusy = false;
let currentAgentEl: HTMLDivElement | null = null;
let voiceMode: VoiceMode = (lobbyModeSelect.value as VoiceMode) || 'live';

// Realtime (Gemini Live) streamed audio
let playbackNode: AudioWorkletNode | null = null;
let livePlaying = false;
let liveAudioActive = false;
/** performance.now() when the user last stopped speaking (local VAD); 0 once reported. */
let lastSpeechEndAt = 0;

/** Client-side voice-to-voice latency: user stopped speaking -> agent audio starts playing. */
function reportAgentAudioStart(epoch: number, clipId: number) {
  sendJson({ type: 'playback_started', epoch, clipId });
  if (lastSpeechEndAt > 0) {
    const voiceToVoiceMs = Math.round(performance.now() - lastSpeechEndAt);
    lastSpeechEndAt = 0;
    if (voiceToVoiceMs < 120_000) sendJson({ type: 'latency_report', epoch, voiceToVoiceMs });
  }
}

// ---------------------------------------------------------------------------------------------
// Speech playback: one FIFO of clips per epoch, with exact "what was heard" accounting
// ---------------------------------------------------------------------------------------------

interface Clip {
  clipId: number;
  epoch: number;
  text: string;
  kind: 'wav' | 'browser';
  wav?: ArrayBuffer;
}

const clipTexts = new Map<number, string>();
const clipQueue: Clip[] = [];
let playingClip: Clip | null = null;
let activeSource: AudioBufferSourceNode | null = null;
let clipStartCtxTime = 0;
let clipDurationSec = 0;
let browserCharIdx = 0;
/** Text of clips that finished playing during the current agent turn. */
let heardThisTurn: string[] = [];

function isAgentSpeaking(): boolean {
  return playingClip !== null || clipQueue.length > 0 || livePlaying || liveAudioActive;
}

function sendJson(msg: Record<string, unknown>) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function setOrbLevel(rms: number, speaking: boolean) {
  voiceOrb.style.setProperty('--orb-scale', (1 + Math.min(0.42, rms * 2.8)).toFixed(3));
  voiceOrb.classList.toggle('speaking', speaking);
}

function partialOfPlaying(): string {
  if (!playingClip) return '';
  if (playingClip.kind === 'browser') return playingClip.text.slice(0, browserCharIdx).trim();
  if (!audioCtx || clipDurationSec <= 0) return '';
  const ratio = Math.min(1, Math.max(0, (audioCtx.currentTime - clipStartCtxTime) / clipDurationSec));
  const words = playingClip.text.split(/\s+/);
  return words.slice(0, Math.round(words.length * ratio)).join(' ');
}

/** What the user actually heard of the agent's current turn before cutting in. */
function estimateSpokenSoFar(): string {
  return [...heardThisTurn, partialOfPlaying()].filter(Boolean).join(' ').trim();
}

function stopPlayback() {
  clipQueue.length = 0;
  if (activeSource) {
    try {
      activeSource.stop();
    } catch {}
    activeSource = null;
  }
  window.speechSynthesis?.cancel();
  playingClip = null;
  playbackNode?.port.postMessage({ type: 'flush' });
  livePlaying = false;
  liveAudioActive = false;
  setOrbLevel(0, false);
}

function markCurrentAgentInterrupted() {
  if (!currentAgentEl || currentAgentEl.querySelector('.int-tag')) return;
  currentAgentEl.classList.add('interrupted');
  const tag = document.createElement('span');
  tag.className = 'int-tag';
  tag.textContent = 'INTERRUPTED';
  currentAgentEl.appendChild(tag);
}

function enqueueClip(clip: Clip) {
  if (clip.epoch < currentEpoch) return;
  clipQueue.push(clip);
  if (!playingClip) void playNext();
}

function finishClip(clip: Clip) {
  if (playingClip !== clip) return;
  heardThisTurn.push(clip.text);
  playingClip = null;
  activeSource = null;
  setOrbLevel(0, false);
  void playNext();
}

async function playNext() {
  const clip = clipQueue.shift();
  if (!clip) return;
  if (clip.epoch < currentEpoch) return playNext();
  playingClip = clip;
  reportAgentAudioStart(clip.epoch, clip.clipId);

  if (clip.kind === 'browser') {
    if (!window.speechSynthesis || ttsSelect.value === 'none') return finishClip(clip);
    const utter = new SpeechSynthesisUtterance(clip.text);
    utter.lang = 'en-US';
    utter.rate = 1.03;
    browserCharIdx = 0;
    setOrbLevel(0.14, true);
    utter.onboundary = (ev) => {
      if (typeof ev.charIndex === 'number') browserCharIdx = ev.charIndex;
    };
    utter.onend = () => finishClip(clip);
    utter.onerror = () => finishClip(clip);
    window.speechSynthesis.speak(utter);
    return;
  }

  try {
    await initAudioContext();
    const audioBuffer = await audioCtx!.decodeAudioData(clip.wav!.slice(0));
    if (playingClip !== clip) return;
    const src = audioCtx!.createBufferSource();
    src.buffer = audioBuffer;
    const analyser = audioCtx!.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    analyser.connect(audioCtx!.destination);
    activeSource = src;
    clipDurationSec = audioBuffer.duration;
    clipStartCtxTime = audioCtx!.currentTime;

    const data = new Uint8Array(analyser.frequencyBinCount);
    const pump = () => {
      if (activeSource !== src) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      setOrbLevel(Math.sqrt(sum / data.length), true);
      requestAnimationFrame(pump);
    };
    requestAnimationFrame(pump);
    src.onended = () => finishClip(clip);
    src.start(0);
  } catch (err) {
    console.warn('WAV decode failed; using browser speech for this clip', err);
    playingClip = null;
    clipQueue.unshift({ ...clip, kind: 'browser' });
    void playNext();
  }
}

function triggerBargeIn(reason: string) {
  const spoken = estimateSpokenSoFar();
  if (isAgentSpeaking() || isAgentBusy) markCurrentAgentInterrupted();
  stopPlayback();
  sendJson({ type: 'interrupt', spokenSoFar: spoken, reason });
}

async function initAudioContext() {
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  if (!playbackNode) {
    await audioCtx.audioWorklet.addModule('/worklets/playback-processor.js');
    playbackNode = new AudioWorkletNode(audioCtx, 'playback-processor');
    playbackNode.connect(audioCtx.destination);
    playbackNode.port.onmessage = (e) => {
      if (e.data?.type === 'state') {
        livePlaying = e.data.playing;
        if (!livePlaying) {
          liveAudioActive = false;
          setOrbLevel(0, false);
        }
      } else if (e.data?.type === 'level') {
        setOrbLevel(e.data.rms, true);
      }
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Transcript / inspector rendering
// ---------------------------------------------------------------------------------------------

function appendMessage(role: 'user' | 'agent' | 'system', text: string): HTMLDivElement {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.textContent = text;
  transcriptFeed.appendChild(div);
  transcriptFeed.scrollTop = transcriptFeed.scrollHeight;
  return div;
}

function appendToolChip(tool: string, status: string, note?: string, latencyMs?: number) {
  const chip = document.createElement('div');
  chip.className = `tool-chip ${status}`;
  chip.textContent = `${tool} [${status}]${latencyMs !== undefined ? ` (${latencyMs}ms)` : ''}${note ? ` · ${note}` : ''}`;
  transcriptFeed.appendChild(chip);
  transcriptFeed.scrollTop = transcriptFeed.scrollHeight;
}

let pendingUserEl: HTMLDivElement | null = null;
let lastUserEl: HTMLDivElement | null = null;
let liveAgentEl: HTMLDivElement | null = null;

function renderTranscript(msg: any) {
  if (msg.role === 'user') {
    if (!msg.final) {
      if (!pendingUserEl) {
        pendingUserEl = appendMessage('user', '');
        pendingUserEl.classList.add('pending');
      }
      pendingUserEl.textContent = msg.text;
      return;
    }
    heardThisTurn = [];
    if (pendingUserEl) {
      pendingUserEl.textContent = msg.text;
      pendingUserEl.classList.remove('pending');
      lastUserEl = pendingUserEl;
      pendingUserEl = null;
    } else if (msg.replaceLast && lastUserEl) {
      lastUserEl.textContent = msg.text;
    } else {
      lastUserEl = appendMessage('user', msg.text);
    }
    return;
  }
  if (msg.role === 'agent') {
    if (!msg.final) {
      if (!liveAgentEl) liveAgentEl = appendMessage('agent', '');
      liveAgentEl.textContent += msg.text;
      transcriptFeed.scrollTop = transcriptFeed.scrollHeight;
      return;
    }
    lastAgentText = msg.text;
    if (liveAgentEl) {
      liveAgentEl.textContent = msg.text;
      currentAgentEl = liveAgentEl;
      liveAgentEl = null;
    } else {
      currentAgentEl = appendMessage('agent', msg.text);
    }
  }
}

function applyMode(mode: VoiceMode) {
  voiceMode = mode;
  modeSelect.value = mode;
  ttsSelect.disabled = mode === 'live';
  ttsSelect.title = mode === 'live' ? 'Realtime mode speaks with the model\'s native voice' : 'Voice output engine';
  if (micContinuous) {
    if (mode === 'live') stopSpeechRecognition();
    else startSpeechRecognition();
    updateMicStatus();
  }
}

function renderSnapshot(snap: any) {
  crmUrlEl.textContent = snap.url || '';
  routeTag.textContent = snap.route || 'loading';
  const entries = Object.entries(snap.fields || {}) as Array<[string, string]>;
  domFieldsEl.replaceChildren(
    ...entries
      .filter(([k, v]) => v.trim().length > 0 || ['firstName', 'lastName', 'email', 'phone', 'account'].includes(k))
      .map(([k, v]) => {
        const row = document.createElement('div');
        row.className = 'dom-field';
        row.title = `${k}: ${v}`;
        const label = document.createElement('b');
        label.textContent = `${k}:`;
        row.append(label, ` ${v || '—'}`);
        return row;
      })
  );
  if (snap.savedRecord?.id) {
    confirmLockPill.textContent = `SAVED #${snap.savedRecord.id}`;
    confirmLockPill.className = 'lock-pill locked';
  }
}

function renderTrace(entry: any) {
  const row = document.createElement('div');
  row.textContent = `[${entry.kind}] ${entry.name}: ${String(entry.detail).slice(0, 72)}`;
  traceListEl.prepend(row);
  while (traceListEl.children.length > 14) traceListEl.lastElementChild?.remove();
}

function renderTurnMetrics(msg: any) {
  const s = msg.stages || {};
  const heard = s.playbackStartMs ?? s.firstAudioSentMs;
  const parts = [
    s.firstAgentTextMs !== undefined ? `text ${s.firstAgentTextMs}ms` : null,
    heard !== undefined ? `voice ${heard}ms` : null,
    `${msg.toolCalls} tools`,
  ].filter(Boolean);
  latencyPill.textContent = parts.join(' · ');
  latencyPill.title = JSON.stringify(s);
}

// Latest-frame-only JPEG renderer: never builds a backlog when frames arrive faster than paint.
let pendingJpeg: Uint8Array | null = null;
let renderingFrame = false;
async function pumpJpegRender() {
  if (renderingFrame || !pendingJpeg) return;
  renderingFrame = true;
  try {
    while (pendingJpeg) {
      const next = pendingJpeg;
      pendingJpeg = null;
      canvasLoading.classList.add('hidden');
      const bitmap = await createImageBitmap(new Blob([next.slice().buffer], { type: 'image/jpeg' }));
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
    }
  } finally {
    renderingFrame = false;
  }
}

// ---------------------------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------------------------

function handleBinary(bytes: Uint8Array) {
  if (bytes.length < 2) return;
  if (bytes[0] === BINARY_FRAME.SCREENCAST_JPEG) {
    pendingJpeg = bytes.subarray(1);
    void pumpJpegRender();
  } else if (bytes[0] === BINARY_FRAME.PCM_24K_OUT && bytes.length > PCM_HEADER_BYTES) {
    const epoch = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1, false);
    if (epoch < currentEpoch || ttsSelect.value === 'none' && voiceMode !== 'live') return;
    if (!liveAudioActive) {
      liveAudioActive = true;
      reportAgentAudioStart(epoch, 0);
    }
    const pcm = bytes.slice(PCM_HEADER_BYTES).buffer;
    playbackNode?.port.postMessage({ type: 'pcm', buffer: pcm, inputRate: 24000 }, [pcm]);
  } else if (bytes[0] === BINARY_FRAME.WAV_TTS_OUT && bytes.length > WAV_HEADER_BYTES) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const epoch = view.getUint32(1, false);
    const clipId = view.getUint32(5, false);
    const wav = bytes.slice(WAV_HEADER_BYTES).buffer;
    enqueueClip({ clipId, epoch, text: clipTexts.get(clipId) ?? '', kind: 'wav', wav });
    clipTexts.delete(clipId);
  }
}

function handleEvent(msg: any) {
  switch (msg.type) {
    case 'session.ready': {
      ttsSelect.value = lobbyTtsSelect.value;
      sendJson({ type: 'set_tts', tts: ttsSelect.value });
      const liveOption = modeSelect.querySelector<HTMLOptionElement>('option[value="live"]');
      if (liveOption) liveOption.disabled = !msg.liveAvailable;
      applyMode(msg.mode);
      const wanted = lobbyModeSelect.value as VoiceMode;
      if (wanted !== msg.mode && (wanted !== 'live' || msg.liveAvailable)) sendJson({ type: 'set_mode', mode: wanted });
      break;
    }

    case 'mode.changed':
      applyMode(msg.mode);
      appendMessage(
        'system',
        msg.reason ?? (msg.mode === 'live' ? 'Realtime voice on (Gemini Live, full-duplex).' : 'Turn-based voice on.')
      );
      break;

    case 'state.changed':
      if (msg.epoch > currentEpoch) stopPlayback();
      currentEpoch = msg.epoch;
      statusBadge.textContent = msg.statusLabel || msg.phase;
      isAgentBusy =
        ['NAVIGATING', 'FILLING', 'SAVING'].includes(msg.phase) || /Thinking|Processing|Saving/i.test(msg.statusLabel || '');
      if (msg.phase !== 'VERIFIED') {
        if (msg.confirmedHash) {
          confirmLockPill.textContent = `CONFIRMED (${msg.confirmedHash.slice(0, 6)})`;
          confirmLockPill.className = 'lock-pill locked';
        } else if (msg.awaitingSaveAnswer) {
          confirmLockPill.textContent = 'AWAITING YOUR YES';
          confirmLockPill.className = 'lock-pill pending';
        } else {
          confirmLockPill.textContent = 'UNCONFIRMED';
          confirmLockPill.className = 'lock-pill unlocked';
        }
      }
      break;

    case 'dom.snapshot':
      renderSnapshot(msg.snapshot);
      break;

    case 'transcript':
      renderTranscript(msg);
      break;

    case 'voice.clip':
      clipTexts.set(msg.clipId, msg.text);
      break;

    case 'voice.speak':
      enqueueClip({ clipId: msg.clipId, epoch: msg.epoch, text: msg.text, kind: 'browser' });
      break;

    case 'voice.interrupted':
      currentEpoch = msg.epoch;
      isAgentBusy = false;
      if (liveAgentEl) {
        currentAgentEl = liveAgentEl;
        liveAgentEl = null;
        markCurrentAgentInterrupted();
      }
      stopPlayback();
      appendMessage(
        'system',
        msg.droppedActions?.length
          ? `Interrupted · cancelled before running: ${msg.droppedActions.join(', ')}`
          : 'Interrupted · Cedric stopped and re-read the screen'
      );
      break;

    case 'tool.event':
      if (msg.status === 'running') {
        isAgentBusy = true;
        statusBadge.textContent = `Running ${msg.tool}...`;
      } else {
        appendToolChip(msg.tool, msg.status, msg.note, msg.latencyMs);
      }
      break;

    case 'input.blocked':
      micStatusEl.textContent = msg.reason;
      canvas.classList.add('input-blocked');
      setTimeout(() => canvas.classList.remove('input-blocked'), 600);
      break;

    case 'turn.metrics':
      renderTurnMetrics(msg);
      break;

    case 'tts.changed':
      ttsSelect.value = msg.tts;
      break;

    case 'trace.entry':
      renderTrace(msg.entry);
      break;

    case 'error':
      appendMessage('system', `Error: ${msg.message}`);
      break;
  }
}

function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) handleBinary(new Uint8Array(event.data));
    else handleEvent(JSON.parse(event.data));
  };
  ws.onclose = () => {
    statusBadge.textContent = 'Disconnected';
    isAgentBusy = false;
    stopPlayback();
    appendMessage('system', 'Session ended. Click Reset to start a new one.');
  };
}

// ---------------------------------------------------------------------------------------------
// Microphone: browser SpeechRecognition for words, energy VAD for barge-in
// ---------------------------------------------------------------------------------------------

let micContinuous = false;
let pttActive = false;
let recognition: any = null;
let captureNode: AudioWorkletNode | null = null;
let fallbackChunks: Int16Array[] = [];
let speechMs = 0;
let quietMs = 0;
let utteranceActive = false;
let lastAgentText = '';
let inSpeech = false;

/** Ignores interim recognition results that are just the agent's own voice leaking into the mic. */
function isLikelyEcho(candidate: string): boolean {
  if (!isAgentSpeaking()) return false;
  const a = candidate.toLowerCase().trim();
  const spoken = [lastAgentText, playingClip?.text ?? ''].join(' ').toLowerCase();
  return a.length >= 6 && spoken.includes(a);
}

function encodeWav16k(chunks: Int16Array[]): string {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const buffer = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, total * 2, true);
  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++, offset += 2) view.setInt16(offset, c[i], true);
  }
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function flushFallbackUtterance() {
  if (fallbackChunks.length === 0) return;
  sendJson({ type: 'audio_utterance', mimeType: 'audio/wav', dataBase64: encodeWav16k(fallbackChunks.splice(0)) });
}

async function ensureCaptureWorklet() {
  if (captureNode) return;
  await initAudioContext();
  const micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  await audioCtx!.audioWorklet.addModule('/worklets/capture-processor.js');
  const source = audioCtx!.createMediaStreamSource(micStream);
  captureNode = new AudioWorkletNode(audioCtx!, 'capture-processor');
  source.connect(captureNode);

  captureNode.port.onmessage = (event) => {
    if (!micContinuous && !pttActive) return;
    const { rms = 0, frames = 0, pcm } = event.data as { rms: number; frames: number; pcm?: ArrayBuffer };
    if (pcm) {
      if (voiceMode === 'live') {
        // Realtime: stream every frame; the model's own VAD decides turns and barge-in.
        if (ws?.readyState === WebSocket.OPEN) {
          const frame = new Uint8Array(1 + pcm.byteLength);
          frame[0] = BINARY_FRAME.PCM_16K_IN;
          frame.set(new Uint8Array(pcm), 1);
          ws.send(frame);
        }
      } else if (!recognition && (utteranceActive || pttActive)) {
        fallbackChunks.push(new Int16Array(pcm));
      }
      return;
    }
    if (frames === 0) return;
    const quantumMs = (frames / audioCtx!.sampleRate) * 1000;
    const threshold = isAgentSpeaking() ? RMS_THRESHOLD_AGENT_SPEAKING : RMS_THRESHOLD_IDLE;

    if (rms > threshold) {
      speechMs += quantumMs;
      quietMs = 0;
      if (!recognition) utteranceActive = true;
    } else {
      quietMs += quantumMs;
      if (quietMs > VAD_HANGOVER_MS) speechMs = 0;
      if (!recognition && utteranceActive && quietMs > UTTERANCE_END_SILENCE_MS) {
        utteranceActive = false;
        if (!pttActive) flushFallbackUtterance();
      }
    }

    // End-of-speech timestamp, used to measure voice-to-voice latency on the client.
    if (speechMs >= SPEECH_MIN_MS) inSpeech = true;
    if (inSpeech && quietMs >= SPEECH_END_QUIET_MS) {
      inSpeech = false;
      lastSpeechEndAt = performance.now() - quietMs;
    }

    // Turn-based mode barges in locally; realtime mode leaves it to the model's VAD.
    if (voiceMode === 'hybrid' && (isAgentSpeaking() || isAgentBusy) && speechMs >= BARGE_IN_MIN_SPEECH_MS) {
      speechMs = 0;
      triggerBargeIn('mic_vad');
    }
  };
}

function startSpeechRecognition(): boolean {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) return false;
  if (recognition) return true;

  recognition = new SpeechRec();
  recognition.lang = 'en-US';
  recognition.continuous = true;
  recognition.interimResults = true;

  recognition.onresult = (event: any) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      const txt = (res[0]?.transcript || '').trim();
      if (!txt) continue;
      if (res.isFinal) {
        if (isLikelyEcho(txt)) continue;
        micStatusEl.textContent = 'Listening...';
        sendJson({ type: 'text', text: txt });
      } else {
        interim += `${txt} `;
      }
    }
    const cleanInterim = interim.trim();
    if (cleanInterim && !isLikelyEcho(cleanInterim)) {
      micStatusEl.textContent = `Hearing: "${cleanInterim}"`;
      if ((isAgentSpeaking() || isAgentBusy) && cleanInterim.split(/\s+/).length >= 2) {
        triggerBargeIn('speech_interim');
      }
    }
  };
  recognition.onerror = (ev: any) => {
    if (ev.error === 'not-allowed') {
      micStatusEl.textContent = 'Microphone permission denied (use the text bar)';
      micContinuous = false;
      updateMicUi();
    }
  };
  recognition.onend = () => {
    if (micContinuous || pttActive) {
      try {
        recognition.start();
      } catch {}
    }
  };
  try {
    recognition.start();
    return true;
  } catch {
    recognition = null;
    return false;
  }
}

function stopSpeechRecognition() {
  if (!recognition) return;
  try {
    recognition.onend = null;
    recognition.stop();
  } catch {}
  recognition = null;
}

function updateMicUi() {
  micBtn.classList.toggle('on', micContinuous);
  micBtn.classList.toggle('off', !micContinuous);
  micBtn.textContent = micContinuous ? 'Mic: Hands-Free ON' : 'Mic: Off';
  if (!micContinuous && !pttActive) micStatusEl.textContent = 'Mic idle · Hands-Free, Hold to Talk, or type below';
}

function updateMicStatus() {
  if (!micContinuous) return;
  micStatusEl.textContent =
    voiceMode === 'live'
      ? 'Listening · realtime (Gemini Live). Just talk; interrupt any time.'
      : recognition
        ? 'Listening · turn-based (browser speech recognition + voice barge-in)'
        : 'Listening · turn-based (server transcription + voice barge-in)';
}

async function enableMic() {
  try {
    await ensureCaptureWorklet();
    if (voiceMode === 'hybrid') startSpeechRecognition();
    micContinuous = true;
    updateMicUi();
    updateMicStatus();
  } catch (err) {
    micStatusEl.textContent = `Mic error: ${(err as Error).message}`;
    micContinuous = false;
    updateMicUi();
  }
}

// ---------------------------------------------------------------------------------------------
// Canvas input forwarding
// ---------------------------------------------------------------------------------------------

function canvasCoords(ev: MouseEvent) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.round(((ev.clientX - rect.left) * canvas.width) / rect.width),
    y: Math.round(((ev.clientY - rect.top) * canvas.height) / rect.height),
  };
}

const FORWARDED_KEYS = new Set(['Backspace', 'Delete', 'Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

canvas.addEventListener('mousedown', (ev) => {
  canvas.focus();
  sendJson({ type: 'mouse', action: 'down', ...canvasCoords(ev), button: ev.button === 2 ? 'right' : 'left' });
});
canvas.addEventListener('mouseup', (ev) => {
  sendJson({ type: 'mouse', action: 'up', ...canvasCoords(ev), button: ev.button === 2 ? 'right' : 'left' });
});
canvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault();
    sendJson({ type: 'wheel', deltaX: ev.deltaX, deltaY: ev.deltaY });
  },
  { passive: false }
);
canvas.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key.length === 1 || FORWARDED_KEYS.has(ev.key)) {
    ev.preventDefault();
    sendJson({ type: 'key', action: 'down', key: ev.key, ...(ev.key.length === 1 ? { text: ev.key } : {}) });
  }
});
canvas.addEventListener('keyup', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key.length === 1 || FORWARDED_KEYS.has(ev.key)) sendJson({ type: 'key', action: 'up', key: ev.key });
});

// ---------------------------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------------------------

function sendUserText(text: string, reason: string) {
  if (voiceMode === 'live') {
    // The server interrupts a live generation itself; just stop local playback right away.
    if (isAgentSpeaking()) stopPlayback();
  } else if (isAgentSpeaking() || isAgentBusy) {
    triggerBargeIn(reason);
  }
  lastSpeechEndAt = performance.now();
  sendJson({ type: 'text', text });
}

startBtn.addEventListener('click', async () => {
  await initAudioContext();
  lobbyEl.classList.remove('active');
  roomEl.classList.add('active');
  connectWebSocket();
});

modeSelect.addEventListener('change', () => {
  sendJson({ type: 'set_mode', mode: modeSelect.value });
});

ttsSelect.addEventListener('change', () => {
  stopPlayback();
  sendJson({ type: 'set_tts', tts: ttsSelect.value });
});

resetBtn.addEventListener('click', () => {
  stopPlayback();
  transcriptFeed.replaceChildren();
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connectWebSocket();
    return;
  }
  sendJson({ type: 'reset' });
});

textForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = textInput.value.trim();
  if (!text) return;
  textInput.value = '';
  sendUserText(text, 'text_submit');
});

document.querySelectorAll<HTMLButtonElement>('.chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.prompt) sendUserText(btn.dataset.prompt, 'quick_chip');
  });
});

micBtn.addEventListener('click', async () => {
  if (micContinuous) {
    micContinuous = false;
    stopSpeechRecognition();
    if (voiceMode === 'live') sendJson({ type: 'audio_stream_end' });
    updateMicUi();
  } else {
    await enableMic();
  }
});

pttBtn.addEventListener('pointerdown', async () => {
  pttActive = true;
  pttBtn.classList.add('active');
  if (voiceMode === 'hybrid' && (isAgentSpeaking() || isAgentBusy)) triggerBargeIn('ptt_start');
  await ensureCaptureWorklet();
  fallbackChunks = [];
  if (!micContinuous && voiceMode === 'hybrid') startSpeechRecognition();
  micStatusEl.textContent = 'Push-to-talk active — release to send';
});

const releasePtt = () => {
  if (!pttActive) return;
  pttActive = false;
  pttBtn.classList.remove('active');
  if (!micContinuous) {
    if (voiceMode === 'live') {
      sendJson({ type: 'audio_stream_end' });
    } else {
      setTimeout(() => stopSpeechRecognition(), 400);
      if (!recognition) flushFallbackUtterance();
    }
    updateMicUi();
  }
};
pttBtn.addEventListener('pointerup', releasePtt);
pttBtn.addEventListener('pointerleave', releasePtt);

interruptBtn.addEventListener('click', () => triggerBargeIn('stop_button'));
