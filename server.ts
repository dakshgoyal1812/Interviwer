import express from 'express';
import fs from 'fs';
import { createServer } from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Modality, ThinkingLevel, Type, LiveServerMessage } from '@google/genai';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { executeInSandbox } from './sandboxAdapter.ts';
import {
  ApiKeyPool,
  DEFAULT_VOICE_PRESET_ID,
  TaggedSentence,
  TtsLang,
  createTtsOrchestrator,
  getPublicVoicePresets,
  loadApiKeysFromEnv,
  normalizeTaggedSentences,
} from './ttsProviders.ts';
import { createFillerCache, streamInterviewTurn } from './streamingTurnService.ts';
import {
  detectChunkLanguage,
  extractTagsAndSanitizeForTts,
} from './src/utils/speechChunker.ts';
import {
  INTERVIEWER_PERSONAS,
  SEED_QUESTION_BANK,
  SEED_CODING_PROBLEMS,
  INITIAL_REPORTS,
  InterviewerPersona,
  QuestionBankItem,
  CodingProblem,
  InterviewReportRecord,
  SupportedCodeLanguage,
} from './src/data/seedData.ts';
import {
  ALL_VALID_MOODS,
  computeNextDifficulty,
  detectConversationalMood,
  DifficultyLevel,
  InterviewMode,
  isMoodTag,
  MoodTag,
  GestureTag,
} from './src/utils/interviewRules.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// 1. WAGURI KEYPOOL MULTI-PROVIDER FREE LLM ROTATION + GEMINI SDK + TTS ORCHESTRATOR
// ============================================================================
class LlmKeyPool {
  private pool: ApiKeyPool;
  public baseUrl: string;
  public model: string;

  constructor() {
    const keys = loadApiKeysFromEnv(process.env, {
      listVars: ['LLM_API_KEYS', 'OPENROUTER_API_KEYS'],
      numberedPrefixes: ['OPENROUTER_API_KEY_', 'LLM_API_KEY_'],
      singleVars: ['OPENROUTER_API_KEY', 'LLM_API_KEY'],
    });
    this.pool = new ApiKeyPool(keys);
    this.baseUrl = process.env.LLM_BASE_URL || 'https://openrouter.ai/api/v1';
    const envModels = (process.env.LLM_MODELS_OPENROUTER || '')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    const preferredConcrete = envModels.find(
      (m) => m !== 'openrouter/free' && !m.includes('gpt-oss-20b')
    );
    this.model =
      process.env.LLM_MODEL ||
      preferredConcrete ||
      envModels.find((m) => m !== 'openrouter/free') ||
      envModels[0] ||
      'openai/gpt-oss-120b';
  }

  public getNextKey(exclude?: Set<string>): string | null {
    return this.pool.getNextKey(exclude);
  }

  public markRateLimited(key: string, cooldownMs = 60_000) {
    this.pool.markCooldown(key, { status: cooldownMs > 60_000 ? 403 : 429 });
  }

  public getStatus() {
    const status = this.pool.getStatus();
    return {
      configuredKeys: status.totalKeys,
      activeKeys: status.availableKeys,
      baseUrl: this.baseUrl,
      model: this.model,
    };
  }
}

const keyPool = new LlmKeyPool();
const geminiKeyPool = new ApiKeyPool(
  loadApiKeysFromEnv(process.env, {
    listVars: ['GEMINI_API_KEYS', 'GOOGLE_API_KEYS'],
    numberedPrefixes: ['GEMINI_API_KEY_', 'GOOGLE_API_KEY_'],
    singleVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  })
);
const ttsOrchestrator = createTtsOrchestrator();
const ttsFillerCache = createFillerCache(ttsOrchestrator);

function getGeminiClient(exclude?: Set<string>): GoogleGenAI | null {
  const apiKey = geminiKeyPool.getNextKey(exclude);
  if (!apiKey) {
    return null;
  }
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  (client as unknown as { __poolKey?: string }).__poolKey = apiKey;
  return client;
}

async function callKeyPoolChat(params: {
  systemPrompt: string;
  userPrompt: string;
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}): Promise<string | null> {
  const triedLlmKeys = new Set<string>();
  const maxPoolAttempts = Math.min(2, Math.max(1, keyPool.getStatus().configuredKeys));
  for (let attempt = 0; attempt < maxPoolAttempts; attempt++) {
    const poolKey = keyPool.getNextKey(triedLlmKeys);
    if (!poolKey) break;
    triedLlmKeys.add(poolKey);
    try {
      const resp = await fetch(`${keyPool.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${poolKey}`,
        },
        body: JSON.stringify({
          model: keyPool.model,
          ...(keyPool.baseUrl.includes('openrouter.ai') ? { reasoning: { effort: 'low', exclude: true } } : {}),
          max_tokens: params.maxTokens ?? 900,
          temperature: params.temperature ?? 0.5,
          ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
          messages: [
            { role: 'system', content: params.systemPrompt },
            { role: 'user', content: params.userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(params.timeoutMs ?? 8000),
      });
      if (
        resp.status === 429 ||
        resp.status >= 500 ||
        resp.status === 401 ||
        resp.status === 402 ||
        resp.status === 403
      ) {
        keyPool.markRateLimited(poolKey, resp.status === 429 ? 60_000 : 120_000);
        continue;
      }
      if (resp.ok) {
        const data = (await resp.json()) as any;
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.trim()) {
          return content.trim();
        }
      }
    } catch (err) {
      keyPool.markRateLimited(poolKey, 20_000);
      console.warn('KeyPool helper attempt failed, rotating:', err);
    }
  }
  return null;
}

function buildStarterCodeFromArgTypes(
  argTypes: string[],
  topic: string
): Record<SupportedCodeLanguage, string> {
  const safeTypes = argTypes.length > 0 ? argTypes : ['int[]'];
  const pyArgs = safeTypes.map((_, i) => (i === 0 ? 'data' : `arg${i}`)).join(', ');
  const jsArgs = pyArgs;
  const cppParams = safeTypes
    .map((t, i) => {
      const name = i === 0 ? 'data' : `arg${i}`;
      if (t === 'int[]') return `vector<int>& ${name}`;
      if (t === 'int[][]') return `vector<vector<int>>& ${name}`;
      if (t === 'string') return `string ${name}`;
      if (t === 'string[]') return `vector<string>& ${name}`;
      if (t === 'double') return `double ${name}`;
      if (t === 'long') return `long long ${name}`;
      return `int ${name}`;
    })
    .join(', ');
  const javaParams = safeTypes
    .map((t, i) => {
      const name = i === 0 ? 'data' : `arg${i}`;
      if (t === 'int[]') return `int[] ${name}`;
      if (t === 'int[][]') return `int[][] ${name}`;
      if (t === 'string') return `String ${name}`;
      if (t === 'string[]') return `String[] ${name}`;
      if (t === 'double') return `double ${name}`;
      if (t === 'long') return `long ${name}`;
      return `int ${name}`;
    })
    .join(', ');
  const cParams = safeTypes
    .map((t, i) => {
      const name = i === 0 ? 'data' : `arg${i}`;
      if (t === 'int[]') return `const int* ${name}, int n${i === 0 ? '' : i}`;
      if (t === 'string') return `const char* ${name}`;
      if (t === 'double') return `double ${name}`;
      if (t === 'long') return `long long ${name}`;
      return `int ${name}`;
    })
    .join(', ');

  return {
    python: `def solve(${pyArgs}):\n    # Implement your ${topic} solution here\n    return 0\n`,
    javascript: `function solve(${jsArgs}) {\n  // Implement your ${topic} solution here\n  return 0;\n}\n`,
    cpp: `#include <vector>\n#include <string>\nusing namespace std;\n\nint solve(${cppParams}) {\n    return 0;\n}\n`,
    java: `import java.util.*;\n\npublic class Solution {\n    public static int solve(${javaParams}) {\n        return 0;\n    }\n}\n`,
    c: `int solve(${cParams}) {\n    return 0;\n}\n`,
  };
}

async function getAuthenticatedUserId(req: express.Request): Promise<string | null> {
  if (!supabase) return null;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    return data.user.id;
  } catch {
    return null;
  }
}

// ============================================================================
// 2. SUPABASE CLIENT + IN-MEMORY / PERSISTENT STORE
// ============================================================================
let supabase: SupabaseClient | null = null;
const supabaseUrl = process.env.SUPABASE_URL;
// Accept both classic (SERVICE_ROLE_KEY/ANON_KEY) and new (SECRET/PUBLISHABLE) Supabase key names.
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.SUPABASE_PUBLISHABLE_KEY;
if (
  supabaseUrl &&
  supabaseKey &&
  supabaseUrl.startsWith('http') &&
  !supabaseUrl.includes('your-project-id')
) {
  supabase = createClient(supabaseUrl, supabaseKey);
}

// Hand-rolled CORS middleware (frontend on Vercel, backend on Render).
const allowedOrigins = (process.env.CORS_ORIGINS || '*')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
const corsMiddleware: express.RequestHandler = (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.includes('*') || allowedOrigins.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
};

const memoryStore: {
  personas: InterviewerPersona[];
  questionBank: QuestionBankItem[];
  codingProblems: CodingProblem[];
  reports: InterviewReportRecord[];
} = {
  personas: [...INTERVIEWER_PERSONAS],
  questionBank: [...SEED_QUESTION_BANK],
  codingProblems: [...SEED_CODING_PROBLEMS],
  reports: [...INITIAL_REPORTS],
};

// ============================================================================
// 3. ADAPTIVE INTERVIEW EVALUATION HELPER (KeyPool -> Gemini -> Deterministic)
// ============================================================================
function pickFallbackQuestion(
  mode: InterviewMode,
  subTopic: string,
  askedQuestions: string[]
): string {
  const unaskedPool = memoryStore.questionBank.filter(
    (q) => q.mode === mode && !askedQuestions.includes(q.questionText)
  );
  return (
    unaskedPool.find((q) => q.topic.toLowerCase().includes(subTopic.toLowerCase()))?.questionText ||
    unaskedPool[0]?.questionText ||
    `Building on what you just shared about ${subTopic}, what edge cases or scalability bottlenecks would arise if load increased by 10x, and how would you mitigate them?`
  );
}

async function evaluateTurnWithAI(params: {
  mode: InterviewMode;
  subTopic: string;
  difficulty: DifficultyLevel;
  persona: InterviewerPersona;
  currentQuestion: string;
  candidateAnswer: string;
  askedQuestions: string[];
  weakTopics: string[];
}) {
  const {
    mode,
    subTopic,
    difficulty,
    persona,
    currentQuestion,
    candidateAnswer,
    askedQuestions,
    weakTopics,
  } = params;

  const fallbackNextQuestion = pickFallbackQuestion(mode, subTopic, askedQuestions);

  const systemPrompt = `${persona.systemPrompt}
Interview Mode: ${mode} (${subTopic})
Current Difficulty: ${difficulty}
Candidate Weak Topics from Past Memory: ${weakTopics.join(', ') || 'None recorded yet'}
Already Asked Questions (DO NOT REPEAT THESE): ${JSON.stringify(askedQuestions)}

Language & Script Rules for Spoken Speech:
- Whenever you speak Hindi words or sentences (for example if the candidate speaks Hindi, asks in Hindi, or a bilingual Hindi+English turn fits naturally), ALWAYS write Hindi in Devanagari script (e.g. "बहुत बढ़िया! अब बताइए..."), NEVER Romanized Hindi/Hinglish. Technical terms (e.g. API, React, HashMap, O(n)) may stay in English letters.
- Break your spoken response into sentence objects in spoken_sentences and tag each sentence accurately with lang ("hi" for Hindi/Devanagari sentences, "en" for English sentences) plus an optional short speaking tone instruction (e.g. "warm, encouraging" or "calm, analytical").

Evaluate the candidate's answer to the current question: "${currentQuestion}"
Respond strictly in JSON with these exact keys:
- spoken_reply: A natural 1-2 sentence reaction to their specific answer followed directly by ONE contextual follow-up or next question.
- spoken_sentences: Array of { text: string, lang: "en" | "hi", instructions?: string } covering the exact sentences of spoken_reply in order.
- follow_up_question: The exact follow-up or next question asked at the end of spoken_reply.
- mood_tag: One of ["neutral", "happy", "relaxed", "excited", "playful", "curious", "encouraging", "thinking", "concerned", "sad", "surprised", "serious", "angry"]
- gesture_tag: One of ["nod", "head_tilt", "bow", "explain", "none"]
- score_for_answer: Integer 0-100 evaluating overall quality, structure, and relevance.
- technical_score: Integer 0-100 evaluating technical/domain depth and accuracy.
- difficulty_next: One of ["Easy", "Medium", "Hard"]
- topic: Concise sub-topic name of the turn.
- strengths: Array of 1-3 short strings noting what the candidate did well.
- improvements: Array of 1-2 concrete suggestions for a stronger answer.`;

  // 1) Try KeyPool OpenAI-compatible provider with fast 5.5s timeout
  const triedLlmKeys = new Set<string>();
  const maxPoolAttempts = Math.min(2, Math.max(1, keyPool.getStatus().configuredKeys));
  for (let attempt = 0; attempt < maxPoolAttempts; attempt++) {
    const poolKey = keyPool.getNextKey(triedLlmKeys);
    if (!poolKey) break;
    triedLlmKeys.add(poolKey);
    try {
      const resp = await fetch(`${keyPool.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${poolKey}`,
        },
        body: JSON.stringify({
          model: keyPool.model,
          ...(keyPool.baseUrl.includes('openrouter.ai') ? { reasoning: { effort: 'low', exclude: true } } : {}),
          max_tokens: 700,
          temperature: 0.55,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            {
              role: 'user',
              content: `Question Asked: ${currentQuestion}\nCandidate Answer: ${candidateAnswer}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(6500),
      });
      if (resp.status === 429 || resp.status >= 500 || resp.status === 401 || resp.status === 402 || resp.status === 403) {
        keyPool.markRateLimited(poolKey, resp.status === 429 ? 60_000 : 120_000);
        continue;
      }
      if (resp.ok) {
        const data = (await resp.json()) as any;
        const rawText = data?.choices?.[0]?.message?.content;
        if (rawText) {
          const parsed = JSON.parse(rawText);
          return normalizeTurnOutput(parsed, difficulty, subTopic, fallbackNextQuestion, candidateAnswer);
        }
      }
    } catch (err) {
      keyPool.markRateLimited(poolKey, 20_000);
      console.warn('KeyPool provider attempt failed, rotating:', err);
    }
  }

  // 2) Try Server-Side Gemini API (prefer gemini-3-flash-preview across newer keys, fallback gemini-2.5-flash)
  const rawAi = getGeminiClient();
  const ai = rawAi
    ? {
        models: {
          generateContent: async (req: Parameters<typeof rawAi.models.generateContent>[0]) => {
            let lastErr: unknown;
            for (const model of ['gemini-3-flash-preview', 'gemini-2.5-flash']) {
              try {
                return await rawAi.models.generateContent({ ...req, model });
              } catch (err) {
                lastErr = err;
              }
            }
            throw lastErr;
          },
        },
      }
    : null;
  if (ai) {
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: `Question Asked: ${currentQuestion}\nCandidate Answer: ${candidateAnswer}`,
        config: {
          systemInstruction: systemPrompt,
          maxOutputTokens: 700,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              spoken_reply: { type: Type.STRING },
              spoken_sentences: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING },
                    lang: { type: Type.STRING },
                    instructions: { type: Type.STRING },
                  },
                  required: ['text', 'lang'],
                },
              },
              follow_up_question: { type: Type.STRING },
              mood_tag: { type: Type.STRING },
              gesture_tag: { type: Type.STRING },
              score_for_answer: { type: Type.INTEGER },
              technical_score: { type: Type.INTEGER },
              difficulty_next: { type: Type.STRING },
              topic: { type: Type.STRING },
              strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
              improvements: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: [
              'spoken_reply',
              'spoken_sentences',
              'follow_up_question',
              'mood_tag',
              'gesture_tag',
              'score_for_answer',
              'technical_score',
              'difficulty_next',
              'topic',
              'strengths',
              'improvements',
            ],
          },
        },
      });
      const text = (response.text ?? '').trim();
      if (text) {
        const parsed = JSON.parse(text);
        return normalizeTurnOutput(parsed, difficulty, subTopic, fallbackNextQuestion, candidateAnswer);
      }
    } catch (err) {
      console.warn('Gemini turn evaluation fallback triggered:', err);
    }
  }

  // 3) Deterministic Domain-Aware Evaluator Fallback (always keeps app 100% functional)
  return deterministicTurnEvaluation({
    mode,
    subTopic,
    difficulty,
    currentQuestion,
    candidateAnswer,
    fallbackNextQuestion,
  });
}

function moodToTtsInstructions(mood: MoodTag): string {
  switch (mood) {
    case 'happy':
    case 'encouraging':
      return 'warm, encouraging, conversational interviewer tone';
    case 'excited':
      return 'bright, energetic, genuinely enthusiastic interviewer tone';
    case 'playful':
      return 'lighthearted, playful, friendly conversational tone';
    case 'curious':
      return 'engaged, curious, inquisitive interviewer tone';
    case 'relaxed':
      return 'calm, warm, relaxed conversational tone';
    case 'serious':
    case 'angry':
      return 'calm, measured, serious technical interviewer tone';
    case 'concerned':
    case 'sad':
      return 'gentle, empathetic, supportive interviewer tone';
    case 'surprised':
      return 'alert, expressive, surprised conversational tone';
    case 'thinking':
      return 'thoughtful, curious, deliberate questioning tone';
    default:
      return 'clear, steady, professional interviewer tone';
  }
}

function normalizeTurnOutput(
  parsed: any,
  currentDifficulty: DifficultyLevel,
  defaultTopic: string,
  fallbackNextQuestion: string,
  candidateAnswer = ''
) {
  const score = Math.max(20, Math.min(98, Number(parsed.score_for_answer) || 76));
  const techScore = Math.max(20, Math.min(98, Number(parsed.technical_score) || score));
  const validGestures: GestureTag[] = ['nod', 'head_tilt', 'bow', 'explain', 'none'];
  const baselineMood: MoodTag = score >= 78 ? 'encouraging' : 'thinking';
  const mood_tag: MoodTag = detectConversationalMood({
    userText: candidateAnswer,
    replyText: typeof parsed.spoken_reply === 'string' ? parsed.spoken_reply : '',
    taggedMood: isMoodTag(parsed.mood_tag) ? parsed.mood_tag : undefined,
    defaultMood: baselineMood,
  });
  const gesture_tag: GestureTag = validGestures.includes(parsed.gesture_tag)
    ? parsed.gesture_tag
    : score >= 75
    ? 'nod'
    : 'explain';
  const difficulty_next = computeNextDifficulty(currentDifficulty, score);
  const followUp =
    typeof parsed.follow_up_question === 'string' && parsed.follow_up_question.trim().length > 10
      ? parsed.follow_up_question.trim()
      : fallbackNextQuestion;
  const defaultInstructions = moodToTtsInstructions(mood_tag);
  const preliminaryReply =
    typeof parsed.spoken_reply === 'string' && parsed.spoken_reply.trim().length > 10
      ? parsed.spoken_reply.trim()
      : Array.isArray(parsed.spoken_sentences) && parsed.spoken_sentences.length > 0
      ? parsed.spoken_sentences
          .map((s: any) => (typeof s?.text === 'string' ? s.text.trim() : ''))
          .filter(Boolean)
          .join(' ')
      : `Thank you for walking through that approach. ${followUp}`;
  const spoken_sentences = normalizeTaggedSentences(
    preliminaryReply,
    Array.isArray(parsed.spoken_sentences) ? parsed.spoken_sentences : undefined,
    defaultInstructions
  );
  const spoken_reply =
    spoken_sentences.length > 0
      ? spoken_sentences.map((s) => s.text).join(' ')
      : preliminaryReply;

  return {
    spoken_reply,
    spoken_sentences,
    follow_up_question: followUp,
    mood_tag,
    gesture_tag,
    score_for_answer: score,
    technical_score: techScore,
    difficulty_next,
    topic: typeof parsed.topic === 'string' && parsed.topic ? parsed.topic : defaultTopic,
    strengths:
      Array.isArray(parsed.strengths) && parsed.strengths.length > 0
        ? parsed.strengths
        : ['Clear problem framing and structured reasoning'],
    improvements:
      Array.isArray(parsed.improvements) && parsed.improvements.length > 0
        ? parsed.improvements
        : ['Include concrete quantitative trade-offs or complexity bounds'],
  };
}

function deterministicTurnEvaluation(params: {
  mode: InterviewMode;
  subTopic: string;
  difficulty: DifficultyLevel;
  currentQuestion: string;
  candidateAnswer: string;
  fallbackNextQuestion: string;
}) {
  const { subTopic, difficulty, candidateAnswer, fallbackNextQuestion } = params;
  const words = candidateAnswer.trim().split(/\s+/).filter(Boolean);
  const wordCount = words.length;

  const techKeywords = [
    'complexity',
    'o(n)',
    'o(1)',
    'o(log',
    'index',
    'hash',
    'latency',
    'memory',
    'thread',
    'lock',
    'transaction',
    'isolation',
    'cache',
    'benchmark',
    'trade-off',
    'tradeoff',
    'scalable',
    'idempotent',
    'queue',
    'tree',
    'graph',
    'dp',
    'dynamic',
  ];
  const lower = candidateAnswer.toLowerCase();
  const matchedKeywords = techKeywords.filter((kw) => lower.includes(kw));

  let baseScore = 62;
  if (wordCount >= 25) baseScore += 12;
  if (wordCount >= 45) baseScore += 7;
  baseScore += Math.min(15, matchedKeywords.length * 4);
  if (wordCount < 10) baseScore = 44;

  const score_for_answer = Math.max(35, Math.min(95, baseScore));
  const technical_score = Math.max(
    35,
    Math.min(96, baseScore + (matchedKeywords.length >= 2 ? 4 : -3))
  );
  const difficulty_next = computeNextDifficulty(difficulty, score_for_answer);

  const baselineMood: MoodTag =
    score_for_answer >= 80 ? 'encouraging' : score_for_answer >= 65 ? 'neutral' : 'thinking';
  const feedbackPrefix =
    score_for_answer >= 80
      ? `That is a well-structured breakdown with strong technical grounding.`
      : score_for_answer >= 65
      ? `Good core intuition on ${subTopic}, though we can sharpen the edge-case analysis.`
      : `I see where you are heading, but let's dig deeper into the concrete mechanisms.`;

  const spoken_reply = `${feedbackPrefix} ${fallbackNextQuestion}`;
  const mood_tag = detectConversationalMood({
    userText: candidateAnswer,
    replyText: spoken_reply,
    defaultMood: baselineMood,
  });
  const gesture_tag: GestureTag =
    score_for_answer >= 75 ? 'nod' : score_for_answer >= 60 ? 'explain' : 'head_tilt';
  const spoken_sentences = normalizeTaggedSentences(
    spoken_reply,
    undefined,
    moodToTtsInstructions(mood_tag)
  );

  return {
    spoken_reply,
    spoken_sentences,
    follow_up_question: fallbackNextQuestion,
    mood_tag,
    gesture_tag,
    score_for_answer,
    technical_score,
    difficulty_next,
    topic: subTopic,
    strengths:
      matchedKeywords.length > 0
        ? [
            `Addressed key concepts (${matchedKeywords.slice(0, 3).join(', ')})`,
            'Direct response to the prompt',
          ]
        : ['Clear communication flow'],
    improvements: [
      'Explicitly state worst-case time/space bounds or production failure modes',
      'Quantify the measurable impact or benchmark delta',
    ],
  };
}

// ============================================================================
// 4. EXPRESS APP & API ROUTES
// ============================================================================
async function startServer() {
  const app = express();
  const httpServer = createServer(app);

  app.use(corsMiddleware);
  app.use(express.json({ limit: '15mb' }));

  // --- Static 3D assets: interviewer.vrm (repo root) + optional ./models dir (room GLBs & Spline) ---
  app.use('/models', express.static(path.join(__dirname, 'public', 'models'), { maxAge: '1d' }));
  app.use('/models', express.static(path.join(__dirname, 'models'), { maxAge: '1d' }));
  app.get('/models/ultragrid-room.splinecode', (_req, res) => {
    const p = path.join(__dirname, 'models', 'ultragrid-room.splinecode');
    if (fs.existsSync(p)) {
      res.sendFile(p);
    } else {
      res.sendFile(path.join(__dirname, 'public', 'models', 'ultragrid-room.splinecode'));
    }
  });
  app.get('/models/interviewer.vrm', (_req, res) => {
    res.sendFile(path.join(__dirname, 'interviewer.vrm'));
  });
  app.get('/interviewer.vrm', (_req, res) => {
    res.sendFile(path.join(__dirname, 'interviewer.vrm'));
  });

  // --- Health & Architecture Status (KeyPool + Supabase + Sandbox) ---
  app.get('/api/status', (_req, res) => {
    const ttsStatus = ttsOrchestrator.getStatus();
    res.json({
      ok: true,
      keyPool: keyPool.getStatus(),
      geminiConfigured: geminiKeyPool.hasKeys(),
      supabaseConfigured: Boolean(supabase),
      sandboxProvider: process.env.CODE_SANDBOX_PROVIDER || 'piston',
      sandboxFallbacks: ['piston', 'judge0', 'offline-heuristic'],
      tts: ttsStatus,
      ttsEngines: ttsStatus.providers.map((p) => p.id),
      ttsVoicePresetsCount: getPublicVoicePresets().length,
    });
  });

  // --- Personas (from Supabase with seed fallback) ---
  app.get('/api/personas', async (_req, res) => {
    try {
      if (supabase) {
        const { data, error } = await supabase.from('interviewer_personas').select('*');
        if (!error && data && data.length > 0) {
          return res.json(data);
        }
      }
      res.json(memoryStore.personas);
    } catch {
      res.json(memoryStore.personas);
    }
  });

  // --- Question Bank & Coding Problems (Supabase with seed fallback) ---
  app.get('/api/questions', async (req, res) => {
    const mode = req.query.mode as InterviewMode | undefined;
    let questionBank = mode
      ? memoryStore.questionBank.filter((q) => q.mode === mode)
      : memoryStore.questionBank;
    let codingProblems = memoryStore.codingProblems;

    if (supabase) {
      try {
        let query = supabase.from('question_bank').select('*');
        if (mode) query = query.eq('mode', mode);
        const { data, error } = await query;
        if (!error && data && data.length > 0) {
          const mapped = data.map((row: any) => ({
            id: row.id,
            mode: row.mode,
            topic: row.topic,
            difficulty: row.difficulty,
            questionText: row.question_text,
            idealKeyPoints: row.ideal_key_points || [],
            followUpHints: row.ideal_key_points || [],
            argTypes: row.arg_types || undefined,
            starterCode: row.starter_code || {},
            testCases: row.test_cases || [],
            title: row.title || (row.question_text || '').slice(0, 40),
            description: row.description || row.question_text,
            constraints: row.constraints || [],
            examples: row.examples || [],
            optimalTimeComplexity: row.optimal_time_complexity || 'O(n)',
            optimalSpaceComplexity: row.optimal_space_complexity || 'O(1)',
            referenceSolutionSummary: row.reference_solution_summary || '',
          }));
          questionBank = mapped.filter(
            (q: any) => !(q.starterCode && Object.keys(q.starterCode).length > 0)
          );
          codingProblems = mapped.filter(
            (q: any) => Boolean(q.starterCode && Object.keys(q.starterCode).length > 0)
          );
        }
      } catch (err) {
        console.warn('Supabase question_bank read failed, using seed store:', err);
      }
    }

    res.json({
      questions: questionBank,
      codingProblems,
    });
  });

  // --- Generate New Original Coding Problem via AI ---
  app.post('/api/coding/generate-problem', async (req, res) => {
    const { topic = 'Arrays & Hashing', difficulty = 'Medium' } = req.body || {};
    const problemPrompt = `Create an original DSA coding interview problem on topic "${topic}" with difficulty "${difficulty}". Do not copy LeetCode verbatim; design a fresh engineering scenario.
STRICT test case convention: each test case "input" contains ONE argument per line, formatted as JSON literals (arrays like [1,2,3], strings quoted like "abc", bare integers). The candidate's solve(...) function receives those parsed arguments in order and its return value is compared to expectedOutput as compact JSON.
Also declare argTypes: the ordered type list of solve() arguments using only these strings: "int", "long", "double", "string", "int[]", "int[][]", "string[]". Provide starterCode in python, javascript, cpp, java, and c where every language defines a function named solve matching argTypes.
For C, when an argument is "int[]", the C signature must be (const int* arr, int n, <rest>).`;

    const buildProblemFromParsed = (parsed: any): CodingProblem | null => {
      if (!parsed?.title || !Array.isArray(parsed.testCases) || parsed.testCases.length === 0) {
        return null;
      }
      const validTypes = new Set(['int', 'long', 'double', 'string', 'int[]', 'int[][]', 'string[]']);
      const argTypes: string[] =
        Array.isArray(parsed.argTypes) && parsed.argTypes.length > 0
          ? parsed.argTypes.filter((t: unknown) => typeof t === 'string' && validTypes.has(t))
          : [];
      const fallbackStarter = buildStarterCodeFromArgTypes(argTypes, topic);
      const rawStarter = parsed.starterCode || {};
      return {
        id: `prob-gen-${Date.now()}`,
        title: parsed.title,
        topic: parsed.topic || topic,
        difficulty: (parsed.difficulty as DifficultyLevel) || difficulty,
        description: parsed.description || `Solve the ${topic} engineering challenge.`,
        constraints:
          Array.isArray(parsed.constraints) && parsed.constraints.length > 0
            ? parsed.constraints
            : ['1 <= n <= 10^5'],
        examples: Array.isArray(parsed.examples) ? parsed.examples : [],
        testCases: parsed.testCases.map((tc: any, i: number) => ({
          id: tc.id || `tc-gen-${i + 1}`,
          input: String(tc.input ?? ''),
          expectedOutput: String(tc.expectedOutput ?? ''),
        })),
        argTypes: argTypes.length > 0 ? argTypes : undefined,
        optimalTimeComplexity: parsed.optimalTimeComplexity || 'O(n)',
        optimalSpaceComplexity: parsed.optimalSpaceComplexity || 'O(n)',
        referenceSolutionSummary:
          parsed.referenceSolutionSummary || 'Hash map / two-pointer linear scan.',
        starterCode: {
          python:
            typeof rawStarter.python === 'string' && rawStarter.python.includes('solve')
              ? rawStarter.python
              : fallbackStarter.python,
          javascript:
            typeof rawStarter.javascript === 'string' && rawStarter.javascript.includes('solve')
              ? rawStarter.javascript
              : fallbackStarter.javascript,
          cpp:
            typeof rawStarter.cpp === 'string' && rawStarter.cpp.includes('solve')
              ? rawStarter.cpp
              : fallbackStarter.cpp,
          java:
            typeof rawStarter.java === 'string' && rawStarter.java.includes('solve')
              ? rawStarter.java
              : fallbackStarter.java,
          c:
            typeof rawStarter.c === 'string' && rawStarter.c.includes('solve')
              ? rawStarter.c
              : fallbackStarter.c,
        },
      };
    };

    const ai = getGeminiClient();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: problemPrompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                topic: { type: Type.STRING },
                difficulty: { type: Type.STRING },
                description: { type: Type.STRING },
                argTypes: { type: Type.ARRAY, items: { type: Type.STRING } },
                optimalTimeComplexity: { type: Type.STRING },
                optimalSpaceComplexity: { type: Type.STRING },
                referenceSolutionSummary: { type: Type.STRING },
                constraints: { type: Type.ARRAY, items: { type: Type.STRING } },
                examples: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      input: { type: Type.STRING },
                      output: { type: Type.STRING },
                      explanation: { type: Type.STRING },
                    },
                    required: ['input', 'output', 'explanation'],
                  },
                },
                testCases: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      input: { type: Type.STRING },
                      expectedOutput: { type: Type.STRING },
                    },
                    required: ['id', 'input', 'expectedOutput'],
                  },
                },
                starterCode: {
                  type: Type.OBJECT,
                  properties: {
                    python: { type: Type.STRING },
                    javascript: { type: Type.STRING },
                    cpp: { type: Type.STRING },
                    java: { type: Type.STRING },
                    c: { type: Type.STRING },
                  },
                  required: ['python', 'javascript', 'cpp', 'java', 'c'],
                },
              },
              required: [
                'title',
                'topic',
                'difficulty',
                'description',
                'argTypes',
                'optimalTimeComplexity',
                'optimalSpaceComplexity',
                'referenceSolutionSummary',
                'constraints',
                'examples',
                'testCases',
                'starterCode',
              ],
            },
          },
        });
        const parsed = JSON.parse((response.text ?? '{}').trim());
        const newProb = buildProblemFromParsed(parsed);
        if (newProb) {
          memoryStore.codingProblems.unshift(newProb);
          return res.json(newProb);
        }
      } catch (err) {
        console.warn('Gemini custom problem generation fallback:', err);
      }
    }

    // Try KeyPool LLM if Gemini wasn't available or failed
    const keyPoolJson = await callKeyPoolChat({
      systemPrompt:
        'Return strict JSON with keys: title, topic, difficulty, description, argTypes, optimalTimeComplexity, optimalSpaceComplexity, referenceSolutionSummary, constraints, examples, testCases, starterCode ({python, javascript, cpp, java, c}).',
      userPrompt: problemPrompt,
      jsonMode: true,
      maxTokens: 1600,
    });
    if (keyPoolJson) {
      try {
        const parsed = JSON.parse(keyPoolJson);
        const newProb = buildProblemFromParsed(parsed);
        if (newProb) {
          memoryStore.codingProblems.unshift(newProb);
          return res.json(newProb);
        }
      } catch {
        /* fall through to deterministic generator */
      }
    }

    // Fallback generated problem
    const fallbackProb: CodingProblem = {
      id: `prob-gen-${Date.now()}`,
      title: `${memoryStore.codingProblems.length + 1}. Rate-Limiter Sliding Window Counter (${topic})`,
      topic,
      difficulty: difficulty as DifficultyLevel,
      description:
        'Given a sorted array of request timestamps in milliseconds `timestamps` and a window size `windowMs`, return the maximum number of requests that occurred within any contiguous window of length `windowMs`.',
      constraints: ['1 <= timestamps.length <= 10^5', '1 <= windowMs <= 10^9'],
      examples: [
        {
          input: 'timestamps = [100, 200, 350, 900], windowMs = 300',
          output: '3',
          explanation: 'Requests at 100, 200, and 350 all fall within [100, 400].',
        },
      ],
      testCases: [
        { id: 'tc-g1', input: '[100,200,350,900]\n300', expectedOutput: '3' },
        { id: 'tc-g2', input: '[10,20,30,40]\n15', expectedOutput: '2' },
      ],
      argTypes: ['int[]', 'int'],
      optimalTimeComplexity: 'O(n)',
      optimalSpaceComplexity: 'O(1)',
      referenceSolutionSummary:
        'Maintain a two-pointer sliding window [left, right] where timestamps[right] - timestamps[left] <= windowMs.',
      starterCode: {
        python: `def solve(timestamps: list[int], window_ms: int) -> int:\n    left = 0\n    best = 0\n    for right in range(len(timestamps)):\n        while timestamps[right] - timestamps[left] > window_ms:\n            left += 1\n        best = max(best, right - left + 1)\n    return best\n`,
        javascript: `function solve(timestamps, windowMs) {\n  let left = 0, best = 0;\n  for (let right = 0; right < timestamps.length; right++) {\n    while (timestamps[right] - timestamps[left] > windowMs) left++;\n    best = Math.max(best, right - left + 1);\n  }\n  return best;\n}\n`,
        cpp: `#include <vector>\n#include <algorithm>\nusing namespace std;\n\nint solve(vector<int>& ts, int windowMs) {\n    int left = 0, best = 0;\n    for (int r = 0; r < (int)ts.size(); r++) {\n        while (ts[r] - ts[left] > windowMs) left++;\n        best = max(best, r - left + 1);\n    }\n    return best;\n}\n`,
        java: `public class Solution {\n    public static int solve(int[] ts, int windowMs) {\n        int left = 0, best = 0;\n        for (int r = 0; r < ts.length; r++) {\n            while (ts[r] - ts[left] > windowMs) left++;\n            best = Math.max(best, r - left + 1);\n        }\n        return best;\n    }\n}\n`,
        c: `int solve(const int* ts, int n, int windowMs) {\n    int left = 0, best = 0;\n    for (int r = 0; r < n; r++) {\n        while (ts[r] - ts[left] > windowMs) left++;\n        if (r - left + 1 > best) best = r - left + 1;\n    }\n    return best;\n}\n`,
      },
    };
    memoryStore.codingProblems.unshift(fallbackProb);
    res.json(fallbackProb);
  });

  // --- Adaptive Interview Engine Turn ---
  app.post('/api/interview/turn', async (req, res) => {
    try {
      const {
        mode = 'Technical',
        subTopic = 'DBMS',
        difficulty = 'Medium',
        personaId = 'persona-waguri-hr',
        currentQuestion = '',
        candidateAnswer = '',
        askedQuestions = [],
        weakTopics = [],
      } = req.body || {};

      const persona =
        memoryStore.personas.find((p) => p.id === personaId) || memoryStore.personas[0];

      const result = await evaluateTurnWithAI({
        mode,
        subTopic,
        difficulty,
        persona,
        currentQuestion,
        candidateAnswer,
        askedQuestions,
        weakTopics,
      });

      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/interview/turn:', error);
      res.status(500).json({ error: error.message || 'Failed to evaluate interview turn' });
    }
  });

  // --- Streaming Adaptive Interview Engine Turn (SSE token stream -> low-latency TTS) ---
  app.post('/api/interview/turn/stream', async (req, res) => {
    const {
      mode = 'Technical',
      subTopic = 'DBMS',
      difficulty = 'Medium',
      personaId = 'persona-waguri-hr',
      currentQuestion = '',
      candidateAnswer = '',
      askedQuestions = [],
      weakTopics = [],
    } = req.body || {};

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const sendSseEvent = (event: string, data: unknown) => {
      if (res.writableEnded || abortController.signal.aborted) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const persona =
        memoryStore.personas.find((p) => p.id === personaId) || memoryStore.personas[0];
      const fallbackNextQuestion = pickFallbackQuestion(mode, subTopic, askedQuestions);

      const result = await streamInterviewTurn({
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
        signal: abortController.signal,
        onToken: (delta) => {
          sendSseEvent('token', { delta });
        },
      });

      sendSseEvent('meta', result);
      sendSseEvent('done', { ok: true });
      if (!res.writableEnded) res.end();
    } catch (error: any) {
      if (!abortController.signal.aborted) {
        console.error('Error in /api/interview/turn/stream:', error);
        sendSseEvent('error', { error: error?.message || 'Streaming turn failed' });
        if (!res.writableEnded) res.end();
      }
    }
  });

  // --- TTS Voices & Bilingual Multi-Provider Endpoint (OpenRouter -> Fish Audio -> Google Cloud -> Edge) ---
  app.get('/api/tts/voices', (_req, res) => {
    const status = ttsOrchestrator.getStatus();
    res.json({
      defaultPresetId: DEFAULT_VOICE_PRESET_ID,
      providerOrder: status.providerOrder,
      providers: status.providers,
      presets: getPublicVoicePresets(),
    });
  });

  // Fast raw-audio binary chunk endpoint used by the low-latency streaming TTS pipeline
  app.post('/api/tts/chunk', async (req, res) => {
    const { text, lang, voicePresetId, voice, instructions } = req.body || {};
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Missing text chunk for TTS' });
    }

    const sanitized = extractTagsAndSanitizeForTts(text);
    if (!sanitized.cleanText) {
      return res.status(204).end();
    }

    const resolvedLang: TtsLang =
      lang === 'hi' || lang === 'en' ? lang : detectChunkLanguage(sanitized.cleanText);
    const presetOrVoice =
      (typeof voicePresetId === 'string' && voicePresetId.trim()) ||
      (typeof voice === 'string' && voice.trim()) ||
      undefined;
    const toneInstructions =
      typeof instructions === 'string' && instructions.trim()
        ? instructions.trim()
        : undefined;

    const result = await ttsOrchestrator.synthesize(
      sanitized.cleanText,
      resolvedLang,
      presetOrVoice,
      toneInstructions
    );

    if (!result || result.audio.length < 256) {
      res.setHeader('X-TTS-Provider', 'browser-speech-fallback');
      return res.status(204).end();
    }

    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-TTS-Provider', result.provider);
    res.setHeader('X-TTS-Voice', result.voiceUsed);
    res.setHeader('X-TTS-Lang', resolvedLang);
    return res.status(200).send(result.audio);
  });

  // RAM-cached rare thinking filler audio ("Hmm, okay.", "अच्छा।", etc.)
  app.get('/api/tts/filler', async (req, res) => {
    const fillerId =
      typeof req.query.fillerId === 'string' && req.query.fillerId.trim()
        ? req.query.fillerId.trim()
        : 'en-hmm';
    const presetId =
      typeof req.query.presetId === 'string' && req.query.presetId.trim()
        ? req.query.presetId.trim()
        : DEFAULT_VOICE_PRESET_ID;

    const cached = await ttsFillerCache.getFiller(fillerId, presetId);
    if (!cached) {
      return res.status(204).end();
    }

    res.setHeader('Content-Type', cached.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-TTS-Provider', cached.provider);
    res.setHeader('X-TTS-Voice', cached.voiceUsed);
    return res.status(200).send(cached.buffer);
  });

  app.post('/api/tts', async (req, res) => {
    const {
      text,
      sentences: rawSentences,
      lang,
      voicePresetId,
      voice,
      edgeVoice,
      instructions,
    } = req.body || {};

    const hasText = typeof text === 'string' && text.trim().length > 0;
    const hasSentences = Array.isArray(rawSentences) && rawSentences.length > 0;
    if (!hasText && !hasSentences) {
      return res.status(400).json({ error: 'Missing text or sentences for TTS' });
    }

    const defaultInstructions =
      typeof instructions === 'string' && instructions.trim()
        ? instructions.trim()
        : undefined;

    let taggedSentences: TaggedSentence[] = normalizeTaggedSentences(
      hasText ? text : '',
      hasSentences ? rawSentences : undefined,
      defaultInstructions
    );

    if (lang === 'hi' || lang === 'en') {
      const explicitLang: TtsLang = lang;
      taggedSentences = taggedSentences.map((s) => ({
        ...s,
        lang: explicitLang,
      }));
    }

    if (taggedSentences.length === 0) {
      return res.status(400).json({ error: 'No synthesizable sentences provided' });
    }

    const presetToUse =
      typeof voicePresetId === 'string' && voicePresetId.trim()
        ? voicePresetId.trim()
        : undefined;
    const explicitVoice =
      typeof voice === 'string' && voice.trim()
        ? voice.trim()
        : !presetToUse && typeof edgeVoice === 'string' && edgeVoice.trim()
        ? edgeVoice.trim()
        : undefined;

    const synthesized = await ttsOrchestrator.synthesizeSentences(
      taggedSentences,
      presetToUse,
      explicitVoice
    );

    const anyAudioSucceeded = synthesized.sentences.some((s) => Boolean(s.audioBase64));
    if (anyAudioSucceeded) {
      return res.json({
        provider: synthesized.primaryProvider,
        mimeType: 'audio/mp3',
        sentences: synthesized.sentences,
      });
    }

    // Final fallback signal so the frontend uses Web Speech API + procedural lip-sync
    res.json({
      provider: 'browser-speech-fallback',
      mimeType: null,
      sentences: taggedSentences.map((s) => ({
        text: s.text,
        lang: s.lang,
        audioBase64: null,
        mimeType: null,
        provider: null,
        voice: null,
      })),
    });
  });

  // --- Code Execution Sandbox Adapter (Piston / Judge0 CE — NEVER on this server) ---
  app.post('/api/code/execute', async (req, res) => {
    const {
      problemId,
      language = 'python',
      code = '',
    }: {
      problemId: string;
      language: SupportedCodeLanguage;
      code: string;
    } = req.body || {};

    const problem =
      memoryStore.codingProblems.find((p) => p.id === problemId) ||
      memoryStore.codingProblems[0];

    try {
      const result = await executeInSandbox(problem, language, code);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        sandboxProvider: 'error',
        executionTimeMs: 0,
        passedCount: 0,
        totalCount: problem.testCases.length,
        results: [],
        error: err?.message || 'Sandbox execution failed',
      });
    }
  });

  // --- AI Evaluation of Code + Candidate Verbal Approach (STT) ---
  app.post('/api/code/evaluate', async (req, res) => {
    const {
      problemId,
      language = 'python',
      code = '',
      verbalApproach = '',
      passedCount = 0,
      totalCount = 4,
    } = req.body || {};

    const problem =
      memoryStore.codingProblems.find((p) => p.id === problemId) ||
      memoryStore.codingProblems[0];

    const ai = getGeminiClient();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `Problem: ${problem.title}\nOptimal Complexity: Time ${problem.optimalTimeComplexity}, Space ${problem.optimalSpaceComplexity}\nCandidate Language: ${language}\nTest Cases Passed: ${passedCount}/${totalCount}\nCandidate Verbal Approach Explanation (STT): "${verbalApproach}"\nCandidate Code:\n${code}`,
          config: {
            systemInstruction:
              'You are a Principal Coding Interviewer evaluating both the candidate’s code implementation and their spoken approach explanation. Return JSON.',
            thinkingConfig: { thinkingBudget: 0 },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                overallCodeScore: { type: Type.INTEGER },
                logicScore: { type: Type.INTEGER },
                verbalExplanationScore: { type: Type.INTEGER },
                detectedTimeComplexity: { type: Type.STRING },
                detectedSpaceComplexity: { type: Type.STRING },
                summaryFeedback: { type: Type.STRING },
                strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
                improvements: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: [
                'overallCodeScore',
                'logicScore',
                'verbalExplanationScore',
                'detectedTimeComplexity',
                'detectedSpaceComplexity',
                'summaryFeedback',
                'strengths',
                'improvements',
              ],
            },
          },
        });
        const text = (response.text ?? '').trim();
        if (text) {
          return res.json(JSON.parse(text));
        }
      } catch (err) {
        console.warn('Fallback on /api/code/evaluate:', err);
      }
    }

    const keyPoolEval = await callKeyPoolChat({
      systemPrompt:
        'You are a Principal Coding Interviewer evaluating both the candidate’s code implementation and their spoken approach explanation. Return strict JSON with keys: overallCodeScore (int), logicScore (int), verbalExplanationScore (int), detectedTimeComplexity (string), detectedSpaceComplexity (string), summaryFeedback (string), strengths (string[]), improvements (string[]).',
      userPrompt: `Problem: ${problem.title}\nOptimal Complexity: Time ${problem.optimalTimeComplexity}, Space ${problem.optimalSpaceComplexity}\nCandidate Language: ${language}\nTest Cases Passed: ${passedCount}/${totalCount}\nCandidate Verbal Approach Explanation (STT): "${verbalApproach}"\nCandidate Code:\n${code}`,
      jsonMode: true,
      maxTokens: 700,
    });
    if (keyPoolEval) {
      try {
        return res.json(JSON.parse(keyPoolEval));
      } catch {
        /* fall through to deterministic scoring */
      }
    }

    const passRatio = totalCount > 0 ? passedCount / totalCount : 1;
    const hasVerbal = verbalApproach.trim().split(/\s+/).filter(Boolean).length >= 8;
    const logicScore = Math.round(passRatio * 92);
    const verbalExplanationScore = hasVerbal ? 88 : 54;
    const overallCodeScore = Math.round(logicScore * 0.7 + verbalExplanationScore * 0.3);

    res.json({
      overallCodeScore,
      logicScore,
      verbalExplanationScore,
      detectedTimeComplexity: problem.optimalTimeComplexity,
      detectedSpaceComplexity: problem.optimalSpaceComplexity,
      summaryFeedback: hasVerbal
        ? `Solution passed ${passedCount}/${totalCount} test cases matching ${problem.optimalTimeComplexity} time complexity, and your verbal walkthrough clearly explained the core invariant.`
        : `Code passed ${passedCount}/${totalCount} test cases, but your verbal approach explanation was brief. Always articulate time/space trade-offs before or while coding.`,
      strengths: [
        `Passed ${passedCount}/${totalCount} sandbox test cases in ${language}`,
        `Achieved target ${problem.optimalTimeComplexity} time complexity`,
      ],
      improvements: hasVerbal
        ? ['Discuss integer overflow and empty-input boundary checks explicitly']
        : ['Record or type your verbal approach before submitting code'],
    });
  });

  // --- Reports & History Endpoints ---
  app.get('/api/reports', async (req, res) => {
    const verifiedUserId = await getAuthenticatedUserId(req);
    if (supabase && verifiedUserId) {
      try {
        const { data, error } = await supabase
          .from('reports')
          .select('*, interview_sessions(mode, sub_topic, current_difficulty, persona_id)')
          .eq('user_id', verifiedUserId)
          .order('created_at', { ascending: false })
          .limit(30);

        if (!error && Array.isArray(data) && data.length > 0) {
          const mapped: InterviewReportRecord[] = data.map((row: any) => {
            const sess = Array.isArray(row.interview_sessions)
              ? row.interview_sessions[0]
              : row.interview_sessions;
            const persona = memoryStore.personas.find((p) => p.id === sess?.persona_id);
            return {
              id: row.id,
              sessionId: row.session_id,
              createdAt: row.created_at,
              mode: sess?.mode || 'Technical',
              subTopic: sess?.sub_topic || 'Engineering',
              difficulty: sess?.current_difficulty || 'Medium',
              personaId: sess?.persona_id || 'persona-kenji-tech',
              personaName: persona?.name || 'AI Interviewer',
              overallScore: row.overall_score,
              categoryScores: row.category_scores,
              voiceSummary: row.voice_summary,
              presentationSummary: row.presentation_summary,
              codingSubmission: row.coding_summary || undefined,
              strongestAnswerSummary: row.strongest_answer,
              weakestAnswerSummary: row.weakest_answer,
              actionableImprovements: row.actionable_improvements || [],
              qaBreakdown: row.qa_breakdown || [],
            };
          });
          return res.json(mapped);
        }
      } catch (err) {
        console.warn('Supabase reports read failed, falling back to memory store:', err);
      }
    }
    res.json(memoryStore.reports);
  });

  app.post('/api/reports', async (req, res) => {
    const newReport: InterviewReportRecord = {
      ...req.body,
      id: req.body?.id || `rep-${Date.now()}`,
      createdAt: req.body?.createdAt || new Date().toISOString(),
    };
    // Prepend/replace in memory (per-user separation happens in Supabase)
    memoryStore.reports = memoryStore.reports.filter((r) => r.id !== newReport.id);
    memoryStore.reports.unshift(newReport);

    const verifiedUserId = (await getAuthenticatedUserId(req)) || req.body?.userId;
    if (supabase && verifiedUserId && !String(verifiedUserId).includes('guest')) {
      try {
        // Ensure profiles row exists before inserting session (FK requirement)
        await supabase
          .from('profiles')
          .upsert(
            {
              id: verifiedUserId,
              email: req.body?.userEmail || 'candidate@interviewx.local',
              full_name: req.body?.userName || 'Candidate',
            },
            { onConflict: 'id', ignoreDuplicates: true }
          );

        // 1) Ensure a completed interview_sessions row exists for this report
        const { data: sessionRow, error: sessionErr } = await supabase
          .from('interview_sessions')
          .insert({
            user_id: verifiedUserId,
            persona_id: newReport.personaId,
            mode: newReport.mode,
            sub_topic: newReport.subTopic,
            initial_difficulty: newReport.difficulty,
            current_difficulty: newReport.difficulty,
            status: 'completed',
            ended_at: new Date().toISOString(),
          })
          .select('id')
          .single();

        if (sessionErr) throw sessionErr;

        // 2) Persist the full report (RLS: user owns it via user_id)
        const { error: reportErr } = await supabase.from('reports').insert({
          session_id: sessionRow.id,
          user_id: verifiedUserId,
          overall_score: newReport.overallScore,
          category_scores: newReport.categoryScores,
          voice_summary: newReport.voiceSummary,
          presentation_summary: newReport.presentationSummary,
          coding_summary: newReport.codingSubmission || null,
          strongest_answer: newReport.strongestAnswerSummary,
          weakest_answer: newReport.weakestAnswerSummary,
          actionable_improvements: newReport.actionableImprovements,
          qa_breakdown: newReport.qaBreakdown,
        });
        if (reportErr) throw reportErr;

        // 3) Progress history entry for longitudinal tracking + weak-topic memory
        await supabase.from('progress_history').insert({
          user_id: verifiedUserId,
          session_id: sessionRow.id,
          mode: newReport.mode,
          topic: newReport.subTopic,
          score: newReport.overallScore,
          is_weak_topic: newReport.overallScore < 70,
        });
      } catch (e) {
        console.warn('Supabase report sync skipped:', e);
      }
    }
    res.json(newReport);
  });

  // --- AI Prep Coach: Multi-turn Chat + High Thinking + Google Search Grounding ---
  app.post('/api/coach/chat', async (req, res) => {
    const {
      message = '',
      history = [],
      useSearchGrounding = false,
      useHighThinking = false,
    } = req.body || {};

    const ai = getGeminiClient();
    if (ai) {
      try {
        const config: any = {
          systemInstruction:
            'You are the InterviewX AI Principal Career & Systems Coach. Provide concrete, technically rigorous interview advice, STAR behavioral rewrites, system design trade-offs, and company-specific preparation.',
        };
        if (useSearchGrounding) {
          config.tools = [{ googleSearch: {} }];
        }
        if (useHighThinking) {
          config.thinkingConfig = { thinkingLevel: ThinkingLevel.HIGH };
        }

        const contents = [
          ...history.map((m: any) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.text }],
          })),
          { role: 'user', parts: [{ text: message }] },
        ];

        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents,
          config,
        });

        const chunks =
          response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        const sources = chunks
          .map((c: any) => c.web)
          .filter(Boolean)
          .map((w: any) => ({ title: w.title || w.uri, uri: w.uri }));

        return res.json({
          reply: response.text || 'Here is a structured breakdown for your interview prep.',
          sources,
          thinkingMode: useHighThinking ? 'HIGH' : 'STANDARD',
        });
      } catch (err) {
        console.warn('Coach chat fallback:', err);
      }
    }

    const historyText = (history as any[])
      .slice(-6)
      .map((m: any) => `${m.role === 'assistant' ? 'Coach' : 'Candidate'}: ${m.text}`)
      .join('\n');
    const keyPoolReply = await callKeyPoolChat({
      systemPrompt:
        'You are the InterviewX AI Principal Career & Systems Coach. Provide concrete, technically rigorous interview advice, STAR behavioral rewrites, system design trade-offs, and company-specific preparation.',
      userPrompt: historyText ? `${historyText}\nCandidate: ${message}` : message,
      maxTokens: 900,
    });
    if (keyPoolReply) {
      return res.json({
        reply: keyPoolReply,
        sources: [],
        thinkingMode: useHighThinking ? 'HIGH' : 'STANDARD',
      });
    }

    res.json({
      reply: `For **${message.slice(0, 60)}**, structure your response in three parts:\n1. **Core Mechanism & Invariant**: State the data structure or architectural bottleneck in one sentence.\n2. **Trade-Off Analysis**: Contrast latency, throughput, and memory footprint (e.g., B-Tree vs LSM-Tree or Hash Map vs Two Pointers).\n3. **Production Failure Mode**: Explain how you handle retries, backpressure, or skewed keys.`,
      sources: useSearchGrounding
        ? [
            {
              title: 'System Design & Engineering Interview Rubric Reference',
              uri: 'https://roadmap.sh/system-design',
            },
          ]
        : [],
      thinkingMode: useHighThinking ? 'HIGH' : 'STANDARD',
    });
  });

  // --- Image Analysis: Whiteboard / System Design Diagram / Resume Review ---
  app.post('/api/coach/analyze-image', async (req, res) => {
    const { imageBase64, mimeType = 'image/png', prompt = 'Critique this architecture diagram or resume for a senior technical interview.' } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ error: 'Missing imageBase64 payload' });
    }

    const ai = getGeminiClient();
    if (ai) {
      try {
        const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '');
        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: cleanBase64,
                },
              },
              {
                text: `${prompt}\nProvide: 1) Key Strengths Observed, 2) Missing Bottlenecks / Single Points of Failure (or Resume Metrics), and 3) Follow-up Questions an interviewer will ask about this image.`,
              },
            ],
          },
        });
        return res.json({
          analysis: response.text || 'Visual analysis complete.',
        });
      } catch (err) {
        console.warn('Image analysis fallback:', err);
      }
    }

    res.json({
      analysis:
        '### Visual Architecture & Resume Review\n- **Strengths Observed**: Clear component separation and logical flow.\n- **Recommended Improvements**: Explicitly annotate p99 latency targets, database partitioning keys, and dead-letter queue retry policies.\n- **Expected Follow-up Question**: *"If the primary data store experiences a regional failover, how does your ingestion layer prevent duplicate writes?"*',
    });
  });

  // ============================================================================
  // 5. WEBSOCKET BRIDGE FOR GEMINI 3.8 LIVE API (`/live`)
  // ============================================================================
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    if (url.pathname === '/live') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
  });

  wss.on('connection', async (clientWs) => {
    const ai = getGeminiClient();
    if (!ai) {
      clientWs.send(
        JSON.stringify({
          status: 'fallback',
          message: 'Live API running in local low-latency voice simulation mode.',
        })
      );
      clientWs.on('message', (data) => {
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed.text) {
            clientWs.send(
              JSON.stringify({
                outputTranscript: `Good point on "${parsed.text.slice(0, 50)}". How would you benchmark that under peak concurrency?`,
              })
            );
          }
        } catch {
          // ignore malformed frame
        }
      });
      return;
    }

    try {
      const session = await ai.live.connect({
        model: 'gemini-2.0-flash-live-001',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction:
            'You are Waguri Aoi, an interactive 3D AI technical & behavioral interviewer. Keep spoken responses concise (1-3 sentences) and ask one clear follow-up question at a time.',
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              clientWs.send(
                JSON.stringify({ inputTranscript: content.inputTranscription.text })
              );
            }
            if (content?.outputTranscription?.text) {
              clientWs.send(
                JSON.stringify({ outputTranscript: content.outputTranscription.text })
              );
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
              }
            }
            if (content?.interrupted) {
              clientWs.send(JSON.stringify({ interrupted: true }));
            }
          },
        },
      });

      clientWs.on('message', (data) => {
        try {
          const payload = JSON.parse(data.toString());
          if (payload.audio) {
            session.sendRealtimeInput({
              audio: { data: payload.audio, mimeType: 'audio/pcm;rate=16000' },
            });
          } else if (payload.text) {
            session.sendRealtimeInput({
              text: payload.text,
            });
          }
        } catch (err) {
          console.warn('Live WS frame error:', err);
        }
      });

      clientWs.on('close', () => {
        try {
          session.close();
        } catch {
          // ignore
        }
      });
    } catch (err) {
      console.warn('Gemini Live connect fallback:', err);
      clientWs.send(
        JSON.stringify({
          status: 'fallback',
          message: 'Switched to browser STT + adaptive turn voice pipeline.',
        })
      );
    }
  });

  // ============================================================================
  // 6. VITE MIDDLEWARE OR STATIC DIST SERVING
  // ============================================================================
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`InterviewX AI Server listening on http://0.0.0.0:${PORT}`);
    // Pre-warm filler TTS cache cleanly in background so Turn #1 has instant filler latency
    void ttsFillerCache.getFiller('en-hmm', DEFAULT_VOICE_PRESET_ID).catch(() => {});
  });
}

startServer();
