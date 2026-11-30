/**
 * Probes Gemini Live models for what the realtime engine needs: setup, function calling over the
 * live socket, streamed audio out, and output transcription. Prints time-to-tool-call and
 * time-to-first-audio per model, measured from sending the user turn.
 *
 *   pnpm run probe:live [model ...]
 */
import { GoogleGenAI, Modality, Type, type LiveServerMessage, type Session } from '@google/genai';
import { envConfig } from '../src/common/config.js';

const ai = new GoogleGenAI({ apiKey: envConfig.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } });
const tools = [
  {
    functionDeclarations: [
      { name: 'open_contacts_list', description: 'Open the Contacts list in the CRM.', parameters: { type: Type.OBJECT, properties: {} } },
    ],
  },
];

function probe(model: string): Promise<void> {
  const t0 = Date.now();
  let sentAt = 0;
  let toolAt = 0;
  let firstAudio = 0;
  let audioBytes = 0;
  let said = '';
  let session: Session | null = null;
  let setupDone = false;
  let finished = false;

  return new Promise<void>((resolve) => {
    const done = (status: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        session?.close();
      } catch {}
      console.log(
        `${model.padEnd(40)} ${status.padEnd(8)} setup=${sentAt ? sentAt - t0 : '-'}ms tool=${toolAt || '-'}ms firstAudio=${firstAudio || '-'}ms audio=${(audioBytes / 1024) | 0}KB said="${said.trim().slice(0, 70)}"`
      );
      resolve();
    };
    const timer = setTimeout(() => done('TIMEOUT'), 25_000);
    const maybeSend = () => {
      if (!setupDone || !session || sentAt) return;
      sentAt = Date.now();
      session.sendRealtimeInput({ text: 'Please open the contacts list.' });
    };

    ai.live
      .connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: 'You operate a CRM. When asked to open contacts, call open_contacts_list, then say one short sentence.',
          tools,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
        callbacks: {
          onmessage: (m: LiveServerMessage) => {
            if (m.setupComplete) {
              setupDone = true;
              maybeSend();
            }
            if (m.toolCall?.functionCalls) {
              toolAt = Date.now() - sentAt;
              session?.sendToolResponse({
                functionResponses: m.toolCall.functionCalls.map((f) => ({
                  id: f.id,
                  name: f.name,
                  response: { output: { ok: true, note: 'The Contacts list is open on screen.' } },
                })),
              });
            }
            const sc = m.serverContent;
            for (const p of sc?.modelTurn?.parts ?? []) {
              if (p.inlineData?.data) {
                if (!firstAudio) firstAudio = Date.now() - sentAt;
                audioBytes += p.inlineData.data.length * 0.75;
              }
            }
            if (sc?.outputTranscription?.text) said += sc.outputTranscription.text;
            // Some models end the tool-call turn first and speak in a follow-up turn.
            if (sc?.turnComplete && toolAt && firstAudio) done('OK');
          },
          onerror: (e: ErrorEvent) => done(`ERROR ${e?.message ?? ''}`),
          onclose: (e: CloseEvent) => {
            if (!finished) done(`CLOSED ${e.code} ${e.reason}`);
          },
        },
      })
      .then((s) => {
        session = s;
        maybeSend();
      })
      .catch((e) => done(`CONNECT FAIL ${(e as Error).message}`));
  });
}

const models = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['gemini-3.8-live', 'gemini-3.1-flash-live-preview', 'gemini-2.5-flash-native-audio-latest'];
for (const m of models) await probe(m);
