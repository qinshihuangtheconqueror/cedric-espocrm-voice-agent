import { GoogleGenAI, Modality, Type } from '@google/genai';
import { envConfig } from '../src/common/config.js';

async function main() {
  if (!envConfig.GEMINI_API_KEY) {
    console.error('ERROR: GEMINI_API_KEY is missing.');
    process.exit(1);
  }
  console.log(`API key loaded (length=${envConfig.GEMINI_API_KEY.length})`);

  // 1. Check v1beta model catalog
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(envConfig.GEMINI_API_KEY)}`
  );
  if (!resp.ok) {
    console.error(`Failed to list models: HTTP ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = (await resp.json()) as {
    models?: Array<{ name: string; supportedGenerationMethods?: string[] }>;
  };
  const models = data.models ?? [];
  const bidiModels = models
    .filter((m) => m.supportedGenerationMethods?.includes('bidiGenerateContent'))
    .map((m) => m.name.replace(/^models\//, ''));
  console.log('Available bidiGenerateContent (Live) models:', bidiModels);

  const ai = new GoogleGenAI({
    apiKey: envConfig.GEMINI_API_KEY,
    httpOptions: { apiVersion: 'v1beta' },
  });

  // 2. Verify primary + fallback tool-calling models
  const toolCandidates = [envConfig.TEXT_MODEL, ...envConfig.FALLBACK_MODELS];
  let workingTextModel: string | null = null;

  for (const model of toolCandidates) {
    const t0 = Date.now();
    try {
      const res = await ai.models.generateContent({
        model,
        contents: 'Call ping_tool with msg="ready" and nothing else.',
        config: {
          abortSignal: AbortSignal.timeout(15000),
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'ping_tool',
                  description: 'Health check tool',
                  parameters: {
                    type: Type.OBJECT,
                    properties: { msg: { type: Type.STRING } },
                    required: ['msg'],
                  },
                },
              ],
            },
          ],
        },
      });
      console.log(`TOOL_MODEL OK: ${model} (${Date.now() - t0}ms)`, JSON.stringify(res.functionCalls));
      if (!workingTextModel) workingTextModel = model;
    } catch (err) {
      console.warn(`TOOL_MODEL WARN: ${model} (${Date.now() - t0}ms):`, (err as Error).message.slice(0, 140));
    }
  }

  if (!workingTextModel) {
    console.error('No working Gemini tool-calling model found.');
    process.exit(2);
  }

  // 3. Verify TTS synthesis model
  let workingTtsModel: string | null = null;
  for (const ttsModel of [envConfig.TTS_MODEL, envConfig.TTS_FALLBACK_MODEL]) {
    const t0 = Date.now();
    try {
      const ttsRes = await ai.models.generateContent({
        model: ttsModel,
        contents: 'Hello! Let us create a contact in EspoCRM.',
        config: {
          abortSignal: AbortSignal.timeout(15000),
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: envConfig.VOICE_NAME },
            },
          },
        },
      });
      const inline = ttsRes.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      if (inline?.data) {
        console.log(
          `TTS_MODEL OK: ${ttsModel} (${Date.now() - t0}ms) mime=${inline.mimeType} base64Len=${inline.data.length}`
        );
        if (!workingTtsModel) workingTtsModel = ttsModel;
      }
    } catch (err) {
      console.warn(`TTS_MODEL WARN: ${ttsModel} (${Date.now() - t0}ms):`, (err as Error).message.slice(0, 140));
    }
  }

  // 4. Optional Live API check
  let liveSupported = false;
  if (bidiModels.length > 0) {
    console.log('Testing optional Live API model:', bidiModels[0]);
    liveSupported = await testLiveConnect(ai, bidiModels[0]);
  } else {
    console.log('INFO: Live API (bidiGenerateContent) not enabled on this API key; hybrid voice mode will be default.');
  }

  console.log('\n=== SUMMARY ===');
  console.log('WORKING_TEXT_MODEL=', workingTextModel);
  console.log('WORKING_TTS_MODEL=', workingTtsModel);
  console.log('LIVE_API_SUPPORTED=', liveSupported);
}

async function testLiveConnect(ai: GoogleGenAI, model: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let sessionRef: Awaited<ReturnType<typeof ai.live.connect>> | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sessionRef?.close();
      } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 8000);
    ai.live
      .connect({
        model,
        config: { responseModalities: [Modality.AUDIO] },
        callbacks: {
          onmessage: (msg) => {
            if (msg.setupComplete) finish(true);
          },
          onerror: () => finish(false),
          onclose: () => finish(false),
        },
      })
      .then((s) => {
        sessionRef = s;
      })
      .catch(() => finish(false));
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
