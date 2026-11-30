/**
 * Verifies that the configured Gemini models are reachable with this API key:
 * tool calling for the text models (primary + fallbacks) and audio output for the TTS models.
 *
 *   pnpm run probe:gemini
 */
import { GoogleGenAI, Modality, Type } from '@google/genai';
import { envConfig } from '../src/common/config.js';

async function main() {
  if (!envConfig.GEMINI_API_KEY) {
    console.error('GEMINI_API_KEY is missing.');
    process.exit(1);
  }
  const ai = new GoogleGenAI({ apiKey: envConfig.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } });

  let workingTextModel: string | null = null;
  for (const model of [envConfig.TEXT_MODEL, ...envConfig.FALLBACK_MODELS]) {
    const t0 = Date.now();
    try {
      const res = await ai.models.generateContent({
        model,
        contents: 'Call ping_tool with msg="ready" and nothing else.',
        config: {
          abortSignal: AbortSignal.timeout(15_000),
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'ping_tool',
                  description: 'Health check tool',
                  parameters: { type: Type.OBJECT, properties: { msg: { type: Type.STRING } }, required: ['msg'] },
                },
              ],
            },
          ],
        },
      });
      const called = res.functionCalls?.some((c) => c.name === 'ping_tool');
      console.log(`TEXT  ${called ? 'OK  ' : 'WEAK'} ${model} (${Date.now() - t0}ms)${called ? '' : ' - no tool call'}`);
      if (called && !workingTextModel) workingTextModel = model;
    } catch (err) {
      console.log(`TEXT  FAIL ${model} (${Date.now() - t0}ms): ${(err as Error).message.slice(0, 140)}`);
    }
  }

  let workingTtsModel: string | null = null;
  for (const model of [envConfig.TTS_MODEL, envConfig.TTS_FALLBACK_MODEL].filter(Boolean)) {
    const t0 = Date.now();
    try {
      const res = await ai.models.generateContent({
        model,
        contents: 'Hello! Let us create a contact in EspoCRM.',
        config: {
          abortSignal: AbortSignal.timeout(15_000),
          responseModalities: [Modality.AUDIO],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: envConfig.VOICE_NAME } } },
        },
      });
      const inline = res.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      console.log(`TTS   ${inline?.data ? 'OK  ' : 'FAIL'} ${model} (${Date.now() - t0}ms) ${inline?.mimeType ?? ''}`);
      if (inline?.data && !workingTtsModel) workingTtsModel = model;
    } catch (err) {
      console.log(`TTS   FAIL ${model} (${Date.now() - t0}ms): ${(err as Error).message.slice(0, 140)}`);
    }
  }

  console.log(`\nWORKING_TEXT_MODEL=${workingTextModel}\nWORKING_TTS_MODEL=${workingTtsModel}`);
  if (!workingTextModel) process.exit(2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
