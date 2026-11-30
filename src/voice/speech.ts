/**
 * Speech-latency helpers.
 *
 * Measured on the live system (scripts/latency-bench.ts + traces): Gemini TTS takes ~2–3.7 s per
 * clip, growing with text length, and is the largest single cost in time-to-first-audio. Two
 * techniques cut it without changing what is said:
 *
 * 1. Sentence chunking: synthesize sentences in parallel and play them in order, so the first
 *    audio only waits for the first (short) sentence.
 * 2. Pre-synthesized acknowledgements: when the model's first response is a tool call with no
 *    words, play a short cached clip ("One moment.") immediately instead of silence. The phrases
 *    state intent only — never an outcome — so they can never claim something that did not happen.
 */

/** Splits text into speakable chunks at sentence boundaries (whitespace after . ! ?). */
export function splitForSpeech(text: string, minChars = 40, maxChunks = 3): string[] {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  for (const sentence of sentences) {
    const last = chunks.length - 1;
    if (last >= 0 && (chunks[last].length < minChars || chunks.length >= maxChunks)) {
      chunks[last] = `${chunks[last]} ${sentence}`;
    } else {
      chunks.push(sentence);
    }
  }
  return chunks.length ? chunks : [text.trim()].filter(Boolean);
}

const ACK_BY_TOOL: Record<string, string> = {
  open_contacts_list: 'Sure, one moment.',
  open_create_contact_form: 'Sure, one moment.',
  fill_contact_field: 'Got it.',
  clear_contact_field: 'Got it.',
  highlight_and_explain_field: 'Let me show you.',
  read_screen_state: 'Let me check the screen.',
  open_saved_contact: 'Sure, one moment.',
  reset_workflow: 'Okay.',
};

const DEFAULT_ACK = 'One moment.';

export const ACK_PHRASES = [...new Set([...Object.values(ACK_BY_TOOL), DEFAULT_ACK])];

/** Intent-only acknowledgement for the first tool of a turn. */
export function ackForTool(toolName: string): string {
  return ACK_BY_TOOL[toolName] ?? DEFAULT_ACK;
}

/** Cache of synthesized acknowledgement clips, warmed once per voice. */
export class AckClipCache {
  private readonly clips = new Map<string, Buffer>();
  private warming: Promise<void> | null = null;

  constructor(private readonly synthesize: (text: string) => Promise<Buffer | null>) {}

  warm(): Promise<void> {
    if (!this.warming) {
      this.warming = Promise.all(
        ACK_PHRASES.map(async (phrase) => {
          const wav = await this.synthesize(phrase).catch(() => null);
          if (wav) this.clips.set(phrase, wav);
        })
      ).then(() => undefined);
    }
    return this.warming;
  }

  get(phrase: string): Buffer | null {
    return this.clips.get(phrase) ?? null;
  }
}
