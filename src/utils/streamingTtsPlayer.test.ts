import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  StreamingTextChunker,
  detectChunkLanguage,
  extractTagsAndSanitizeForTts,
  sanitizeForTts,
} from './speechChunker.ts';
import {
  type AudioContextLike,
  type BufferSourceLike,
  type GainNodeLike,
  StreamingTtsPlayer,
  consumeSseTurnStream,
} from './streamingTtsPlayer.ts';
import { MetaDelimiterStreamSplitter } from '../../streamingTurnService.ts';

function createFakeAudioContext() {
  let fakeTime = 1.0;
  const scheduledStarts: Array<{ when: number; duration: number; stoppedAt?: number }> = [];
  const gainRamps: Array<{ to: number; endTime: number }> = [];
  const liveSources: Array<BufferSourceLike & { _idx: number }> = [];

  const ctx: AudioContextLike = {
    get currentTime() {
      return fakeTime;
    },
    state: 'running',
    destination: {},
    resume: async () => {},
    createGain(): GainNodeLike {
      let val = 1;
      return {
        gain: {
          get value() {
            return val;
          },
          set value(v: number) {
            val = v;
          },
          setValueAtTime(v: number) {
            val = v;
          },
          linearRampToValueAtTime(v: number, endTime: number) {
            val = v;
            gainRamps.push({ to: v, endTime });
          },
          cancelScheduledValues() {},
        },
        connect() {
          return this;
        },
      };
    },
    createAnalyser() {
      return {
        fftSize: 256,
        frequencyBinCount: 128,
        connect() {
          return this;
        },
        getByteFrequencyData() {},
      };
    },
    createBufferSource(): BufferSourceLike {
      const idx = scheduledStarts.length;
      const src: BufferSourceLike & { _idx: number } = {
        _idx: idx,
        buffer: null,
        onended: null,
        connect() {
          return this;
        },
        start(when = fakeTime) {
          scheduledStarts.push({
            when,
            duration: src.buffer?.duration ?? 0.6,
          });
        },
        stop(when = fakeTime) {
          if (scheduledStarts[idx]) {
            scheduledStarts[idx].stoppedAt = when;
          }
        },
      };
      liveSources.push(src);
      return src;
    },
    async decodeAudioData(audioData: ArrayBuffer) {
      // Encode deterministic duration via buffer length: e.g. byteLength / 1000 seconds
      const duration = Math.max(0.4, audioData.byteLength / 1000);
      return { duration };
    },
  };

  return {
    ctx,
    advanceTime: (sec: number) => {
      fakeTime += sec;
    },
    scheduledStarts,
    gainRamps,
    liveSources,
  };
}

describe('sanitizeForTts & extractTagsAndSanitizeForTts', () => {
  it('strips [mood]/[gesture] tags, markdown, links, and emojis while preserving snake_case names', () => {
    const raw =
      '[mood:encouraging] **Strong answer** on `created_at` ordering in [PostgreSQL Docs](https://pg.org)! 🚀😊 [gesture:nod] Next, how do we shard?';
    const out = extractTagsAndSanitizeForTts(raw);

    assert.equal(out.moodHint, 'encouraging');
    assert.equal(out.gestureHint, 'nod');
    assert.equal(
      out.cleanText,
      'Strong answer on created_at ordering in PostgreSQL Docs! Next, how do we shard?'
    );
  });

  it('strips standalone [mood], [gesture], fenced code markers, headings, and lists cleanly', () => {
    const clean = sanitizeForTts(
      '[happy] ### Key Takeaways\n- Use *lock-free* queues\n```ts\nconst x = 1;\n```\n👍 [nod]'
    );
    assert.equal(clean, 'Key Takeaways Use lock-free queues const x = 1;');
  });
});

describe('StreamingTextChunker', () => {
  it('flushes chunk 0 immediately at 6-10 words with a comma, then queues sentence by sentence', () => {
    const chunker = new StreamingTextChunker();

    // First 3 tokens too short to flush
    assert.deepEqual(chunker.push('Great breakdown '), []);
    assert.deepEqual(chunker.push('on indexing '), []);

    // Hits 6 words + comma -> flushes immediately without waiting for sentence end!
    const c0 = chunker.push('and composite keys, we should ');
    assert.equal(c0.length, 1);
    assert.equal(c0[0].index, 0);
    assert.equal(c0[0].text, 'Great breakdown on indexing and composite keys,');
    assert.equal(c0[0].endedWithComma, true);

    // Mid-sentence comma in chunk >= 1 MUST NOT flush early (sentence by sentence after chunk 0!)
    assert.deepEqual(chunker.push('also check cardinality, especially '), []);

    // Sentence terminator completes chunk 1 cleanly
    const c1 = chunker.push('for hot keys. [gesture:nod] अब ');
    assert.equal(c1.length, 1);
    assert.equal(c1[0].index, 1);
    assert.equal(c1[0].text, 'we should also check cardinality, especially for hot keys.');

    // Hindi Devanagari sentence finishes cleanly with danda or flush
    assert.deepEqual(chunker.push('बताइए HashMap कैसे काम करता है'), []);
    const c2 = chunker.push('? ');
    assert.equal(c2.length, 1);
    assert.equal(c2[0].index, 2);
    assert.equal(c2[0].lang, 'hi');
    assert.equal(c2[0].text, 'अब बताइए HashMap कैसे काम करता है?');
  });

  it('holds partial [mood:...] tag near token tail and ignores Node.js / decimals / e.g.', () => {
    const chunker = new StreamingTextChunker();

    assert.deepEqual(chunker.push('[mood:enco'), []);
    const afterTag = chunker.push('uraging] Good start on Node.js v2.1 performance. Next question ');
    assert.equal(afterTag.length, 1);
    assert.equal(afterTag[0].moodHint, 'encouraging');
    assert.equal(afterTag[0].text, 'Good start on Node.js v2.1 performance.');

    const flushed = chunker.flush();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].text, 'Next question');
  });

  it('detects Devanagari vs English script proportions cleanly', () => {
    assert.equal(detectChunkLanguage('Let us discuss Redis clustering.'), 'en');
    assert.equal(detectChunkLanguage('आप Redis clustering कैसे करेंगे?'), 'hi');
  });
});

describe('MetaDelimiterStreamSplitter & SSE parser', () => {
  it('emits tokens before <<<META_JSON>>> immediately even when marker spans chunks', () => {
    const splitter = new MetaDelimiterStreamSplitter();
    let spoken = '';

    spoken += splitter.push('Good answer on sharding. What about <<<META_');
    assert.equal(spoken, 'Good answer on sharding. What about ');

    spoken += splitter.push('JSON>>>{"score_for_answer": 88}');
    assert.equal(spoken, 'Good answer on sharding. What about ');

    const tail = splitter.finish();
    assert.equal(tail.remainingSpoken, '');
    assert.equal(tail.metaRaw, '{"score_for_answer": 88}');
  });

  it('parses SSE events across split network byte chunks', async () => {
    const encoder = new TextEncoder();
    const parts = [
      'event: token\ndata: {"delta":"Hello, "}\n\nev',
      'ent: token\ndata: {"delta":"world."}\n\nevent: meta\ndata: {"score":90}\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of parts) controller.enqueue(encoder.encode(p));
        controller.close();
      },
    });

    const tokens: string[] = [];
    let meta: any = null;
    await consumeSseTurnStream(stream, {
      onToken: (d) => tokens.push(d),
      onMeta: (m) => {
        meta = m;
      },
    });

    assert.deepEqual(tokens, ['Hello, ', 'world.']);
    assert.deepEqual(meta, { score: 90 });
  });
});

describe('StreamingTtsPlayer: gapless playback, prefetch window, barge-in & cached filler', () => {
  it('starts first audio well under 1.5s of first tokens, prefetches <=2 ahead, and schedules 80-150ms pauses', async () => {
    const fakeAudio = createFakeAudioContext();
    const fetchLog: Array<{ url: string; text?: string; aborted: boolean }> = [];

    const player = new StreamingTtsPlayer({
      prefetchAhead: 2,
      naturalPauseMs: 120,
      commaPauseMs: 90,
      createAudioContext: () => fakeAudio.ctx,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const entry = { url, text: body.text, aborted: false };
        fetchLog.push(entry);
        init?.signal?.addEventListener('abort', () => {
          entry.aborted = true;
        });

        await new Promise((r) => setTimeout(r, 25)); // fast 25ms mock TTS synthesis
        return new Response(new Uint8Array(600), {
          status: 200,
          headers: { 'X-TTS-Provider': 'openrouter' },
        });
      },
    });

    player.beginTurnSession({ voicePresetId: 'arjun-in-male', enableRareFillers: false });
    player.markFirstTokenReceived(Date.now());

    // Enqueue 4 chunks immediately
    const chunks = [
      { index: 0, text: 'Great explanation on B-Tree ordering,', lang: 'en' as const, endedWithComma: true },
      { index: 1, text: 'that keeps disk seeks low.', lang: 'en' as const, endedWithComma: false },
      { index: 2, text: 'Now tell me about write amplification.', lang: 'en' as const, endedWithComma: false },
      { index: 3, text: 'अब बताइए LSM tree कब बेहतर है?', lang: 'hi' as const, endedWithComma: false },
    ];
    for (const c of chunks) player.enqueueChunk(c);
    player.markStreamComplete();

    // Wait for first prefetch wave (chunks 0 & 1 should fetch, NOT chunk 3!)
    await new Promise((r) => setTimeout(r, 60));
    const telemetryEarly = player.getTelemetry();
    assert.ok(
      telemetryEarly.firstAudioFromTokenMs !== null && telemetryEarly.firstAudioFromTokenMs < 1500,
      `First audio must start within 1.5s of first tokens; got ${telemetryEarly.firstAudioFromTokenMs}ms`
    );
    assert.ok(
      telemetryEarly.maxConcurrentPrefetches <= 2,
      `Prefetch concurrency must be bounded <= 2, got ${telemetryEarly.maxConcurrentPrefetches}`
    );
    assert.ok(
      !fetchLog.some((f) => f.text?.includes('LSM tree')),
      'Chunk 3 must not prefetch before chunk 1 begins playing'
    );

    // Wait until chunk 2 & 3 finish scheduling cleanly
    await new Promise((r) => setTimeout(r, 1200));

    const telemetryFinal = player.getTelemetry();
    assert.equal(telemetryFinal.chunksScheduled, 4);
    assert.equal(telemetryFinal.scheduledGapsMs.length, 3);
    for (const gapMs of telemetryFinal.scheduledGapsMs) {
      assert.ok(
        gapMs >= 80 && gapMs <= 150,
        `Inter-chunk pause must be strictly within 80-150ms, got ${gapMs}ms`
      );
    }
    assert.equal(telemetryFinal.scheduledGapsMs[0], 90); // commaPauseMs after chunk 0
    assert.equal(telemetryFinal.scheduledGapsMs[1], 120); // naturalPauseMs after sentence
  });

  it('barge-in fades GainNode to 0, stops active sources, aborts pending TTS & clears queue', async () => {
    const fakeAudio = createFakeAudioContext();
    let abortedFetches = 0;
    const states: boolean[] = [];

    const player = new StreamingTtsPlayer({
      prefetchAhead: 2,
      bargeInFadeOutMs: 100,
      createAudioContext: () => fakeAudio.ctx,
      onSpeakingStateChange: (s) => states.push(s),
      fetchImpl: async (_input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        init?.signal?.addEventListener('abort', () => {
          abortedFetches += 1;
        });
        // Chunk 0 completes quickly; Chunk 1 stays in-flight
        const delayMs = body.text?.includes('First chunk') ? 10 : 500;
        await new Promise((r) => setTimeout(r, delayMs));
        return new Response(new Uint8Array(800), { status: 200 });
      },
    });

    const streamAbort = player.beginTurnSession({
      voicePresetId: 'arjun-in-male',
      enableRareFillers: false,
    });
    player.markFirstTokenReceived(Date.now());
    player.enqueueChunk({ index: 0, text: 'First chunk plays,', lang: 'en', endedWithComma: true });
    player.enqueueChunk({ index: 1, text: 'Second chunk in flight.', lang: 'en', endedWithComma: false });
    player.enqueueChunk({ index: 2, text: 'Third chunk never starts.', lang: 'en', endedWithComma: false });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fakeAudio.scheduledStarts.length, 1);

    // User starts speaking -> barge-in!
    player.bargeIn();

    assert.equal(streamAbort.signal.aborted, true, 'LLM SSE stream must abort on barge-in');
    assert.ok(abortedFetches >= 1, 'In-flight prefetches must abort');
    assert.equal(fakeAudio.gainRamps.length, 1);
    assert.equal(fakeAudio.gainRamps[0].to, 0);
    assert.ok(fakeAudio.scheduledStarts[0].stoppedAt !== undefined);
    assert.equal(player.isPlayingOrQueued(), false);
    assert.deepEqual(states, [true, false]);

    // Ensure queued chunk 2 never starts after barge-in
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fakeAudio.scheduledStarts.length, 1);
  });

  it('plays optional rare cached filler only when LLM thinking exceeds fillerDelayMs, and caches across turns', async () => {
    const fakeAudio = createFakeAudioContext();
    let fillerFetchCount = 0;

    const player = new StreamingTtsPlayer({
      fillerDelayMs: 160,
      fillerCooldownMs: 0,
      fillerProbability: 1,
      createAudioContext: () => fakeAudio.ctx,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/api/tts/filler')) {
          fillerFetchCount += 1;
          return new Response(new Uint8Array(450), { status: 200 });
        }
        return new Response(new Uint8Array(600), { status: 200 });
      },
    });

    // Turn 1: slow LLM -> filler triggers after 160ms
    player.beginTurnSession({
      voicePresetId: 'arjun-in-male',
      enableRareFillers: true,
      forceFiller: true,
      langHint: 'en',
    });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(fillerFetchCount, 1);
    assert.equal(player.getTelemetry().fillerPlayed, 'en-hmm');
    assert.equal(fakeAudio.scheduledStarts.length, 1);

    // Turn 2: slow LLM again -> uses RAM cache (0 additional /api/tts/filler HTTP requests!)
    player.beginTurnSession({
      voicePresetId: 'arjun-in-male',
      enableRareFillers: true,
      forceFiller: true,
      langHint: 'en',
    });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(fillerFetchCount, 1);
    assert.equal(player.getTelemetry().fillerPlayed, 'en-hmm');
  });
});
