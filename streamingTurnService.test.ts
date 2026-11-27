import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MetaDelimiterStreamSplitter,
  parseTrailingMetaJson,
  streamInterviewTurn,
  createFillerCache,
} from './streamingTurnService.ts';
import { INTERVIEWER_PERSONAS } from './src/data/seedData.ts';

describe('streamingTurnService', () => {
  it('parseTrailingMetaJson strips code fences and extracts trailing JSON cleanly', () => {
    const raw = '```json\n{"score_for_answer":88,"mood_tag":"encouraging"}\n```';
    const parsed = parseTrailingMetaJson(raw);
    assert.deepEqual(parsed, { score_for_answer: 88, mood_tag: 'encouraging' });
    assert.equal(parseTrailingMetaJson('not json'), null);
  });

  it('MetaDelimiterStreamSplitter emits spoken deltas before marker and buffers meta', () => {
    const splitter = new MetaDelimiterStreamSplitter();
    const out1 = splitter.push('Great explanation. What about <<<META');
    const out2 = splitter.push('_JSON>>>{"score_for_answer":91}');
    const tail = splitter.finish();

    assert.equal(out1 + out2 + tail.remainingSpoken, 'Great explanation. What about ');
    assert.equal(tail.metaRaw, '{"score_for_answer":91}');
  });

  it('streamInterviewTurn falls back cleanly to deterministic token stream when no API keys exist', async () => {
    const emittedTokens: string[] = [];
    const result = await streamInterviewTurn({
      mode: 'Technical',
      subTopic: 'DBMS',
      difficulty: 'Medium',
      persona: INTERVIEWER_PERSONAS[1],
      currentQuestion: 'How do you order a composite B-Tree index?',
      candidateAnswer:
        'I run EXPLAIN ANALYZE and place equality columns before range columns to optimize index scans and reduce latency.',
      askedQuestions: ['How do you order a composite B-Tree index?'],
      weakTopics: [],
      fallbackNextQuestion: 'What happens to write amplification as index count grows?',
      keyPool: {
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-oss-120b',
        getNextKey: () => null,
        markRateLimited: () => {},
        getStatus: () => ({ configuredKeys: 0 }),
      },
      getGeminiClient: () => null,
      normalizeTurnOutput: (p) => p,
      deterministicTurnEvaluation: ({ candidateAnswer, fallbackNextQuestion }) => ({
        spoken_reply: `Solid point (${candidateAnswer.split(' ').length} words). ${fallbackNextQuestion}`,
        follow_up_question: fallbackNextQuestion,
        mood_tag: 'encouraging',
        gesture_tag: 'nod',
        score_for_answer: 84,
        technical_score: 85,
        difficulty_next: 'Hard',
        topic: 'DBMS',
        strengths: ['Used EXPLAIN ANALYZE'],
        improvements: ['Quantify write amplification'],
      }),
      onToken: (d) => emittedTokens.push(d),
    });

    assert.ok(emittedTokens.join('').includes('Solid point'));
    assert.equal(result.score_for_answer, 84);
    assert.equal(result.follow_up_question, 'What happens to write amplification as index count grows?');
  });

  it('createFillerCache caches synthesized filler audio in RAM across repeated calls', async () => {
    let calls = 0;
    const mockOrchestrator: any = {
      synthesize: async (text: string, lang: 'en' | 'hi') => {
        calls += 1;
        return {
          audio: Buffer.alloc(512, 0xaa),
          mimeType: 'audio/mp3',
          provider: 'edge',
          voiceUsed: lang === 'hi' ? 'hi-IN-MadhurNeural' : 'en-IN-PrabhatNeural',
          text,
        };
      },
    };

    const cache = createFillerCache(mockOrchestrator);
    const first = await cache.getFiller('en-hmm', 'arjun-in-male');
    const second = await cache.getFiller('en-hmm', 'arjun-in-male');

    assert.ok(first);
    assert.ok(second);
    assert.equal(calls, 1);
    assert.equal(cache.size(), 1);
  });
});
