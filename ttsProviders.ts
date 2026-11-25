import crypto from 'node:crypto';
import fs from 'node:fs';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

export type TtsLang = 'en' | 'hi';
export type TtsProviderId = 'openrouter' | 'fishaudio' | 'google' | 'edge';

export interface TtsAudioResult {
  audio: Buffer;
  mimeType: 'audio/mp3' | 'audio/mpeg' | 'audio/wav';
  provider: TtsProviderId;
  voiceUsed: string;
  model?: string;
}

/**
 * Unified backend TTS provider contract.
 * Implementations never expose credentials outside the server process.
 */
export interface TtsProvider {
  readonly id: TtsProviderId;
  readonly label: string;
  isConfigured(): boolean;
  synthesize(
    text: string,
    lang: TtsLang,
    voice?: string,
    instructions?: string
  ): Promise<TtsAudioResult | null>;
}

export interface TaggedSentence {
  text: string;
  lang: TtsLang;
  instructions?: string;
}

export interface TtsVoicePreset {
  id: string;
  label: string;
  gender: 'male' | 'female';
  description: string;
  voices: Record<
    TtsProviderId,
    {
      en: string;
      hi: string;
    }
  >;
}

export interface PublicVoicePreset {
  id: string;
  label: string;
  gender: 'male' | 'female';
  description: string;
  previewVoices: {
    en: string;
    hi: string;
  };
}

export interface ApiKeyPoolStatus {
  totalKeys: number;
  availableKeys: number;
  inCooldown: number;
}

export interface KeyPoolFailureContext {
  status?: number;
  isQuota?: boolean;
  isTimeout?: boolean;
}

interface PooledKeyEntry {
  key: string;
  cooldownUntil: number;
  usageCount: number;
}

const PLACEHOLDER_KEY_PREFIXES = [
  'sk-or-v1-key',
  'my_',
  'your_',
  'replace_',
  'placeholder',
  'changeme',
];

function isValidApiKeyCandidate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return !PLACEHOLDER_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Loads API keys from comma-separated list vars, numbered prefix vars (`PREFIX_1..N`),
 * and single fallback vars while preserving priority order and deduplicating.
 */
export function loadApiKeysFromEnv(
  env: Record<string, string | undefined>,
  options: {
    listVars?: string[];
    numberedPrefixes?: string[];
    singleVars?: string[];
  }
): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();

  const pushKey = (candidate: string | undefined) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!isValidApiKeyCandidate(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    collected.push(trimmed);
  };

  for (const varName of options.listVars || []) {
    const raw = env[varName];
    if (!raw) continue;
    for (const part of raw.split(',')) {
      pushKey(part);
    }
  }

  for (const prefix of options.numberedPrefixes || []) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^${escaped}(\\d+)$`);
    const numberedKeys = Object.keys(env)
      .map((name) => {
        const match = name.match(regex);
        return match ? { name, index: Number(match[1]) } : null;
      })
      .filter((entry): entry is { name: string; index: number } => entry !== null)
      .sort((a, b) => a.index - b.index);

    for (const entry of numberedKeys) {
      pushKey(env[entry.name]);
    }
  }

  for (const varName of options.singleVars || []) {
    pushKey(env[varName]);
  }

  return collected;
}

/**
 * Generic round-robin API key pool with cooldown tracking on HTTP errors/quota/timeouts.
 */
export class ApiKeyPool {
  private entries: PooledKeyEntry[];
  private cursor = 0;

  constructor(keys: string[]) {
    this.entries = keys
      .map((k) => k.trim())
      .filter(isValidApiKeyCandidate)
      .filter((k, idx, arr) => arr.indexOf(k) === idx)
      .map((key) => ({ key, cooldownUntil: 0, usageCount: 0 }));
  }

  hasKeys(): boolean {
    return this.entries.length > 0;
  }

  size(): number {
    return this.entries.length;
  }

  getNextKey(exclude: Set<string> = new Set(), now = Date.now()): string | null {
    const len = this.entries.length;
    if (len === 0) return null;

    // 1) Prefer an untried key not currently in cooldown.
    for (let offset = 0; offset < len; offset++) {
      const idx = (this.cursor + offset) % len;
      const entry = this.entries[idx];
      if (!exclude.has(entry.key) && entry.cooldownUntil <= now) {
        this.cursor = (idx + 1) % len;
        entry.usageCount += 1;
        return entry.key;
      }
    }

    // 2) Fallback: pick the untried key whose cooldown expires soonest.
    let bestIdx = -1;
    let earliest = Infinity;
    for (let i = 0; i < len; i++) {
      const entry = this.entries[i];
      if (!exclude.has(entry.key) && entry.cooldownUntil < earliest) {
        earliest = entry.cooldownUntil;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const entry = this.entries[bestIdx];
      this.cursor = (bestIdx + 1) % len;
      entry.usageCount += 1;
      return entry.key;
    }

    return null;
  }

  markCooldown(key: string, ctx: KeyPoolFailureContext = {}, now = Date.now()): void {
    const entry = this.entries.find((e) => e.key === key);
    if (!entry) return;

    let cooldownMs = 15_000;
    if (ctx.status === 401 || ctx.status === 402 || ctx.status === 403) {
      cooldownMs = 5 * 60_000;
    } else if (ctx.status === 429 || ctx.isQuota) {
      cooldownMs = 60_000;
    } else if (ctx.isTimeout) {
      cooldownMs = 20_000;
    }
    entry.cooldownUntil = Math.max(entry.cooldownUntil, now + cooldownMs);
  }

  getStatus(now = Date.now()): ApiKeyPoolStatus {
    const availableKeys = this.entries.filter((e) => e.cooldownUntil <= now).length;
    return {
      totalKeys: this.entries.length,
      availableKeys,
      inCooldown: this.entries.length - availableKeys,
    };
  }
}

export const DEFAULT_TTS_PROVIDER_ORDER: TtsProviderId[] = [
  'openrouter',
  'fishaudio',
  'google',
  'edge',
];

export const DEFAULT_VOICE_PRESET_ID = 'arjun-in-male';

/**
 * Verified bilingual EN-IN + HI-IN voice presets across all 4 providers.
 * Male Indian voices are first and default, matching interviewer persona defaults.
 */
export const TTS_VOICE_PRESETS: TtsVoicePreset[] = [
  {
    id: 'arjun-in-male',
    label: 'Arjun — Male (Indian English + Hindi)',
    gender: 'male',
    description: 'Calm, articulate Indian male interviewer voice (Neural2-B / Prabhat + Madhur)',
    voices: {
      openrouter: {
        en: '3d875f1b40184f7c841a050f2d10ec9e', // Karim Mayur (English, Indian Accent, male)
        hi: '6366ea69a97d41ada9eb855a64e56fba', // Bunty (Hindi+English, Indian Accent, male)
      },
      fishaudio: {
        en: '3d875f1b40184f7c841a050f2d10ec9e',
        hi: '6366ea69a97d41ada9eb855a64e56fba',
      },
      google: {
        en: 'en-IN-Neural2-B',
        hi: 'hi-IN-Neural2-B',
      },
      edge: {
        en: 'en-IN-PrabhatNeural',
        hi: 'hi-IN-MadhurNeural',
      },
    },
  },
  {
    id: 'kabir-in-male-c',
    label: 'Kabir — Male Warm (Neural2-C + Hindi)',
    gender: 'male',
    description: 'Warm deep male tone with en-IN-Neural2-C English and clear Hindi',
    voices: {
      openrouter: {
        en: '6366ea69a97d41ada9eb855a64e56fba', // Bunty (EN+HI male)
        hi: '06134e9a49cb4a36997b75402c8a0621', // Rajnish Osho (Hindi male, calm)
      },
      fishaudio: {
        en: '6366ea69a97d41ada9eb855a64e56fba',
        hi: '06134e9a49cb4a36997b75402c8a0621',
      },
      google: {
        en: 'en-IN-Neural2-C',
        hi: 'hi-IN-Neural2-B',
      },
      edge: {
        en: 'en-IN-PrabhatNeural',
        hi: 'hi-IN-MadhurNeural',
      },
    },
  },
  {
    id: 'rohan-pro-male',
    label: 'Rohan — Male Crisp (Technical Lead)',
    gender: 'male',
    description: 'Clear, analytical male voice for technical deep-dives and Hindi prompts',
    voices: {
      openrouter: {
        en: '7cccb9161ca24b13861f77f038aaa97a', // Amir (South Asian EN+HI male)
        hi: '06134e9a49cb4a36997b75402c8a0621',
      },
      fishaudio: {
        en: '7cccb9161ca24b13861f77f038aaa97a',
        hi: '06134e9a49cb4a36997b75402c8a0621',
      },
      google: {
        en: 'en-IN-Neural2-B',
        hi: 'hi-IN-Neural2-B',
      },
      edge: {
        en: 'en-IN-PrabhatNeural',
        hi: 'hi-IN-MadhurNeural',
      },
    },
  },
  {
    id: 'meera-in-female',
    label: 'Meera — Female (Indian English + Hindi)',
    gender: 'female',
    description: 'Expressive Indian female voice option (Neerja + Swara / Neural2-A)',
    voices: {
      openrouter: {
        en: '69eb6788dfae49cbad7ab498f459fb80',
        hi: '69eb6788dfae49cbad7ab498f459fb80',
      },
      fishaudio: {
        en: '69eb6788dfae49cbad7ab498f459fb80',
        hi: '69eb6788dfae49cbad7ab498f459fb80',
      },
      google: {
        en: 'en-IN-Neural2-A',
        hi: 'hi-IN-Neural2-A',
      },
      edge: {
        en: 'en-IN-NeerjaExpressiveNeural',
        hi: 'hi-IN-SwaraNeural',
      },
    },
  },
];

export function getVoicePreset(presetId?: string): TtsVoicePreset {
  if (presetId) {
    const found = TTS_VOICE_PRESETS.find((p) => p.id === presetId);
    if (found) return found;
  }
  return TTS_VOICE_PRESETS[0];
}

export function getPublicVoicePresets(): PublicVoicePreset[] {
  return TTS_VOICE_PRESETS.map((p) => ({
    id: p.id,
    label: p.label,
    gender: p.gender,
    description: p.description,
    previewVoices: {
      en: `${p.voices.google.en} / ${p.voices.edge.en}`,
      hi: `${p.voices.google.hi} / ${p.voices.edge.hi}`,
    },
  }));
}

/**
 * Parses `TTS_PROVIDERS` env var with alias normalization.
 * Falls back to `['openrouter', 'fishaudio', 'google', 'edge']`.
 */
export function parseTtsProviderOrder(raw?: string): TtsProviderId[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_TTS_PROVIDER_ORDER];
  }
  const aliasMap: Record<string, TtsProviderId> = {
    openrouter: 'openrouter',
    'openrouter-tts': 'openrouter',
    fishaudio: 'fishaudio',
    fish: 'fishaudio',
    'fish-audio': 'fishaudio',
    google: 'google',
    googlecloud: 'google',
    'google-cloud': 'google',
    'google-tts': 'google',
    gcp: 'google',
    edge: 'edge',
    msedge: 'edge',
    'edge-tts': 'edge',
    'msedge-tts': 'edge',
  };

  const parsed: TtsProviderId[] = [];
  for (const token of raw.split(',')) {
    const mapped = aliasMap[token.trim().toLowerCase()];
    if (mapped && !parsed.includes(mapped)) {
      parsed.push(mapped);
    }
  }
  return parsed.length > 0 ? parsed : [...DEFAULT_TTS_PROVIDER_ORDER];
}

/**
 * Detects whether a sentence should be spoken with a Hindi (`hi`) or English (`en`) voice.
 * Any sentence with significant Devanagari script (>= 15% of alphabetic letters) is tagged `'hi'`
 * so mixed Devanagari + English technical nouns (e.g. API, React, HashMap) use a bilingual Hindi voice.
 */
export function detectSentenceLanguage(text: string): TtsLang {
  const devanagariMatches = text.match(/[\u0900-\u097F]/g);
  const devanagariCount = devanagariMatches ? devanagariMatches.length : 0;
  if (devanagariCount === 0) return 'en';

  const latinMatches = text.match(/[A-Za-z]/g);
  const latinCount = latinMatches ? latinMatches.length : 0;
  if (latinCount === 0) return 'hi';

  return devanagariCount / (devanagariCount + latinCount) >= 0.15 ? 'hi' : 'en';
}

export function splitIntoSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const parts = cleaned
    .split(/(?<=[.!?।॥])\s+/)
    .flatMap((s) => (s.length > 220 ? s.split(/(?<=,)\s+/) : [s]))
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [cleaned];
}

/**
 * Normalizes LLM-provided tagged sentences or falls back to sentence splitting + Devanagari detection.
 */
export function normalizeTaggedSentences(
  text: string,
  provided?: Array<{ text?: unknown; lang?: unknown; instructions?: unknown }>,
  defaultInstructions?: string
): TaggedSentence[] {
  if (Array.isArray(provided) && provided.length > 0) {
    const cleaned = provided
      .map((item): TaggedSentence | null => {
        const sentenceText = typeof item?.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : '';
        if (!sentenceText) return null;
        const explicitLang = item?.lang === 'hi' || item?.lang === 'en' ? item.lang : undefined;
        // Devanagari script takes precedence if the LLM forgot to tag a Hindi sentence as 'hi'.
        const detected = detectSentenceLanguage(sentenceText);
        const lang: TtsLang = detected === 'hi' ? 'hi' : (explicitLang || detected);
        const instructions =
          typeof item?.instructions === 'string' && item.instructions.trim()
            ? item.instructions.trim()
            : defaultInstructions;
        return instructions ? { text: sentenceText, lang, instructions } : { text: sentenceText, lang };
      })
      .filter((s): s is TaggedSentence => s !== null);

    if (cleaned.length > 0) return cleaned;
  }

  return splitIntoSentences(text).map((sentenceText) => ({
    text: sentenceText,
    lang: detectSentenceLanguage(sentenceText),
    instructions: defaultInstructions,
  }));
}

function isBinaryAudioResponse(resp: Response, buf: Buffer): boolean {
  if (!resp.ok || buf.length < 256) return false;
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') || contentType.startsWith('text/')) {
    return false;
  }
  return true;
}

function isQuotaOrRateLimitText(message: string): boolean {
  return /quota|rate.?limit|exceeded|insufficient|credit|balance/i.test(message);
}

function isFishReferenceIdFormat(voice?: string): boolean {
  return Boolean(voice && /^[0-9a-f]{24,40}$/i.test(voice.trim()));
}

function isEdgeOrGoogleVoiceFormat(voice?: string): boolean {
  return Boolean(voice && /^[a-z]{2}-[A-Z]{2}-/.test(voice.trim()));
}

function extractGoogleLanguageCode(voiceName: string, lang: TtsLang): string {
  const match = voiceName.match(/^([a-z]{2}-[A-Z]{2})-/);
  if (match) return match[1];
  return lang === 'hi' ? 'hi-IN' : 'en-IN';
}

function formatFishTextWithInstructions(text: string, instructions?: string): string {
  if (!instructions) return text;
  const concise = instructions.replace(/[\[\]]/g, '').trim().slice(0, 60);
  if (!concise) return text;
  return `[${concise}] ${text}`;
}

export interface OpenRouterInputReference {
  dataUri: string;
  transcript?: string;
}

function loadOpenRouterInputReference(
  env: Record<string, string | undefined>,
  lang: TtsLang
): OpenRouterInputReference | null {
  const langSuffix = lang === 'hi' ? '_HI' : '_EN';
  const rawBase64 =
    env[`OPENROUTER_TTS_REF_AUDIO_BASE64${langSuffix}`] ||
    env.OPENROUTER_TTS_REF_AUDIO_BASE64;
  const rawPath =
    env[`OPENROUTER_TTS_REF_AUDIO_PATH${langSuffix}`] ||
    env.OPENROUTER_TTS_REF_AUDIO_PATH;
  const transcript =
    env[`OPENROUTER_TTS_REF_TEXT${langSuffix}`] ||
    env.OPENROUTER_TTS_REF_TEXT;

  if (rawBase64 && rawBase64.trim()) {
    const trimmed = rawBase64.trim();
    const dataUri = trimmed.startsWith('data:')
      ? trimmed
      : `data:audio/mp3;base64,${trimmed}`;
    return { dataUri, transcript };
  }

  if (rawPath && rawPath.trim() && fs.existsSync(rawPath.trim())) {
    const bytes = fs.readFileSync(rawPath.trim());
    const ext = rawPath.toLowerCase().endsWith('.wav') ? 'wav' : 'mp3';
    return {
      dataUri: `data:audio/${ext};base64,${bytes.toString('base64')}`,
      transcript,
    };
  }

  return null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type EdgeSynthesizeFn = (text: string, voice: string, timeoutMs: number) => Promise<Buffer | null>;

async function defaultEdgeSynthesize(
  text: string,
  voice: string,
  timeoutMs: number
): Promise<Buffer | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tts = new MsEdgeTTS();
  try {
    const synthPromise = (async () => {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const streamOut = tts.toStream(text) as unknown as
        | { audioStream?: NodeJS.ReadableStream }
        | NodeJS.ReadableStream;
      const audioStream =
        streamOut && typeof streamOut === 'object' && 'audioStream' in streamOut && streamOut.audioStream
          ? streamOut.audioStream
          : (streamOut as NodeJS.ReadableStream);
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        audioStream.on('data', (c: Buffer) => chunks.push(c));
        audioStream.on('end', () => resolve());
        audioStream.on('error', reject);
      });
      const buf = Buffer.concat(chunks);
      return buf.length >= 256 ? buf : null;
    })();

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });

    return await Promise.race([synthPromise, timeoutPromise]);
  } catch (err) {
    console.warn('Edge TTS failed:', err instanceof Error ? err.message : err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      tts.close();
    } catch {
      /* ignore close errors */
    }
  }
}

export interface CreateTtsProvidersOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  edgeSynthesizeImpl?: EdgeSynthesizeFn;
  timeoutMs?: number;
}

/**
 * 1. OpenRouter TTS Provider (`POST https://openrouter.ai/api/v1/audio/speech`).
 * Uses Fish Audio models (`fish-audio/s2.1-pro-free:free`, `fish-audio/s2.1-pro`, `fish-audio/s2-pro`),
 * reads raw binary audio bytes (never `.json()`), passes `instructions`, and supports `input_references`
 * or male Fish Audio voice IDs with automatic KeyPool rotation.
 */
export function createOpenRouterTtsProvider(options: CreateTtsProvidersOptions = {}): TtsProvider & {
  getKeyPoolStatus: () => ApiKeyPoolStatus;
} {
  const env = options.env || process.env;
  const fetchFn = options.fetchImpl || ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? Number(env.TTS_TIMEOUT_MS || 5000);
  const endpoint = `${(env.OPENROUTER_BASE_URL || env.LLM_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/audio/speech`;
  const primaryModel = env.OPENROUTER_TTS_MODEL || 'fish-audio/s2.1-pro';
  const fallbackModels = (env.OPENROUTER_TTS_FALLBACK_MODELS || 'fish-audio/s2-pro,fish-audio/s2.1-pro-free:free')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m && m !== primaryModel);

  const keyPool = new ApiKeyPool(
    loadApiKeysFromEnv(env, {
      listVars: ['OPENROUTER_TTS_API_KEYS', 'OPENROUTER_API_KEYS', 'LLM_API_KEYS'],
      numberedPrefixes: ['OPENROUTER_TTS_API_KEY_', 'OPENROUTER_API_KEY_'],
      singleVars: ['OPENROUTER_TTS_API_KEY', 'OPENROUTER_API_KEY'],
    })
  );

  const resolveVoiceId = (lang: TtsLang, voice?: string): string => {
    if (isFishReferenceIdFormat(voice)) return voice!.trim();
    const envLangVoice = lang === 'hi' ? env.OPENROUTER_TTS_VOICE_HI : env.OPENROUTER_TTS_VOICE_EN;
    if (envLangVoice?.trim()) return envLangVoice.trim();
    if (env.OPENROUTER_TTS_VOICE?.trim()) return env.OPENROUTER_TTS_VOICE.trim();
    return TTS_VOICE_PRESETS[0].voices.openrouter[lang];
  };

  return {
    id: 'openrouter',
    label: 'OpenRouter TTS (Fish Audio)',
    isConfigured: () => keyPool.hasKeys(),
    getKeyPoolStatus: () => keyPool.getStatus(),

    async synthesize(
      text: string,
      lang: TtsLang,
      voice?: string,
      instructions?: string
    ): Promise<TtsAudioResult | null> {
      if (!keyPool.hasKeys() || !text.trim()) return null;

      const resolvedVoice = resolveVoiceId(lang, voice);
      const refAudio = loadOpenRouterInputReference(env, lang);
      const modelsToTry = [primaryModel, ...fallbackModels];
      const triedKeys = new Set<string>();

      for (let attempt = 0; attempt < keyPool.size(); attempt++) {
        const apiKey = keyPool.getNextKey(triedKeys);
        if (!apiKey) break;
        triedKeys.add(apiKey);

        for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
          const model = modelsToTry[mIdx];
          const payload: Record<string, unknown> = {
            model,
            input: text,
            response_format: 'mp3',
          };

          if (refAudio) {
            payload.input_references = [
              { type: 'input_audio', input_audio: { data: refAudio.dataUri } },
              ...(refAudio.transcript ? [{ type: 'text', text: refAudio.transcript }] : []),
            ];
          } else {
            payload.voice = resolvedVoice;
          }

          if (instructions && instructions.trim()) {
            payload.instructions = instructions.trim();
          }

          try {
            const resp = await fetchFn(endpoint, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': env.OPENROUTER_SITE_URL || 'http://localhost:8080',
                'X-Title': 'Interviewer AI',
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(timeoutMs),
            });

            // Always read raw bytes — OpenRouter returns raw binary MP3 stream, not JSON.
            const rawBytes = Buffer.from(await resp.arrayBuffer());
            if (isBinaryAudioResponse(resp, rawBytes)) {
              return {
                audio: rawBytes,
                mimeType: 'audio/mp3',
                provider: 'openrouter',
                voiceUsed: refAudio ? `ref:${lang}` : resolvedVoice,
                model,
              };
            }

            const errSnippet = rawBytes.toString('utf8', 0, Math.min(rawBytes.length, 300));
            const modelNotSupported =
              resp.status === 404 || (resp.status === 400 && /model|not found|unsupported/i.test(errSnippet));

            if (modelNotSupported && mIdx + 1 < modelsToTry.length) {
              continue; // try next fallback model on same key
            }

            keyPool.markCooldown(apiKey, {
              status: resp.status,
              isQuota: isQuotaOrRateLimitText(errSnippet),
            });
            break; // rotate to next key
          } catch (err) {
            const isTimeout = err instanceof Error && err.name === 'TimeoutError';
            keyPool.markCooldown(apiKey, { isTimeout });
            break;
          }
        }
      }

      return null;
    },
  };
}

/**
 * 2. Fish Audio Direct API Provider (`POST https://api.fish.audio/v1/tts`).
 * Supports Hindi + English male `reference_id` selection and KeyPool rotation.
 */
export function createFishAudioTtsProvider(options: CreateTtsProvidersOptions = {}): TtsProvider & {
  getKeyPoolStatus: () => ApiKeyPoolStatus;
} {
  const env = options.env || process.env;
  const fetchFn = options.fetchImpl || ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? Number(env.TTS_TIMEOUT_MS || 5000);
  const baseUrl = (env.FISH_AUDIO_BASE_URL || 'https://api.fish.audio').replace(/\/+$/, '');
  const model = env.FISH_AUDIO_MODEL || 's2-pro';

  const keyPool = new ApiKeyPool(
    loadApiKeysFromEnv(env, {
      listVars: ['FISH_AUDIO_API_KEYS'],
      numberedPrefixes: ['FISH_AUDIO_API_KEY_'],
      singleVars: ['FISH_AUDIO_API_KEY'],
    })
  );

  const resolveReferenceId = (lang: TtsLang, voice?: string): string => {
    if (isFishReferenceIdFormat(voice)) return voice!.trim();
    const envLangRef = lang === 'hi' ? env.FISH_AUDIO_REFERENCE_ID_HI : env.FISH_AUDIO_REFERENCE_ID_EN;
    if (envLangRef?.trim()) return envLangRef.trim();
    return TTS_VOICE_PRESETS[0].voices.fishaudio[lang];
  };

  return {
    id: 'fishaudio',
    label: 'Fish Audio Direct',
    isConfigured: () => keyPool.hasKeys(),
    getKeyPoolStatus: () => keyPool.getStatus(),

    async synthesize(
      text: string,
      lang: TtsLang,
      voice?: string,
      instructions?: string
    ): Promise<TtsAudioResult | null> {
      if (!keyPool.hasKeys() || !text.trim()) return null;

      const referenceId = resolveReferenceId(lang, voice);
      const formattedText =
        env.FISH_AUDIO_INLINE_EMOTION === 'false'
          ? text
          : formatFishTextWithInstructions(text, instructions);
      const triedKeys = new Set<string>();

      for (let attempt = 0; attempt < keyPool.size(); attempt++) {
        const apiKey = keyPool.getNextKey(triedKeys);
        if (!apiKey) break;
        triedKeys.add(apiKey);

        try {
          const resp = await fetchFn(`${baseUrl}/v1/tts`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              model,
            },
            body: JSON.stringify({
              text: formattedText,
              reference_id: referenceId,
              format: 'mp3',
            }),
            signal: AbortSignal.timeout(timeoutMs),
          });

          const rawBytes = Buffer.from(await resp.arrayBuffer());
          if (isBinaryAudioResponse(resp, rawBytes)) {
            return {
              audio: rawBytes,
              mimeType: 'audio/mp3',
              provider: 'fishaudio',
              voiceUsed: referenceId,
              model,
            };
          }

          const errSnippet = rawBytes.toString('utf8', 0, Math.min(rawBytes.length, 300));
          keyPool.markCooldown(apiKey, {
            status: resp.status,
            isQuota: isQuotaOrRateLimitText(errSnippet),
          });
        } catch (err) {
          const isTimeout = err instanceof Error && err.name === 'TimeoutError';
          keyPool.markCooldown(apiKey, { isTimeout });
        }
      }

      return null;
    },
  };
}

interface GoogleServiceAccountCreds {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

function loadGoogleServiceAccount(
  env: Record<string, string | undefined>
): GoogleServiceAccountCreds | null {
  const inlineJson = env.GOOGLE_CLOUD_TTS_SERVICE_ACCOUNT_JSON?.trim();
  const keyFilePath =
    env.GOOGLE_CLOUD_TTS_KEY_FILE?.trim() || env.GOOGLE_APPLICATION_CREDENTIALS?.trim();

  try {
    const raw = inlineJson
      ? inlineJson
      : keyFilePath && fs.existsSync(keyFilePath)
      ? fs.readFileSync(keyFilePath, 'utf8')
      : '';
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GoogleServiceAccountCreds>;
    if (typeof parsed.client_email === 'string' && typeof parsed.private_key === 'string') {
      return {
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
      };
    }
  } catch {
    /* ignore malformed credentials */
  }
  return null;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * 3. Google Cloud Text-to-Speech API Provider.
 * Defaults to verified male Neural2 voices: `hi-IN-Neural2-B` (Hindi) and `en-IN-Neural2-B` (English-India),
 * with support for `en-IN-Neural2-C`, Service Account OAuth2 Bearer tokens, access token pools,
 * and API key pools.
 */
export function createGoogleCloudTtsProvider(options: CreateTtsProvidersOptions = {}): TtsProvider & {
  getKeyPoolStatus: () => ApiKeyPoolStatus;
} {
  const env = options.env || process.env;
  const fetchFn = options.fetchImpl || ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? Number(env.TTS_TIMEOUT_MS || 5000);
  const endpoint = 'https://texttospeech.googleapis.com/v1/text:synthesize';

  const serviceAccount = loadGoogleServiceAccount(env);
  let cachedSaToken: { token: string; expiresAt: number } | null = null;

  const accessTokenPool = new ApiKeyPool(
    loadApiKeysFromEnv(env, {
      listVars: ['GOOGLE_CLOUD_TTS_ACCESS_TOKENS', 'GOOGLE_TTS_ACCESS_TOKENS'],
      numberedPrefixes: ['GOOGLE_CLOUD_TTS_ACCESS_TOKEN_', 'GOOGLE_TTS_ACCESS_TOKEN_'],
      singleVars: ['GOOGLE_CLOUD_TTS_ACCESS_TOKEN', 'GOOGLE_TTS_ACCESS_TOKEN'],
    })
  );

  const keyPool = new ApiKeyPool(
    loadApiKeysFromEnv(env, {
      listVars: ['GOOGLE_CLOUD_TTS_API_KEYS', 'GOOGLE_TTS_API_KEYS', 'GOOGLE_API_KEYS'],
      numberedPrefixes: [
        'GOOGLE_CLOUD_TTS_API_KEY_',
        'GOOGLE_TTS_API_KEY_',
        'GOOGLE_API_KEY_',
      ],
      singleVars: ['GOOGLE_CLOUD_TTS_API_KEY', 'GOOGLE_TTS_API_KEY', 'GOOGLE_API_KEY'],
    })
  );

  const fetchServiceAccountAccessToken = async (): Promise<string | null> => {
    if (!serviceAccount) return null;
    if (cachedSaToken && Date.now() < cachedSaToken.expiresAt - 60_000) {
      return cachedSaToken.token;
    }
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 3600;
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claimSet = base64UrlEncode(
      JSON.stringify({
        iss: serviceAccount.client_email,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
        exp,
        iat,
      })
    );
    const unsigned = `${header}.${claimSet}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = base64UrlEncode(signer.sign(serviceAccount.private_key));
    const assertion = `${unsigned}.${signature}`;

    try {
      const resp = await fetchFn(serviceAccount.token_uri || 'https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) return null;
      const json = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!json.access_token) return null;
      cachedSaToken = {
        token: json.access_token,
        expiresAt: Date.now() + (json.expires_in || 3600) * 1000,
      };
      return cachedSaToken.token;
    } catch {
      return null;
    }
  };

  const resolveGoogleVoice = (lang: TtsLang, voice?: string): string => {
    const trimmed = voice?.trim();
    if (
      trimmed &&
      isEdgeOrGoogleVoiceFormat(trimmed) &&
      (trimmed.includes('Neural2') ||
        trimmed.includes('Wavenet') ||
        trimmed.includes('Standard') ||
        trimmed.includes('Chirp'))
    ) {
      return trimmed;
    }
    const envVoice = lang === 'hi' ? env.GOOGLE_TTS_VOICE_HI : env.GOOGLE_TTS_VOICE_EN;
    if (envVoice?.trim()) return envVoice.trim();
    return lang === 'hi' ? 'hi-IN-Neural2-B' : 'en-IN-Neural2-B';
  };

  const callGoogleEndpoint = async (
    text: string,
    languageCode: string,
    voiceName: string,
    auth: { bearerToken?: string; apiKey?: string }
  ): Promise<{ audio?: Buffer; status: number; errText: string }> => {
    const url = auth.apiKey
      ? `${endpoint}?key=${encodeURIComponent(auth.apiKey)}`
      : endpoint;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (auth.bearerToken) {
      headers.Authorization = `Bearer ${auth.bearerToken}`;
    } else if (auth.apiKey) {
      headers['X-Goog-Api-Key'] = auth.apiKey;
      if (env.GOOGLE_CLOUD_PROJECT?.trim()) {
        headers['X-Goog-User-Project'] = env.GOOGLE_CLOUD_PROJECT.trim();
      }
    }

    const resp = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input: { text },
        voice: { languageCode, name: voiceName },
        audioConfig: { audioEncoding: 'MP3' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return { status: resp.status, errText };
    }

    const data = (await resp.json()) as { audioContent?: string };
    if (!data?.audioContent) {
      return { status: 500, errText: 'missing audioContent' };
    }
    const audio = Buffer.from(data.audioContent, 'base64');
    if (audio.length < 256) {
      return { status: 500, errText: 'audio payload too small' };
    }
    return { audio, status: 200, errText: '' };
  };

  return {
    id: 'google',
    label: 'Google Cloud TTS',
    isConfigured: () => Boolean(serviceAccount) || accessTokenPool.hasKeys() || keyPool.hasKeys(),
    getKeyPoolStatus: () => {
      const k = keyPool.getStatus();
      const t = accessTokenPool.getStatus();
      const saCount = serviceAccount ? 1 : 0;
      return {
        totalKeys: k.totalKeys + t.totalKeys + saCount,
        availableKeys: k.availableKeys + t.availableKeys + saCount,
        inCooldown: k.inCooldown + t.inCooldown,
      };
    },

    async synthesize(
      text: string,
      lang: TtsLang,
      voice?: string
    ): Promise<TtsAudioResult | null> {
      if (!text.trim()) return null;
      const voiceName = resolveGoogleVoice(lang, voice);
      const languageCode = extractGoogleLanguageCode(voiceName, lang);

      // 1) Try Service Account OAuth2 token if configured
      if (serviceAccount) {
        const saToken = await fetchServiceAccountAccessToken();
        if (saToken) {
          try {
            const res = await callGoogleEndpoint(text, languageCode, voiceName, {
              bearerToken: saToken,
            });
            if (res.audio) {
              return { audio: res.audio, mimeType: 'audio/mp3', provider: 'google', voiceUsed: voiceName };
            }
            if (res.status === 401) cachedSaToken = null;
          } catch {
            /* fall through to pools */
          }
        }
      }

      // 2) Try pooled OAuth2 access tokens
      const triedTokens = new Set<string>();
      for (let attempt = 0; attempt < accessTokenPool.size(); attempt++) {
        const bearerToken = accessTokenPool.getNextKey(triedTokens);
        if (!bearerToken) break;
        triedTokens.add(bearerToken);
        try {
          const res = await callGoogleEndpoint(text, languageCode, voiceName, { bearerToken });
          if (res.audio) {
            return { audio: res.audio, mimeType: 'audio/mp3', provider: 'google', voiceUsed: voiceName };
          }
          accessTokenPool.markCooldown(bearerToken, {
            status: res.status,
            isQuota: isQuotaOrRateLimitText(res.errText),
          });
        } catch (err) {
          accessTokenPool.markCooldown(bearerToken, {
            isTimeout: err instanceof Error && err.name === 'TimeoutError',
          });
        }
      }

      // 3) Try pooled API keys
      const triedKeys = new Set<string>();
      for (let attempt = 0; attempt < keyPool.size(); attempt++) {
        const apiKey = keyPool.getNextKey(triedKeys);
        if (!apiKey) break;
        triedKeys.add(apiKey);
        try {
          const res = await callGoogleEndpoint(text, languageCode, voiceName, { apiKey });
          if (res.audio) {
            return { audio: res.audio, mimeType: 'audio/mp3', provider: 'google', voiceUsed: voiceName };
          }
          keyPool.markCooldown(apiKey, {
            status: res.status,
            isQuota: isQuotaOrRateLimitText(res.errText),
          });
        } catch (err) {
          keyPool.markCooldown(apiKey, {
            isTimeout: err instanceof Error && err.name === 'TimeoutError',
          });
        }
      }

      return null;
    },
  };
}

/**
 * 4. Microsoft Edge TTS Fallback Provider (`msedge-tts`).
 * Keyless male defaults: `hi-IN-MadhurNeural` (Hindi) and `en-IN-PrabhatNeural` (English-India).
 */
export function createEdgeTtsProvider(options: CreateTtsProvidersOptions = {}): TtsProvider {
  const env = options.env || process.env;
  const edgeFn = options.edgeSynthesizeImpl || defaultEdgeSynthesize;
  const timeoutMs = options.timeoutMs ?? Number(env.TTS_TIMEOUT_MS || 5000);

  const resolveEdgeVoice = (lang: TtsLang, voice?: string): string => {
    if (isEdgeOrGoogleVoiceFormat(voice) && voice!.endsWith('Neural')) {
      return voice!.trim();
    }
    const envVoice =
      lang === 'hi'
        ? env.EDGE_TTS_VOICE_HI || env.TTS_VOICE_HI_MALE
        : env.EDGE_TTS_VOICE_EN || env.TTS_VOICE_EN_MALE;
    if (envVoice?.trim()) return envVoice.trim();
    return lang === 'hi' ? 'hi-IN-MadhurNeural' : 'en-IN-PrabhatNeural';
  };

  return {
    id: 'edge',
    label: 'Edge TTS',
    isConfigured: () => true,

    async synthesize(
      text: string,
      lang: TtsLang,
      voice?: string
    ): Promise<TtsAudioResult | null> {
      if (!text.trim()) return null;
      const resolvedVoice = resolveEdgeVoice(lang, voice);
      const audio = await edgeFn(text, resolvedVoice, timeoutMs);
      if (!audio || audio.length < 256) return null;
      return {
        audio,
        mimeType: 'audio/mp3',
        provider: 'edge',
        voiceUsed: resolvedVoice,
      };
    },
  };
}

export interface TtsOrchestrator {
  providerOrder: TtsProviderId[];
  synthesize(
    text: string,
    lang: TtsLang,
    voiceOrPreset?: string,
    instructions?: string
  ): Promise<TtsAudioResult | null>;
  synthesizeSentences(
    sentences: TaggedSentence[],
    voicePresetId?: string,
    explicitVoice?: string
  ): Promise<{
    primaryProvider: TtsProviderId | 'browser-fallback';
    sentences: Array<{
      text: string;
      lang: TtsLang;
      audioBase64: string | null;
      mimeType: string;
      provider: TtsProviderId | null;
      voice: string | null;
    }>;
  }>;
  getStatus(): {
    providerOrder: TtsProviderId[];
    providers: Array<{
      id: TtsProviderId;
      label: string;
      configured: boolean;
      keyPool?: ApiKeyPoolStatus;
    }>;
  };
}

/**
 * Creates the multi-provider TTS orchestrator with configurable env provider order,
 * Voice Preset mapping, per-sentence language voice switching, and auto-fallback.
 */
export function createTtsOrchestrator(options: CreateTtsProvidersOptions = {}): TtsOrchestrator {
  const env = options.env || process.env;
  const providerOrder = parseTtsProviderOrder(env.TTS_PROVIDERS);

  const openrouter = createOpenRouterTtsProvider(options);
  const fishaudio = createFishAudioTtsProvider(options);
  const google = createGoogleCloudTtsProvider(options);
  const edge = createEdgeTtsProvider(options);

  const registry: Record<TtsProviderId, TtsProvider> = {
    openrouter,
    fishaudio,
    google,
    edge,
  };

  const resolveVoiceForProvider = (
    providerId: TtsProviderId,
    lang: TtsLang,
    presetId?: string,
    explicitVoice?: string
  ): string | undefined => {
    // Allow direct provider voice/reference ID when explicitly supplied.
    if (explicitVoice && !TTS_VOICE_PRESETS.some((p) => p.id === explicitVoice)) {
      if ((providerId === 'openrouter' || providerId === 'fishaudio') && isFishReferenceIdFormat(explicitVoice)) {
        return explicitVoice;
      }
      if (providerId === 'google' && isEdgeOrGoogleVoiceFormat(explicitVoice) && !explicitVoice.endsWith('Neural')) {
        return explicitVoice;
      }
      if (providerId === 'edge' && isEdgeOrGoogleVoiceFormat(explicitVoice) && explicitVoice.endsWith('Neural')) {
        return explicitVoice;
      }
    }

    const chosenPresetId =
      presetId ||
      (explicitVoice && TTS_VOICE_PRESETS.some((p) => p.id === explicitVoice)
        ? explicitVoice
        : undefined);
    if (!chosenPresetId) {
      return undefined; // Defer to provider .env overrides -> built-in male defaults.
    }

    return getVoicePreset(chosenPresetId).voices[providerId][lang];
  };

  // Lightweight bounded RAM LRU + in-flight dedup for instant repeat-question & hot-phrase playback
  const audioCache = new Map<string, TtsAudioResult>();
  const inFlightTts = new Map<string, Promise<TtsAudioResult | null>>();

  const synthesizeSingle = async (
    text: string,
    lang: TtsLang,
    presetOrVoice?: string,
    instructions?: string,
    explicitVoice?: string
  ): Promise<TtsAudioResult | null> => {
    const cleaned = text.trim();
    if (!cleaned) return null;

    const isPreset = Boolean(presetOrVoice && TTS_VOICE_PRESETS.some((p) => p.id === presetOrVoice));
    const presetId = isPreset ? presetOrVoice : undefined;
    const directVoice = explicitVoice || (!isPreset ? presetOrVoice : undefined);

    const cacheKey = `${providerOrder.join(',')}|${lang}|${presetId || directVoice || 'default'}|${cleaned}`;
    const cached = audioCache.get(cacheKey);
    if (cached) {
      audioCache.delete(cacheKey);
      audioCache.set(cacheKey, cached);
      return cached;
    }
    const existing = inFlightTts.get(cacheKey);
    if (existing) return existing;

    const work = (async (): Promise<TtsAudioResult | null> => {
      for (const providerId of providerOrder) {
        const provider = registry[providerId];
        if (!provider || !provider.isConfigured()) continue;

        const voiceForProvider = resolveVoiceForProvider(
          providerId,
          lang,
          presetId,
          directVoice
        );
        const result = await provider.synthesize(cleaned, lang, voiceForProvider, instructions);
        if (result) {
          audioCache.set(cacheKey, result);
          if (audioCache.size > 64) {
            const oldestKey = audioCache.keys().next().value;
            if (oldestKey) audioCache.delete(oldestKey);
          }
          return result;
        }
      }
      return null;
    })();

    inFlightTts.set(cacheKey, work);
    try {
      return await work;
    } finally {
      inFlightTts.delete(cacheKey);
    }
  };

  return {
    providerOrder,

    synthesize(
      text: string,
      lang: TtsLang,
      voiceOrPreset?: string,
      instructions?: string
    ): Promise<TtsAudioResult | null> {
      return synthesizeSingle(text, lang, voiceOrPreset, instructions);
    },

    async synthesizeSentences(
      sentences: TaggedSentence[],
      voicePresetId?: string,
      explicitVoice?: string
    ) {
      const results = await Promise.all(
        sentences.map(async (sentence) => {
          const result = await synthesizeSingle(
            sentence.text,
            sentence.lang,
            voicePresetId,
            sentence.instructions,
            explicitVoice
          );
          return {
            text: sentence.text,
            lang: sentence.lang,
            audioBase64: result ? result.audio.toString('base64') : null,
            mimeType: result ? result.mimeType : 'audio/mp3',
            provider: result ? result.provider : null,
            voice: result ? result.voiceUsed : null,
          };
        })
      );

      const firstSuccess = results.find((r) => r.provider !== null);
      return {
        primaryProvider: firstSuccess?.provider ?? 'browser-fallback',
        sentences: results,
      };
    },

    getStatus() {
      return {
        providerOrder,
        providers: providerOrder.map((id) => {
          const provider = registry[id];
          const status: {
            id: TtsProviderId;
            label: string;
            configured: boolean;
            keyPool?: ApiKeyPoolStatus;
          } = {
            id,
            label: provider.label,
            configured: provider.isConfigured(),
          };
          if (id === 'openrouter') status.keyPool = openrouter.getKeyPoolStatus();
          if (id === 'fishaudio') status.keyPool = fishaudio.getKeyPoolStatus();
          if (id === 'google') status.keyPool = google.getKeyPoolStatus();
          return status;
        }),
      };
    },
  };
}
