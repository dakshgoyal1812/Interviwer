import type { GoogleGenAI } from '@google/genai';
import type { InterviewerPersona } from './src/data/seedData.ts';
import type {
  DifficultyLevel,
  GestureTag,
  InterviewMode,
  MoodTag,
} from './src/utils/interviewRules.ts';
import { extractTagsAndSanitizeForTts } from './src/utils/speechChunker.ts';
import {
  DEFAULT_VOICE_PRESET_ID,
  type TtsLang,
  type TtsOrchestrator,
  normalizeTaggedSentences,
} from './ttsProviders.ts';

export const STREAM_META_DELIMITER = '<<<META_JSON>>>';

export interface FillerDefinition {
  id: string;
  text: string;
  lang: TtsLang;
  instructions: string;
}

export const FILLER_CATALOG: Record<string, FillerDefinition> = {
  'en-hmm': {
    id: 'en-hmm',
    text: 'Hmm, okay.',
    lang: 'en',
    instructions: 'brief, natural, thoughtful acknowledgment',
  },
  'en-right': {
    id: 'en-right',
    text: "Right, let's see.",
    lang: 'en',
    instructions: 'brief, warm conversational acknowledgment',
  },
  'hi-achha': {
    id: 'hi-achha',
    text: 'अच्छा।',
    lang: 'hi',
    instructions: 'brief, natural Hindi acknowledgment',
  },
  'en-achha': {
    id: 'en-achha',
    text: 'Achha, okay.',
    lang: 'en',
    instructions: 'brief, calm acknowledgment',
  },
};

export interface CachedFillerAudio {
  buffer: Buffer;
  mimeType: string;
  provider: string;
  voiceUsed: string;
}

/**
 * In-memory RAM cache for short conversational fillers ("Hmm, okay", "Achha")
 * so subsequent turns play them immediately (< 5ms) without hitting external TTS quotas.
 */
export function createFillerCache(ttsOrchestrator: TtsOrchestrator) {
  const cache = new Map<string, CachedFillerAudio>();
  const inFlight = new Map<string, Promise<CachedFillerAudio | null>>();

  const getFiller = async (
    fillerId: string,
    presetId = DEFAULT_VOICE_PRESET_ID
  ): Promise<CachedFillerAudio | null> => {
    const def = FILLER_CATALOG[fillerId] || FILLER_CATALOG['en-hmm'];
    const cacheKey = `${presetId}:${def.id}`;

    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const existingFlight = inFlight.get(cacheKey);
    if (existingFlight) return existingFlight;

    const pending = (async (): Promise<CachedFillerAudio | null> => {
      try {
        const res = await ttsOrchestrator.synthesize(
          def.text,
          def.lang,
          presetId,
          def.instructions
        );
        if (!res || res.audio.length < 256) return null;
        const entry: CachedFillerAudio = {
          buffer: res.audio,
          mimeType: res.mimeType,
          provider: res.provider,
          voiceUsed: res.voiceUsed,
        };
        cache.set(cacheKey, entry);
        return entry;
      } catch {
        return null;
      } finally {
        inFlight.delete(cacheKey);
      }
    })();

    inFlight.set(cacheKey, pending);
    return pending;
  };

  return {
    getFiller,
    size: () => cache.size,
  };
}

/**
 * Splits a streaming LLM response across `<<<META_JSON>>>`:
 * - Tokens strictly before the marker emit immediately (zero artificial delay).
 * - Only a partial suffix matching a prefix of `<<<META_JSON>>>` is held back cleanly.
 * - Everything after the marker is buffered for structured metadata parsing.
 */
export class MetaDelimiterStreamSplitter {
  private pending = '';
  private inMeta = false;
  private metaRaw = '';

  constructor(private readonly marker = STREAM_META_DELIMITER) {}

  public push(delta: string): string {
    if (!delta) return '';
    if (this.inMeta) {
      this.metaRaw += delta;
      return '';
    }

    this.pending += delta;
    const idx = this.pending.indexOf(this.marker);
    if (idx >= 0) {
      const spokenPart = this.pending.slice(0, idx);
      this.metaRaw += this.pending.slice(idx + this.marker.length);
      this.pending = '';
      this.inMeta = true;
      return spokenPart;
    }

    // Hold back at most `(marker.length - 1)` chars ONLY if `pending` ends with a prefix of `marker`.
    let holdLen = 0;
    const maxHold = Math.min(this.pending.length, this.marker.length - 1);
    for (let k = maxHold; k >= 1; k--) {
      if (this.marker.startsWith(this.pending.slice(-k))) {
        holdLen = k;
        break;
      }
    }

    if (holdLen === 0) {
      const out = this.pending;
      this.pending = '';
      return out;
    }

    const emitEnd = this.pending.length - holdLen;
    if (emitEnd <= 0) return '';
    const out = this.pending.slice(0, emitEnd);
    this.pending = this.pending.slice(emitEnd);
    return out;
  }

  public finish(): { remainingSpoken: string; metaRaw: string } {
    if (this.inMeta) {
      return { remainingSpoken: '', metaRaw: this.metaRaw };
    }
    const remainingSpoken = this.pending;
    this.pending = '';
    return { remainingSpoken, metaRaw: '' };
  }
}

export function parseTrailingMetaJson(metaRaw: string): Record<string, any> | null {
  const cleaned = metaRaw
    .replace(/^\s*```(?:json)?/i, '')
    .replace(/```\s*$/, '')
    .trim();
  if (!cleaned) return null;

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;

  try {
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

export interface StreamInterviewTurnParams {
  mode: InterviewMode;
  subTopic: string;
  difficulty: DifficultyLevel;
  persona: InterviewerPersona;
  currentQuestion: string;
  candidateAnswer: string;
  askedQuestions: string[];
  weakTopics: string[];
  fallbackNextQuestion: string;
  keyPool: {
    baseUrl: string;
    model: string;
    getNextKey: (exclude?: Set<string>) => string | null;
    markRateLimited: (key: string, cooldownMs?: number) => void;
    getStatus: () => { configuredKeys: number };
  };
  getGeminiClient: () => GoogleGenAI | null;
  normalizeTurnOutput: (
    parsed: any,
    currentDifficulty: DifficultyLevel,
    defaultTopic: string,
    fallbackNextQuestion: string
  ) => any;
  deterministicTurnEvaluation: (params: {
    mode: InterviewMode;
    subTopic: string;
    difficulty: DifficultyLevel;
    currentQuestion: string;
    candidateAnswer: string;
    fallbackNextQuestion: string;
  }) => any;
  signal?: AbortSignal;
  onToken: (delta: string) => void;
}

/**
 * Streams an interview turn in two sections (`spoken reply` -> `<<<META_JSON>>>` -> `JSON`)
 * across OpenAI-compatible SSE -> Gemini stream -> fast deterministic stream fallback.
 */
export async function streamInterviewTurn(params: StreamInterviewTurnParams): Promise<any> {
  const {
    mode,
    subTopic,
    difficulty,
    persona,
    currentQuestion,
    candidateAnswer,
    askedQuestions,
    weakTopics,
    fallbackNextQuestion,
    keyPool,
    getGeminiClient,
    normalizeTurnOutput,
    deterministicTurnEvaluation,
    signal,
    onToken,
  } = params;

  const streamingPrompt = `${persona.systemPrompt}
Interview Mode: ${mode} (${subTopic})
Current Difficulty: ${difficulty}
Candidate Weak Topics from Past Memory: ${weakTopics.join(', ') || 'None recorded yet'}
Already Asked Questions (DO NOT REPEAT THESE): ${JSON.stringify(askedQuestions)}

Output format rules (follow strictly for real-time voice streaming):
1. First, immediately write ONLY your natural spoken reply (1-2 sentences reacting concisely to the candidate's answer + ONE clear follow-up question).
   - Start immediately with the spoken words (optional leading [mood:encouraging] or [gesture:nod] directive is allowed).
   - Do NOT use markdown (**bold**, headings, bullets, backticks) or emojis in the spoken reply.
   - Whenever you speak Hindi, ALWAYS write Hindi in Devanagari script, NEVER Romanized Hinglish. Technical terms like API, B-Tree, HashMap, React may remain in English letters.
2. Immediately after your spoken reply finishes, output this exact delimiter on a new line:
${STREAM_META_DELIMITER}
3. Right after ${STREAM_META_DELIMITER}, output ONE valid JSON object with exact keys:
{
  "follow_up_question": "<the exact follow-up or next question from your spoken reply>",
  "mood_tag": "neutral" | "happy" | "serious" | "encouraging" | "thinking" | "concerned" | "surprised",
  "gesture_tag": "nod" | "head_tilt" | "bow" | "explain" | "none",
  "score_for_answer": <integer 0-100>,
  "technical_score": <integer 0-100>,
  "difficulty_next": "Easy" | "Medium" | "Hard",
  "topic": "<concise sub-topic>",
  "strengths": ["..."],
  "improvements": ["..."]
}`;

  const userContent = `Question Asked: ${currentQuestion}\nCandidate Answer: ${candidateAnswer}`;

  const finalizeStreamedTurn = (rawSpoken: string, rawMeta: string) => {
    const sanitized = extractTagsAndSanitizeForTts(rawSpoken);
    const cleanSpoken = sanitized.cleanText;
    const parsedMeta = parseTrailingMetaJson(rawMeta);
    const heuristicBaseline = deterministicTurnEvaluation({
      mode,
      subTopic,
      difficulty,
      currentQuestion,
      candidateAnswer,
      fallbackNextQuestion,
    });

    // If model accidentally omitted follow_up_question, extract trailing question sentence cleanly
    const questionMatch = cleanSpoken.match(/([^.!?।॥]*\?)\s*$/);
    const extractedQuestion = questionMatch?.[1]?.trim();

    const merged = {
      ...heuristicBaseline,
      ...(parsedMeta || {}),
      spoken_reply: cleanSpoken || heuristicBaseline.spoken_reply,
      follow_up_question:
        (parsedMeta?.follow_up_question && String(parsedMeta.follow_up_question).trim()) ||
        extractedQuestion ||
        heuristicBaseline.follow_up_question,
      mood_tag: parsedMeta?.mood_tag || sanitized.moodHint || heuristicBaseline.mood_tag,
      gesture_tag: parsedMeta?.gesture_tag || sanitized.gestureHint || heuristicBaseline.gesture_tag,
    };

    const normalized = normalizeTurnOutput(merged, difficulty, subTopic, fallbackNextQuestion);
    const moodForInstr = normalized.mood_tag as MoodTag;
    const toneInstruction =
      moodForInstr === 'encouraging' || moodForInstr === 'happy'
        ? 'warm, encouraging, conversational interviewer tone'
        : moodForInstr === 'serious'
        ? 'calm, measured, serious technical interviewer tone'
        : moodForInstr === 'thinking'
        ? 'thoughtful, curious, deliberate questioning tone'
        : 'clear, steady, professional interviewer tone';

    normalized.spoken_sentences = normalizeTaggedSentences(
      normalized.spoken_reply,
      undefined,
      toneInstruction
    );
    return normalized;
  };

  // 1) Try KeyPool OpenAI-compatible SSE stream
  const triedLlmKeys = new Set<string>();
  const maxPoolAttempts = Math.min(3, Math.max(1, keyPool.getStatus().configuredKeys));
  for (let attempt = 0; attempt < maxPoolAttempts; attempt++) {
    if (signal?.aborted) throw new Error('Stream aborted');
    const poolKey = keyPool.getNextKey(triedLlmKeys);
    if (!poolKey) break;
    triedLlmKeys.add(poolKey);

    let rawSpoken = '';
    const splitter = new MetaDelimiterStreamSplitter();

    try {
      const timeoutSignal = AbortSignal.timeout(20_000);
      const combinedSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;

      const resp = await fetch(`${keyPool.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${poolKey}`,
        },
        body: JSON.stringify({
          model: keyPool.model,
          stream: true,
          messages: [
            { role: 'system', content: streamingPrompt },
            { role: 'user', content: userContent },
          ],
        }),
        signal: combinedSignal,
      });

      if (
        resp.status === 429 ||
        resp.status >= 500 ||
        resp.status === 401 ||
        resp.status === 402 ||
        resp.status === 403 ||
        !resp.ok ||
        !resp.body
      ) {
        keyPool.markRateLimited(poolKey, resp.status === 429 ? 60_000 : 120_000);
        continue;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new Error('Stream aborted');
        }
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });

        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(payload);
            const tokenDelta = parsed?.choices?.[0]?.delta?.content;
            if (typeof tokenDelta === 'string' && tokenDelta.length > 0) {
              const spokenDelta = splitter.push(tokenDelta);
              if (spokenDelta) {
                rawSpoken += spokenDelta;
                onToken(spokenDelta);
              }
            }
          } catch {
            /* ignore malformed partial keepalive line */
          }
        }
      }

      const tail = splitter.finish();
      if (tail.remainingSpoken) {
        rawSpoken += tail.remainingSpoken;
        onToken(tail.remainingSpoken);
      }

      if (rawSpoken.trim().length > 0) {
        return finalizeStreamedTurn(rawSpoken, tail.metaRaw);
      }
      // Empty response -> mark rate-limited / retry next key
      keyPool.markRateLimited(poolKey, 20_000);
    } catch (err) {
      if (signal?.aborted) throw err;
      // Only fall back to another key if zero spoken tokens were sent to client yet
      if (rawSpoken.trim().length === 0) {
        keyPool.markRateLimited(poolKey, 20_000);
        continue;
      }
      const tail = splitter.finish();
      return finalizeStreamedTurn(rawSpoken + tail.remainingSpoken, tail.metaRaw);
    }
  }

  // 2) Try Gemini SDK stream (`gemini-2.5-flash`)
  const ai = getGeminiClient();
  if (ai && !signal?.aborted) {
    let rawSpoken = '';
    const splitter = new MetaDelimiterStreamSplitter();
    try {
      const streamResp = await ai.models.generateContentStream({
        model: 'gemini-2.5-flash',
        contents: userContent,
        config: { systemInstruction: streamingPrompt },
      });

      for await (const chunk of streamResp) {
        if (signal?.aborted) throw new Error('Stream aborted');
        const tokenDelta = chunk.text ?? '';
        if (tokenDelta) {
          const spokenDelta = splitter.push(tokenDelta);
          if (spokenDelta) {
            rawSpoken += spokenDelta;
            onToken(spokenDelta);
          }
        }
      }

      const tail = splitter.finish();
      if (tail.remainingSpoken) {
        rawSpoken += tail.remainingSpoken;
        onToken(tail.remainingSpoken);
      }
      if (rawSpoken.trim().length > 0) {
        return finalizeStreamedTurn(rawSpoken, tail.metaRaw);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn('Gemini streaming turn fallback triggered:', err);
    }
  }

  // 3) Deterministic fast token-stream fallback (always responsive)
  const fallback = deterministicTurnEvaluation({
    mode,
    subTopic,
    difficulty,
    currentQuestion,
    candidateAnswer,
    fallbackNextQuestion,
  });

  const tokens = String(fallback.spoken_reply || '').match(/\S+\s*/g) || [fallback.spoken_reply];
  for (const tok of tokens) {
    if (signal?.aborted) throw new Error('Stream aborted');
    onToken(tok);
  }
  return fallback;
}
