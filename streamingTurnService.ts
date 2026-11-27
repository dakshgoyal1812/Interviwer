import type { GoogleGenAI } from '@google/genai';
import type { InterviewerPersona } from './src/data/seedData.ts';
import {
  detectConversationalMood,
  type DifficultyLevel,
  type GestureTag,
  type InterviewMode,
  type MoodTag,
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
  getGeminiClient: (exclude?: Set<string>) => GoogleGenAI | null;
  normalizeTurnOutput: (
    parsed: any,
    currentDifficulty: DifficultyLevel,
    defaultTopic: string,
    fallbackNextQuestion: string,
    candidateAnswer?: string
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

  const recentAsked = Array.isArray(askedQuestions) ? askedQuestions.slice(-4) : [];
  const streamingPrompt = `${persona.systemPrompt}
Interview Mode: ${mode} (${subTopic}), Difficulty: ${difficulty}
Weak Topics: ${weakTopics.slice(0, 3).join(', ') || 'None'}
Recent Questions (avoid repeating): ${JSON.stringify(recentAsked)}

Output format (low-latency voice stream):
1. Immediately write 1-2 short natural spoken sentences reacting to the answer + ONE clear follow-up question. Optional leading [mood:...] or [gesture:...] tag allowed. No markdown/emojis. Write any Hindi in Devanagari, keeping technical terms in English letters.
2. Output this exact line next:
${STREAM_META_DELIMITER}
3. Right after ${STREAM_META_DELIMITER}, output minimal single-line JSON (keep strengths/improvements to 1 concise 3-6 word item each):
{"follow_up_question":"...","mood_tag":"neutral|happy|relaxed|excited|playful|curious|encouraging|thinking|concerned|sad|surprised|serious|angry","gesture_tag":"nod|head_tilt|bow|explain|none","score_for_answer":0-100,"technical_score":0-100,"difficulty_next":"Easy|Medium|Hard","topic":"...","strengths":["..."],"improvements":["..."]}`;

  const userContent = `Question: ${currentQuestion}\nCandidate Answer: ${candidateAnswer}`;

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

    const resolvedMood = detectConversationalMood({
      userText: candidateAnswer,
      replyText: cleanSpoken || heuristicBaseline.spoken_reply,
      taggedMood: parsedMeta?.mood_tag || sanitized.moodHint,
      defaultMood: heuristicBaseline.mood_tag,
    });

    const merged = {
      ...heuristicBaseline,
      ...(parsedMeta || {}),
      spoken_reply: cleanSpoken || heuristicBaseline.spoken_reply,
      // Clear heuristic spoken_sentences when live streamed tokens exist so normalizeTurnOutput won't overwrite cleanSpoken.
      spoken_sentences: cleanSpoken ? undefined : heuristicBaseline.spoken_sentences,
      follow_up_question:
        (parsedMeta?.follow_up_question && String(parsedMeta.follow_up_question).trim()) ||
        extractedQuestion ||
        heuristicBaseline.follow_up_question,
      mood_tag: resolvedMood,
      gesture_tag: parsedMeta?.gesture_tag || sanitized.gestureHint || heuristicBaseline.gesture_tag,
    };

    const normalized = normalizeTurnOutput(
      merged,
      difficulty,
      subTopic,
      fallbackNextQuestion,
      candidateAnswer
    );
    const moodForInstr = normalized.mood_tag as MoodTag;
    const toneInstruction =
      moodForInstr === 'excited'
        ? 'bright, energetic, enthusiastic interviewer tone'
        : moodForInstr === 'encouraging' || moodForInstr === 'happy' || moodForInstr === 'playful'
        ? 'warm, encouraging, conversational interviewer tone'
        : moodForInstr === 'serious' || moodForInstr === 'angry'
        ? 'calm, measured, serious technical interviewer tone'
        : moodForInstr === 'concerned' || moodForInstr === 'sad'
        ? 'gentle, empathetic, supportive interviewer tone'
        : moodForInstr === 'thinking' || moodForInstr === 'curious'
        ? 'thoughtful, curious, deliberate questioning tone'
        : moodForInstr === 'relaxed'
        ? 'calm, warm, relaxed conversational tone'
        : 'clear, steady, professional interviewer tone';

    normalized.spoken_sentences = normalizeTaggedSentences(
      normalized.spoken_reply,
      undefined,
      toneInstruction
    );
    return normalized;
  };

  // Helper: single OpenRouter / OpenAI-compatible SSE stream with fast 3.5s TTFB guard
  const tryOpenRouterStream = async (
    attemptSig: AbortSignal,
    emitToken: (d: string) => void
  ): Promise<any | null> => {
    const triedLlmKeys = new Set<string>();
    const maxPoolAttempts = Math.min(3, Math.max(1, keyPool.getStatus().configuredKeys));
    const isOpenRouter = keyPool.baseUrl.includes('openrouter.ai');
    for (let attempt = 0; attempt < maxPoolAttempts; attempt++) {
      if (attemptSig.aborted) return null;
      const poolKey = keyPool.getNextKey(triedLlmKeys);
      if (!poolKey) break;
      triedLlmKeys.add(poolKey);

      let rawSpoken = '';
      const splitter = new MetaDelimiterStreamSplitter();
      const firstTokenAbort = new AbortController();
      const firstTokenTimer = setTimeout(() => firstTokenAbort.abort(), 3500);
      const totalAbort = AbortSignal.timeout(8500);

      try {
        const combinedSignal = AbortSignal.any([attemptSig, firstTokenAbort.signal, totalAbort]);
        const resp = await fetch(`${keyPool.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${poolKey}`,
          },
          body: JSON.stringify({
            model: keyPool.model,
            ...(isOpenRouter ? { reasoning: { effort: 'low', exclude: true } } : {}),
            stream: true,
            max_tokens: 700,
            temperature: 0.55,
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
          clearTimeout(firstTokenTimer);
          keyPool.markRateLimited(poolKey, resp.status === 429 ? 60_000 : 120_000);
          continue;
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';

        while (true) {
          if (attemptSig.aborted) {
            await reader.cancel().catch(() => {});
            clearTimeout(firstTokenTimer);
            return null;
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
                clearTimeout(firstTokenTimer);
                const spokenDelta = splitter.push(tokenDelta);
                if (spokenDelta) {
                  rawSpoken += spokenDelta;
                  emitToken(spokenDelta);
                }
              }
            } catch {
              /* ignore malformed partial keepalive line */
            }
          }
        }

        clearTimeout(firstTokenTimer);
        const tail = splitter.finish();
        if (tail.remainingSpoken) {
          rawSpoken += tail.remainingSpoken;
          emitToken(tail.remainingSpoken);
        }

        if (rawSpoken.trim().length > 0) {
          return finalizeStreamedTurn(rawSpoken, tail.metaRaw);
        }
        keyPool.markRateLimited(poolKey, 20_000);
      } catch (err) {
        clearTimeout(firstTokenTimer);
        if (attemptSig.aborted) return null;
        if (rawSpoken.trim().length === 0) {
          keyPool.markRateLimited(poolKey, 20_000);
          continue;
        }
        const tail = splitter.finish();
        return finalizeStreamedTurn(rawSpoken + tail.remainingSpoken, tail.metaRaw);
      }
    }
    return null;
  };

  // Helper: race any SDK promise against AbortSignal + timeout (prevents unhandled rejection & hung sockets)
  const raceWithAbort = <T>(p: Promise<T>, sig: AbortSignal, timeoutMs: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (sig.aborted) {
        p.catch(() => {});
        reject(new Error('Aborted'));
        return;
      }
      const timer = setTimeout(() => reject(new Error('Provider attempt timed out')), timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      };
      sig.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => {
          clearTimeout(timer);
          sig.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          sig.removeEventListener('abort', onAbort);
          reject(e);
        }
      );
    });

  // Helper: Gemini v1beta stream preferring gemini-3-flash-preview across newer keys, fallback gemini-2.5-flash
  const tryGeminiStream = async (
    attemptSig: AbortSignal,
    emitToken: (d: string) => void
  ): Promise<any | null> => {
    const geminiModels = ['gemini-3-flash-preview', 'gemini-2.5-flash'];
    const triedClients = new Set<object>();
    const excludeKeys = new Set<string>();
    for (let keyAttempt = 0; keyAttempt < 3; keyAttempt++) {
      if (attemptSig.aborted) return null;
      const ai = getGeminiClient(excludeKeys);
      if (!ai || triedClients.has(ai)) break;
      triedClients.add(ai);
      const usedKey = (ai as unknown as { __poolKey?: string }).__poolKey;
      if (usedKey) excludeKeys.add(usedKey);

      for (const model of geminiModels) {
        if (attemptSig.aborted) return null;
        let rawSpoken = '';
        const splitter = new MetaDelimiterStreamSplitter();
        try {
          const streamResp = await raceWithAbort(
            ai.models.generateContentStream({
              model,
              contents: userContent,
              config: {
                systemInstruction: streamingPrompt,
                maxOutputTokens: 700,
                temperature: 0.55,
                thinkingConfig: { thinkingBudget: 0 },
              },
            }),
            attemptSig,
            4500
          );

          for await (const chunk of streamResp) {
            if (attemptSig.aborted) return null;
            const tokenDelta = chunk.text ?? '';
            if (tokenDelta) {
              const spokenDelta = splitter.push(tokenDelta);
              if (spokenDelta) {
                rawSpoken += spokenDelta;
                emitToken(spokenDelta);
              }
            }
          }

          const tail = splitter.finish();
          if (tail.remainingSpoken) {
            rawSpoken += tail.remainingSpoken;
            emitToken(tail.remainingSpoken);
          }
          if (rawSpoken.trim().length > 0) {
            return finalizeStreamedTurn(rawSpoken, tail.metaRaw);
          }
        } catch (err) {
          if (attemptSig.aborted) return null;
          if (rawSpoken.trim().length > 0) {
            const tail = splitter.finish();
            return finalizeStreamedTurn(rawSpoken + tail.remainingSpoken, tail.metaRaw);
          }
          console.warn(
            `Gemini streaming fallback (${model}) triggered:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }
    return null;
  };

  // Hedged low-latency orchestration:
  // Start OpenRouter (fast model with excluded low reasoning); if no first spoken token within 2000ms (or on failure),
  // launch Gemini (gemini-3-flash-preview -> gemini-2.5-flash, thinkingBudget=0) in parallel. First to emit spoken text wins.
  const hasOr = keyPool.getStatus().configuredKeys > 0;
  const hasGemini = Boolean(getGeminiClient());

  if (hasOr && hasGemini && !signal?.aborted) {
    const orCtrl = new AbortController();
    const gemCtrl = new AbortController();
    const linkParentAbort = () => {
      orCtrl.abort();
      gemCtrl.abort();
    };
    signal?.addEventListener('abort', linkParentAbort, { once: true });

    let winner: 'or' | 'gem' | null = null;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    let startGeminiNow!: () => void;

    const orPromise = (async () => {
      const res = await tryOpenRouterStream(orCtrl.signal, (d) => {
        if (!winner && d.trim().length > 0) {
          winner = 'or';
          if (hedgeTimer) clearTimeout(hedgeTimer);
          gemCtrl.abort();
          startGeminiNow();
        }
        if (winner === 'or') onToken(d);
      });
      if (!res) {
        if (hedgeTimer) clearTimeout(hedgeTimer);
        startGeminiNow();
      }
      return res;
    })();

    const gemTriggerPromise = new Promise<any | null>((resolve) => {
      let started = false;
      startGeminiNow = () => {
        if (started || winner === 'or' || signal?.aborted) {
          resolve(null);
          return;
        }
        started = true;
        tryGeminiStream(gemCtrl.signal, (d) => {
          if (!winner && d.trim().length > 0) {
            winner = 'gem';
            orCtrl.abort();
          }
          if (winner === 'gem') onToken(d);
        }).then(resolve, () => resolve(null));
      };
      hedgeTimer = setTimeout(startGeminiNow, 2000);
    });

    const awaitFirstNonNull = (tasks: Promise<any | null>[]) =>
      new Promise<any | null>((resolve) => {
        let settled = 0;
        let resolved = false;
        for (const p of tasks) {
          Promise.resolve(p).then(
            (val) => {
              settled++;
              if (!resolved && val) {
                resolved = true;
                resolve(val);
              } else if (!resolved && settled === tasks.length) {
                resolve(null);
              }
            },
            () => {
              settled++;
              if (!resolved && settled === tasks.length) {
                resolve(null);
              }
            }
          );
        }
      });

    try {
      const raceRes = await awaitFirstNonNull([orPromise, gemTriggerPromise]);
      if (hedgeTimer) clearTimeout(hedgeTimer);
      signal?.removeEventListener('abort', linkParentAbort);
      if (signal?.aborted) throw new Error('Stream aborted');
      if (raceRes) return raceRes;
    } catch (err) {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      signal?.removeEventListener('abort', linkParentAbort);
      if (signal?.aborted) throw err;
    }
  } else {
    // Single-provider fast path
    const localCtrl = new AbortController();
    const onParent = () => localCtrl.abort();
    signal?.addEventListener('abort', onParent, { once: true });
    try {
      if (hasOr) {
        const orRes = await tryOpenRouterStream(localCtrl.signal, onToken);
        if (orRes) return orRes;
      }
      if (hasGemini && !signal?.aborted) {
        const gemRes = await tryGeminiStream(localCtrl.signal, onToken);
        if (gemRes) return gemRes;
      }
    } finally {
      signal?.removeEventListener('abort', onParent);
    }
  }

  if (signal?.aborted) throw new Error('Stream aborted');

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
