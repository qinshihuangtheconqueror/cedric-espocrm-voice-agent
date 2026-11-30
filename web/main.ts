export {};

declare global {
  interface Window {
    SpeechRecognition?: any;
    webkitSpeechRecognition?: any;
  }
}

const BINARY_FRAME = {
  SCREENCAST_JPEG: 0x01,
  PCM_24K_OUT: 0x02,
  PCM_16K_IN: 0x03,
  WAV_TTS_OUT: 0x04,
} as const;

const lobbyEl = document.getElementById('lobby')!;
const roomEl = document.getElementById('room')!;
const startBtn = document.getElementById('start-btn') as HTMLButtonElement;
const lobbyTtsSelect = document.getElementById('lobby-tts-select') as HTMLSelectElement;
const ttsSelect = document.getElementById('tts-select') as HTMLSelectElement;
const resetBtn = document.getElementById('reset-btn') as HTMLButtonElement;
const canvas = document.getElementById('crm-canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const canvasLoading = document.getElementById('canvas-loading')!;
const routeTag = document.getElementById('route-tag')!;
const crmUrlEl = document.getElementById('crm-url')!;
const voiceOrb = document.getElementById('voice-orb')!;
const statusBadge = document.getElementById('status-badge')!;
const transcriptFeed = document.getElementById('transcript-feed')!;
const domFieldsEl = document.getElementById('dom-fields')!;
const traceListEl = document.getElementById('trace-list')!;
const confirmLockPill = document.getElementById('confirm-lock-pill')!;
const textForm = document.getElementById('text-form') as HTMLFormElement;
const textInput = document.getElementById('text-input') as HTMLInputElement;
const micBtn = document.getElementById('mic-btn') as HTMLButtonElement;
const pttBtn = document.getElementById('ptt-btn') as HTMLButtonElement;
const interruptBtn = document.getElementById('interrupt-btn') as HTMLButtonElement;
const micStatusEl = document.getElementById('mic-status')!;

let ws: WebSocket | null = null;
let audioCtx: AudioContext | null = null;
let playbackNode: AudioWorkletNode | null = null;
let activeWavSource: AudioBufferSourceNode | null = null;
let currentEpoch = 1;
let isAgentSpeaking = false;
let isAgentBusy = false;
let currentAgentEl: HTMLDivElement | null = null;
let currentAgentText = '';
let speechStartTimestamp = 0;

// Accurate spokenSoFar tracking (P1-19)
let wavStartCtxTime = 0;
let wavDurationSec = 0;
let browserSpokenCharIdx = 0;
let activeSpeechKind: 'none' | 'wav' | 'browser' = 'none';

// Latest-frame-only JPEG renderer (P1-23)
let pendingJpegBytes: Uint8Array | null = null;
let renderingFrame = false;

// Mic / SpeechRecognition state
let micContinuous = false;
let pttActive = false;
let recognition: any = null;
let micStream: MediaStream | null = null;
let captureNode: AudioWorkletNode | null = null;
let pcmFallbackChunks: Int16Array[] = [];
let vadSpeaking = false;
let vadSilenceTimer: number | null = null;
let vadConsecutiveHotFrames = 0;

function sendJson(msg: Record<string, unknown>) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function setOrbLevel(rms: number, speaking: boolean) {
  const scale = 1 + Math.min(0.42, rms * 2.8);
  voiceOrb.style.setProperty('--orb-scale', scale.toFixed(3));
  voiceOrb.classList.toggle('speaking', speaking);
}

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
  const timeStr = latencyMs !== undefined ? ` (${latencyMs}ms)` : '';
  const noteStr = note ? ` · ${note}` : '';
  chip.textContent = `${tool} [${status}]${timeStr}${noteStr}`;
  transcriptFeed.appendChild(chip);
  transcriptFeed.scrollTop = transcriptFeed.scrollHeight;
}

function estimateSpokenSoFar(): string {
  if (!currentAgentText) return '';
  if (activeSpeechKind === 'browser' && browserSpokenCharIdx > 0) {
    return currentAgentText.slice(0, browserSpokenCharIdx).trim();
  }
  if (activeSpeechKind === 'wav' && audioCtx && wavDurationSec > 0) {
    const elapsed = Math.max(0, audioCtx.currentTime - wavStartCtxTime);
    const ratio = Math.min(1, elapsed / wavDurationSec);
    const words = currentAgentText.split(/\s+/);
    const count = Math.max(1, Math.round(words.length * ratio));
    return words.slice(0, count).join(' ');
  }
  return isAgentSpeaking ? currentAgentText.slice(0, 60) : currentAgentText;
}

function stopLocalPlayback(markInterrupted: boolean) {
  if (activeWavSource) {
    try {
      activeWavSource.stop();
    } catch {}
    activeWavSource = null;
  }
  playbackNode?.port.postMessage({ type: 'flush' });
  window.speechSynthesis?.cancel();

  if (markInterrupted && (isAgentSpeaking || isAgentBusy) && currentAgentEl) {
    currentAgentEl.classList.add('interrupted');
    if (!currentAgentEl.querySelector('.int-tag')) {
      const tag = document.createElement('span');
      tag.className = 'int-tag';
      tag.textContent = 'INTERRUPTED';
      currentAgentEl.appendChild(tag);
    }
  }

  isAgentSpeaking = false;
  activeSpeechKind = 'none';
  setOrbLevel(0, false);
}

function triggerBargeIn(reason: string) {
  const spoken = estimateSpokenSoFar();
  stopLocalPlayback(true);
  sendJson({
    type: 'interrupt',
    spokenSoFar: spoken,
    reason,
  });
}

async function initAudioContext() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    return;
  }
  audioCtx = new AudioContext();
  try {
    await audioCtx.audioWorklet.addModule('/worklets/playback-processor.js');
    playbackNode = new AudioWorkletNode(audioCtx, 'playback-processor');
    playbackNode.connect(audioCtx.destination);
    playbackNode.port.onmessage = (e) => {
      if (e.data?.type === 'level') setOrbLevel(e.data.rms, e.data.rms > 0.01);
    };
  } catch (err) {
    console.warn('Playback worklet unavailable:', err);
  }
}

async function playWavBytes(wavBytes: Uint8Array, epoch: number) {
  if (epoch < currentEpoch) return;
  await initAudioContext();
  if (!audioCtx) return;

  stopLocalPlayback(false);
  isAgentSpeaking = true;
  activeSpeechKind = 'wav';
  speechStartTimestamp = performance.now();
  setOrbLevel(0.16, true);

  try {
    const copy = wavBytes.slice().buffer;
    const audioBuffer = await audioCtx.decodeAudioData(copy);
    if (epoch < currentEpoch) {
      isAgentSpeaking = false;
      activeSpeechKind = 'none';
      setOrbLevel(0, false);
      return;
    }

    const src = audioCtx.createBufferSource();
    src.buffer = audioBuffer;
    wavDurationSec = audioBuffer.duration;
    wavStartCtxTime = audioCtx.currentTime;

    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    analyser.connect(audioCtx.destination);
    activeWavSource = src;

    const data = new Uint8Array(analyser.frequencyBinCount);
    const pump = () => {
      if (activeWavSource !== src) return;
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

    src.onended = () => {
      if (activeWavSource === src) {
        activeWavSource = null;
        isAgentSpeaking = false;
        activeSpeechKind = 'none';
        setOrbLevel(0, false);
      }
    };
    src.start(0);
  } catch (err) {
    console.warn('Failed to decode WAV audio, using browser speech fallback:', err);
    isAgentSpeaking = false;
    activeSpeechKind = 'none';
    setOrbLevel(0, false);
    if (currentAgentText) speakViaBrowser(currentAgentText, epoch);
  }
}

function speakViaBrowser(text: string, epoch: number) {
  if (epoch < currentEpoch || !window.speechSynthesis || ttsSelect.value === 'none') return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = 'en-US';
  utter.rate = 1.03;
  isAgentSpeaking = true;
  activeSpeechKind = 'browser';
  browserSpokenCharIdx = 0;
  speechStartTimestamp = performance.now();
  setOrbLevel(0.14, true);

  utter.onboundary = (ev) => {
    if (typeof ev.charIndex === 'number') {
      browserSpokenCharIdx = ev.charIndex;
    }
  };
  utter.onend = () => {
    isAgentSpeaking = false;
    activeSpeechKind = 'none';
    setOrbLevel(0, false);
  };
  utter.onerror = () => {
    isAgentSpeaking = false;
    activeSpeechKind = 'none';
    setOrbLevel(0, false);
  };
  window.speechSynthesis.speak(utter);
}

// Echo filter: only guard interim transcripts while speaking or within 500ms of playback start (P1-20)
function isLikelyInterimEcho(candidate: string): boolean {
  if (!isAgentSpeaking || !currentAgentText) return false;
  if (performance.now() - speechStartTimestamp < 450) return true;
  const a = candidate.toLowerCase().trim();
  const b = currentAgentText.toLowerCase();
  return a.length >= 10 && b.includes(a);
}

function encodeWav16k(chunks: Int16Array[]): string {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const dataBytes = totalLen * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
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
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(offset, c[i], true);
      offset += 2;
    }
  }
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function ensureCaptureWorklet() {
  if (captureNode) return;
  await initAudioContext();
  if (!audioCtx) return;

  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  await audioCtx.audioWorklet.addModule('/worklets/capture-processor.js');
  const source = audioCtx.createMediaStreamSource(micStream);
  captureNode = new AudioWorkletNode(audioCtx, 'capture-processor');
  source.connect(captureNode);

  captureNode.port.onmessage = (event) => {
    const active = micContinuous || pttActive;
    if (!active) return;

    const rms = event.data.rms ?? 0;
    const pcmBuf: ArrayBuffer | undefined = event.data.pcm;

    // Sustained energy barge-in (higher threshold while agent is speaking to resist speaker bleed)
    const threshold = isAgentSpeaking ? 0.068 : 0.022;
    if (rms > threshold) {
      vadConsecutiveHotFrames += 1;
      if ((isAgentSpeaking || isAgentBusy) && vadConsecutiveHotFrames >= 6) {
        vadConsecutiveHotFrames = 0;
        triggerBargeIn('mic_rms_vad');
      }
      if (!recognition) {
        vadSpeaking = true;
        if (vadSilenceTimer) {
          window.clearTimeout(vadSilenceTimer);
          vadSilenceTimer = null;
        }
      }
    } else {
      vadConsecutiveHotFrames = 0;
      if (!recognition && vadSpeaking && !vadSilenceTimer) {
        vadSilenceTimer = window.setTimeout(() => {
          vadSpeaking = false;
          vadSilenceTimer = null;
          if (pcmFallbackChunks.length > 0) {
            const b64 = encodeWav16k(pcmFallbackChunks.splice(0));
            sendJson({
              type: 'audio_utterance',
              mimeType: 'audio/wav',
              dataBase64: b64,
            });
          }
        }, 700);
      }
    }

    if (!recognition && pcmBuf && (vadSpeaking || pttActive)) {
      pcmFallbackChunks.push(new Int16Array(pcmBuf));
    }
  };
}

function startSpeechRecognition() {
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
        micStatusEl.textContent = 'Mic listening...';
        if (isAgentSpeaking || isAgentBusy) triggerBargeIn('speech_final');
        sendJson({ type: 'text', text: txt });
      } else {
        interim += txt + ' ';
      }
    }

    const cleanInterim = interim.trim();
    if (cleanInterim && !isLikelyInterimEcho(cleanInterim)) {
      micStatusEl.textContent = `Hearing: "${cleanInterim}"`;
      if ((isAgentSpeaking || isAgentBusy) && cleanInterim.split(/\s+/).length >= 2) {
        triggerBargeIn('speech_interim');
      }
    }
  };

  recognition.onerror = (ev: any) => {
    if (ev.error === 'not-allowed') {
      micStatusEl.textContent = 'Microphone permission denied (use text bar)';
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
  if (!micContinuous && !pttActive) {
    micStatusEl.textContent = 'Mic idle · Click Hands-Free, Hold to Talk, or type below';
  }
}

async function enableMic(continuous: boolean) {
  try {
    await ensureCaptureWorklet();
    const hasSpeechRec = startSpeechRecognition();
    micContinuous = continuous;
    updateMicUi();
    micStatusEl.textContent = hasSpeechRec
      ? 'Listening (SpeechRecognition + VAD Barge-in active)'
      : 'Listening (Audio VAD + Gemini Multimodal Speech)';
  } catch (err) {
    micStatusEl.textContent = `Mic error: ${(err as Error).message}`;
    micContinuous = false;
    updateMicUi();
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function renderSnapshot(snap: any) {
  crmUrlEl.textContent = snap.url || 'https://demo.us.espocrm.com/';
  routeTag.textContent = snap.route || 'loading';

  const entries = Object.entries(snap.fields || {}) as Array<[string, string]>;
  const visible = entries.filter(
    ([k, v]) => v.trim().length > 0 || ['firstName', 'lastName', 'email', 'phone', 'account'].includes(k)
  );
  domFieldsEl.innerHTML = visible
    .map(
      ([k, v]) =>
        `<div class="dom-field" title="${escapeHtml(k)}: ${escapeHtml(v)}"><b>${escapeHtml(k)}:</b> ${v ? escapeHtml(v) : '—'}</div>`
    )
    .join('');

  if (snap.savedRecord?.id) {
    confirmLockPill.textContent = `SAVED #${snap.savedRecord.id}`;
    confirmLockPill.className = 'lock-pill locked';
  }
}

function renderTrace(entry: any) {
  const row = document.createElement('div');
  row.textContent = `[${entry.kind}] ${entry.name}: ${entry.detail.slice(0, 72)}`;
  traceListEl.prepend(row);
  while (traceListEl.children.length > 14) {
    traceListEl.lastElementChild?.remove();
  }
}

async function pumpJpegRender() {
  if (renderingFrame || !pendingJpegBytes) return;
  renderingFrame = true;
  try {
    while (pendingJpegBytes) {
      const next = pendingJpegBytes;
      pendingJpegBytes = null;
      canvasLoading.classList.add('hidden');
      const blob = new Blob([next.slice().buffer], { type: 'image/jpeg' });
      const bitmap = await createImageBitmap(blob);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
    }
  } finally {
    renderingFrame = false;
  }
}

function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.binaryType = 'arraybuffer';

  ws.onmessage = async (event) => {
    if (event.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(event.data);
      if (bytes.length < 2) return;
      const tag = bytes[0];
      if (tag === BINARY_FRAME.SCREENCAST_JPEG) {
        pendingJpegBytes = bytes.subarray(1);
        void pumpJpegRender();
      } else if (tag === BINARY_FRAME.WAV_TTS_OUT && bytes.length > 5) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const epoch = view.getUint32(1, false);
        await playWavBytes(bytes.subarray(5), epoch);
      } else if (tag === BINARY_FRAME.PCM_24K_OUT) {
        const pcmCopy = bytes.slice(1).buffer;
        playbackNode?.port.postMessage({ type: 'pcm', buffer: pcmCopy }, [pcmCopy]);
      }
      return;
    }

    const msg = JSON.parse(event.data);
    switch (msg.type) {
      case 'session.ready':
        ttsSelect.value = lobbyTtsSelect.value;
        sendJson({ type: 'set_mode', tts: ttsSelect.value });
        break;

      case 'state.changed':
        currentEpoch = msg.epoch;
        statusBadge.textContent = msg.statusLabel || msg.phase;
        isAgentBusy = ['NAVIGATING', 'FILLING', 'SAVING'].includes(msg.phase) ||
          /Thinking|Processing|Running/i.test(msg.statusLabel || '');
        if (msg.phase !== 'VERIFIED') {
          if (msg.confirmedHash) {
            confirmLockPill.textContent = `CONFIRMED (${msg.confirmedHash.slice(0, 6)})`;
            confirmLockPill.className = 'lock-pill locked';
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
        if (msg.role === 'user') {
          if (msg.final) appendMessage('user', msg.text);
        } else if (msg.role === 'agent') {
          if (msg.final) {
            currentAgentText = msg.text;
            currentAgentEl = appendMessage('agent', msg.text);
          }
        }
        break;

      case 'voice.speak':
        if (msg.useBrowserTts) {
          speakViaBrowser(msg.text, msg.epoch);
        }
        break;

      case 'voice.interrupted':
        currentEpoch = msg.epoch;
        isAgentBusy = false;
        stopLocalPlayback(true);
        appendMessage(
          'system',
          msg.droppedActions?.length
            ? `Interrupted · Cancelled pending: ${msg.droppedActions.join(', ')}`
            : 'Interrupted · Cedric paused and synced with screen'
        );
        break;

      case 'tool.event':
        if (msg.status !== 'running') {
          appendToolChip(msg.tool, msg.status, msg.note, msg.latencyMs);
        } else {
          isAgentBusy = true;
          statusBadge.textContent = `Running ${msg.tool}...`;
        }
        break;

      case 'trace.entry':
        renderTrace(msg.entry);
        break;

      case 'error':
        appendMessage('system', `Error: ${msg.message}`);
        break;
    }
  };

  ws.onclose = () => {
    statusBadge.textContent = 'Disconnected';
    isAgentBusy = false;
    appendMessage('system', 'Session disconnected. Refresh or click Reset to reconnect.');
  };
}

// Interactive Canvas Input Forwarding (P1-24: guard modifier shortcuts)
function canvasCoords(ev: MouseEvent) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.round(((ev.clientX - rect.left) * canvas.width) / rect.width),
    y: Math.round(((ev.clientY - rect.top) * canvas.height) / rect.height),
  };
}

canvas.addEventListener('mousedown', (ev) => {
  canvas.focus();
  const { x, y } = canvasCoords(ev);
  sendJson({ type: 'mouse', action: 'down', x, y, button: ev.button === 2 ? 'right' : 'left' });
});
canvas.addEventListener('mouseup', (ev) => {
  const { x, y } = canvasCoords(ev);
  sendJson({ type: 'mouse', action: 'up', x, y, button: ev.button === 2 ? 'right' : 'left' });
});
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  sendJson({ type: 'wheel', deltaX: ev.deltaX, deltaY: ev.deltaY });
});
canvas.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (
    ['Backspace', 'Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(
      ev.key
    ) ||
    ev.key.length === 1
  ) {
    ev.preventDefault();
    sendJson({ type: 'key', action: 'down', key: ev.key, text: ev.key.length === 1 ? ev.key : undefined });
  }
});
canvas.addEventListener('keyup', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  sendJson({ type: 'key', action: 'up', key: ev.key });
});

// Controls
startBtn.addEventListener('click', async () => {
  await initAudioContext();
  lobbyEl.classList.remove('active');
  roomEl.classList.add('active');
  connectWebSocket();
});

ttsSelect.addEventListener('change', () => {
  stopLocalPlayback(false);
  sendJson({ type: 'set_mode', tts: ttsSelect.value });
});

resetBtn.addEventListener('click', () => {
  stopLocalPlayback(false);
  transcriptFeed.innerHTML = '';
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
  if (isAgentSpeaking || isAgentBusy) triggerBargeIn('text_submit');
  sendJson({ type: 'text', text });
});

document.querySelectorAll<HTMLButtonElement>('.chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    const prompt = btn.dataset.prompt || '';
    if (!prompt) return;
    if (isAgentSpeaking || isAgentBusy) triggerBargeIn('quick_chip');
    sendJson({ type: 'text', text: prompt });
  });
});

micBtn.addEventListener('click', async () => {
  if (micContinuous) {
    micContinuous = false;
    stopSpeechRecognition();
    updateMicUi();
  } else {
    await enableMic(true);
  }
});

pttBtn.addEventListener('pointerdown', async () => {
  pttActive = true;
  pttBtn.classList.add('active');
  if (isAgentSpeaking || isAgentBusy) triggerBargeIn('ptt_start');
  await ensureCaptureWorklet();
  pcmFallbackChunks = [];
  if (!micContinuous) startSpeechRecognition();
  micStatusEl.textContent = 'Push-to-Talk active — release to send';
});

const releasePtt = () => {
  if (!pttActive) return;
  pttActive = false;
  pttBtn.classList.remove('active');
  if (!micContinuous) {
    setTimeout(() => stopSpeechRecognition(), 400);
    if (!recognition && pcmFallbackChunks.length > 0) {
      const b64 = encodeWav16k(pcmFallbackChunks.splice(0));
      sendJson({ type: 'audio_utterance', mimeType: 'audio/wav', dataBase64: b64 });
    }
    updateMicUi();
  }
};
pttBtn.addEventListener('pointerup', releasePtt);
pttBtn.addEventListener('pointerleave', releasePtt);

interruptBtn.addEventListener('click', () => {
  triggerBargeIn('stop_button');
});
