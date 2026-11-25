import type { GestureTag, MoodTag } from './interviewRules';

export type SpeechLang = 'en' | 'hi';

export interface SpeechChunk {
  index: number;
  text: string;
  lang: SpeechLang;
  endedWithComma: boolean;
  moodHint?: MoodTag;
  gestureHint?: GestureTag;
}

export interface SanitizedTtsText {
  cleanText: string;
  moodHint?: MoodTag;
  gestureHint?: GestureTag;
}

const VALID_MOODS: ReadonlySet<MoodTag> = new Set([
  'neutral',
  'happy',
  'relaxed',
  'excited',
  'playful',
  'curious',
  'encouraging',
  'thinking',
  'concerned',
  'sad',
  'surprised',
  'serious',
  'angry',
]);

const VALID_GESTURES: ReadonlySet<GestureTag> = new Set([
  'nod',
  'head_tilt',
  'bow',
  'explain',
  'none',
]);

const NON_TERMINATING_ABBREV_RE =
  /(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|sr|jr|st|no|fig|eq|inc|ltd)\.\s*$/i;

/**
 * Detects spoken language (`hi` vs `en`) from script proportions.
 * Devanagari >= 15% of alphabetic characters selects Hindi so mixed technical terms
 * (e.g. "React", "HashMap") inside Devanagari sentences use a bilingual Hindi voice.
 */
export function detectChunkLanguage(text: string): SpeechLang {
  const devanagariMatches = text.match(/[\u0900-\u097F]/g);
  const devanagariCount = devanagariMatches ? devanagariMatches.length : 0;
  if (devanagariCount === 0) return 'en';

  const latinMatches = text.match(/[A-Za-z]/g);
  const latinCount = latinMatches ? latinMatches.length : 0;
  if (latinCount === 0) return 'hi';

  return devanagariCount / (devanagariCount + latinCount) >= 0.15 ? 'hi' : 'en';
}

/**
 * Strips `[mood]`/`[gesture]` tags, markdown syntax, and emojis before sending text to TTS,
 * while extracting any explicit mood/gesture directive hints for avatar control.
 */
export function extractTagsAndSanitizeForTts(raw: string): SanitizedTtsText {
  let moodHint: MoodTag | undefined;
  let gestureHint: GestureTag | undefined;

  let text = raw.replace(/\[([^\]]{1,48})\]/g, (full, inner: string, offset: number, src: string) => {
    // Preserve markdown link label [text](url) for the link-unwrap pass right below.
    if (src[offset + full.length] === '(') {
      return full;
    }
    const lower = inner.trim().toLowerCase();
    if (lower.startsWith('mood:')) {
      const val = lower.slice(5).trim() as MoodTag;
      if (VALID_MOODS.has(val)) moodHint = val;
    } else if (lower.startsWith('gesture:')) {
      const val = lower.slice(8).trim() as GestureTag;
      if (VALID_GESTURES.has(val)) gestureHint = val;
    } else if (VALID_MOODS.has(lower as MoodTag)) {
      moodHint = lower as MoodTag;
    } else if (VALID_GESTURES.has(lower as GestureTag)) {
      gestureHint = lower as GestureTag;
    }
    return ' ';
  });

  // Unwrap markdown links and strip markdown formatting while preserving snake_case identifiers.
  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[a-zA-Z0-9_-]*\s*/g, ' ')
    .replace(/```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/(^|\s)_{1,2}(?=\S)([^_]+?)(?<=\S)_{1,2}(?=\s|[.,!?;:।॥]|$)/g, '$1$2')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s+/g, '$1')
    .replace(/(^|\n)\s*[-*•]\s+/g, '$1')
    .replace(/(^|\n)\s*\d+\.\s+/g, '$1');

  // Strip emojis, skin-tone modifiers, ZWJ sequences, variation selectors, and leftover symbols.
  text = text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0E\uFE0F\u200D\u20E3]/gu, '')
    .replace(/[*`~]/g, '');

  const cleanText = text.replace(/\s+/g, ' ').trim();
  return { cleanText, moodHint, gestureHint };
}

export function sanitizeForTts(raw: string): string {
  return extractTagsAndSanitizeForTts(raw).cleanText;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

/**
 * Finds the earliest safe sentence terminator index (inclusive, ending after punctuation)
 * requiring trailing whitespace so decimals (`3.14`), dotted names (`Node.js`), and
 * abbreviations (`e.g.`) do not fragment prematurely.
 */
function findFirstSentenceBoundary(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '।' && ch !== '॥') {
      continue;
    }
    const prev = i > 0 ? text[i - 1] : '';
    const next = i + 1 < text.length ? text[i + 1] : '';

    // Skip numeric decimals (3.14) and embedded domain dots (Node.js)
    if (ch === '.' && (/\d/.test(prev) && /\d/.test(next))) continue;
    if (next && !/[\s"')\]”’]/.test(next)) continue;

    // Require whitespace after closing punctuation during active streaming
    let endIdx = i + 1;
    while (endIdx < text.length && /["')\]”’]/.test(text[endIdx])) {
      endIdx++;
    }
    if (endIdx >= text.length || !/\s/.test(text[endIdx])) {
      continue;
    }

    const candidatePrefix = text.slice(0, endIdx);
    if (ch === '.' && NON_TERMINATING_ABBREV_RE.test(candidatePrefix)) {
      continue;
    }
    if (countWords(candidatePrefix) === 0) continue;

    return endIdx;
  }
  return -1;
}

/**
 * Finds a natural clause boundary (comma, semicolon, or colon followed by whitespace)
 * once word count reaches `minWords` (default 6 words), ideal for fast first-chunk TTS.
 */
function findFirstClauseBoundary(
  text: string,
  minWords = 6,
  wordCounter: (prefix: string) => number = countWords
): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== ',' && ch !== ';' && ch !== ':' && ch !== '—') {
      continue;
    }
    const prev = i > 0 ? text[i - 1] : '';
    const next = i + 1 < text.length ? text[i + 1] : '';
    // Skip thousand separators like 1,000 or time ratios like 10:30
    if (/\d/.test(prev) && /\d/.test(next)) continue;
    if (!next || !/\s/.test(next)) continue;

    const prefix = text.slice(0, i + 1);
    if (wordCounter(prefix) >= minWords) {
      return i + 1;
    }
  }
  return -1;
}

export interface StreamingTextChunkerOptions {
  minFirstChunkWordsForComma?: number;
  maxFirstChunkWordsWithoutPunctuation?: number;
}

/**
 * Incrementally transforms streamed LLM text tokens into speakable TTS chunks:
 * - Chunk 0: flushes on first sentence end OR at comma/clause once >= 6 words (~6-10 words).
 * - Chunks 1..N: queued sentence by sentence.
 * - All chunks have [mood]/[gesture] tags, markdown, and emojis stripped cleanly.
 */
export class StreamingTextChunker {
  private rawPending = '';
  private nextChunkIndex = 0;
  private readonly minCommaWords: number;
  private readonly maxUnpunctuatedWords: number;

  constructor(options: StreamingTextChunkerOptions = {}) {
    this.minCommaWords = options.minFirstChunkWordsForComma ?? 6;
    this.maxUnpunctuatedWords = options.maxFirstChunkWordsWithoutPunctuation ?? 26;
  }

  public push(delta: string): SpeechChunk[] {
    if (!delta) return [];
    this.rawPending += delta;
    return this.extractReadyChunks(false);
  }

  public flush(): SpeechChunk[] {
    return this.extractReadyChunks(true);
  }

  public reset(): void {
    this.rawPending = '';
    this.nextChunkIndex = 0;
  }

  private hasUnclosedDirectiveNearTail(): boolean {
    const lastOpen = this.rawPending.lastIndexOf('[');
    if (lastOpen < 0) return false;
    const lastClose = this.rawPending.lastIndexOf(']');
    if (lastClose > lastOpen) return false;
    // Wait briefly if the LLM is mid-tag like `[mood:encour`
    return this.rawPending.length - lastOpen <= 36;
  }

  private extractReadyChunks(isFinalFlush: boolean): SpeechChunk[] {
    if (!isFinalFlush && this.hasUnclosedDirectiveNearTail()) {
      return [];
    }

    const emitted: SpeechChunk[] = [];

    while (this.rawPending.trim().length > 0) {
      const sentenceEnd = findFirstSentenceBoundary(this.rawPending);
      let splitAt = -1;
      let endedWithComma = false;

      if (this.nextChunkIndex === 0) {
        // Check first comma once clean words >= 6 cleanly before sentence end
        const sanitizedSoFar = extractTagsAndSanitizeForTts(this.rawPending);
        const commaBoundaryRaw = findFirstClauseBoundary(
          this.rawPending,
          this.minCommaWords,
          (prefix) => countWords(sanitizeForTts(prefix))
        );

        if (sentenceEnd > 0 && (commaBoundaryRaw < 0 || sentenceEnd <= commaBoundaryRaw)) {
          splitAt = sentenceEnd;
        } else if (commaBoundaryRaw > 0) {
          splitAt = commaBoundaryRaw;
          endedWithComma = true;
        } else if (!isFinalFlush && countWords(sanitizedSoFar.cleanText) >= this.maxUnpunctuatedWords) {
          // Safety valve if an LLM omits punctuation completely across many words
          const lastSpace = this.rawPending.lastIndexOf(' ');
          if (lastSpace > 0) splitAt = lastSpace;
        }
      } else if (sentenceEnd > 0) {
        splitAt = sentenceEnd;
      }

      if (splitAt > 0) {
        const segmentRaw = this.rawPending.slice(0, splitAt);
        this.rawPending = this.rawPending.slice(splitAt).replace(/^\s+/, '');
        const chunk = this.buildChunk(segmentRaw, endedWithComma);
        if (chunk) emitted.push(chunk);
        continue;
      }

      if (isFinalFlush) {
        const tailRaw = this.rawPending;
        this.rawPending = '';
        const chunk = this.buildChunk(tailRaw, false);
        if (chunk) emitted.push(chunk);
      }
      break;
    }

    return emitted;
  }

  private buildChunk(rawSegment: string, endedWithComma: boolean): SpeechChunk | null {
    const { cleanText, moodHint, gestureHint } = extractTagsAndSanitizeForTts(rawSegment);
    if (!cleanText) return null;

    return {
      index: this.nextChunkIndex++,
      text: cleanText,
      lang: detectChunkLanguage(cleanText),
      endedWithComma,
      ...(moodHint ? { moodHint } : {}),
      ...(gestureHint ? { gestureHint } : {}),
    };
  }
}
