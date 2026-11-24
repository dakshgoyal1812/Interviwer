import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiKeyPool,
  createEdgeTtsProvider,
  createFishAudioTtsProvider,
  createGoogleCloudTtsProvider,
  createOpenRouterTtsProvider,
  createTtsOrchestrator,
  detectSentenceLanguage,
  loadApiKeysFromEnv,
  normalizeTaggedSentences,
  parseTtsProviderOrder,
} from './ttsProviders.ts';

function fakeAudioBuffer(size = 512, fill = 0x49): Buffer {
  return Buffer.alloc(size, fill);
}

describe('ApiKeyPool & loadApiKeysFromEnv', () => {
  it('loads comma-separated, numbered (_1.._N), and single keys in numeric order while filtering placeholders', () => {
    const keys = loadApiKeysFromEnv(
      {
        OPENROUTER_API_KEYS: 'sk-or-real-a, sk-or-v1-key1',
        OPENROUTER_API_KEY_10: 'sk-or-real-10',
        OPENROUTER_API_KEY_2: 'sk-or-real-2',
        OPENROUTER_API_KEY_1: 'sk-or-real-1',
        OPENROUTER_API_KEY: 'sk-or-real-single',
      },
      {
        listVars: ['OPENROUTER_API_KEYS'],
        numberedPrefixes: ['OPENROUTER_API_KEY_'],
        singleVars: ['OPENROUTER_API_KEY'],
      }
    );

    assert.deepEqual(keys, [
      'sk-or-real-a',
      'sk-or-real-1',
      'sk-or-real-2',
      'sk-or-real-10',
      'sk-or-real-single',
    ]);
  });

  it('rotates round-robin and skips keys placed on cooldown', () => {
    const pool = new ApiKeyPool(['key-a', 'key-b', 'key-c']);
    const now = 1_000_000;
    assert.equal(pool.getNextKey(new Set(), now), 'key-a');
    assert.equal(pool.getNextKey(new Set(), now), 'key-b');

    pool.markCooldown('key-c', { status: 429 }, now);
    // Next round should skip cooled-down key-c and return key-a
    assert.equal(pool.getNextKey(new Set(), now + 100), 'key-a');
    assert.deepEqual(pool.getStatus(now + 100), {
      totalKeys: 3,
      availableKeys: 2,
      inCooldown: 1,
    });
  });
});

describe('OpenRouter TTS provider', () => {
  it('posts response_format=mp3 + instructions + male voice and reads raw binary bytes', async () => {
    const calls: Array<{ url: string; auth: string; body: any }> = [];
    const expectedAudio = fakeAudioBuffer(1024, 0xab);

    const provider = createOpenRouterTtsProvider({
      env: {
        OPENROUTER_API_KEY_1: 'or-key-1',
        OPENROUTER_TTS_MODEL: 'fish-audio/s2.1-pro-free:free',
      },
      fetchImpl: async (url, init) => {
        calls.push({
          url,
          auth: (init?.headers as Record<string, string>)?.Authorization || '',
          body: JSON.parse(String(init?.body || '{}')),
        });
        return new Response(new Uint8Array(expectedAudio), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    });

    const res = await provider.synthesize(
      'Walk me through your indexing choice.',
      'en',
      undefined,
      'warm, encouraging interviewer tone'
    );

    assert.ok(res);
    assert.equal(res.provider, 'openrouter');
    assert.equal(res.mimeType, 'audio/mp3');
    assert.equal(res.audio.length, 1024);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/audio/speech');
    assert.equal(calls[0].auth, 'Bearer or-key-1');
    assert.equal(calls[0].body.model, 'fish-audio/s2.1-pro-free:free');
    assert.equal(calls[0].body.response_format, 'mp3');
    assert.equal(calls[0].body.instructions, 'warm, encouraging interviewer tone');
    assert.equal(calls[0].body.voice, '3d875f1b40184f7c841a050f2d10ec9e');
  });

  it('rejects JSON responses, rotates KeyPool on 429/JSON error, and succeeds on next key', async () => {
    const authOrder: string[] = [];
    const provider = createOpenRouterTtsProvider({
      env: {
        OPENROUTER_API_KEY_1: 'or-key-1',
        OPENROUTER_API_KEY_2: 'or-key-2',
      },
      fetchImpl: async (_url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization || '';
        authOrder.push(auth);
        if (auth === 'Bearer or-key-1') {
          return new Response(JSON.stringify({ error: 'rate limit exceeded' }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(new Uint8Array(fakeAudioBuffer(512)), {
          status: 200,
          headers: { 'content-type': 'audio/mp3' },
        });
      },
    });

    const res = await provider.synthesize('नमस्ते, अपना परिचय दीजिए।', 'hi');
    assert.ok(res);
    assert.deepEqual(authOrder, ['Bearer or-key-1', 'Bearer or-key-2']);
    assert.equal(res.voiceUsed, '6366ea69a97d41ada9eb855a64e56fba');
  });

  it('supports input_references cloning when OPENROUTER_TTS_REF_AUDIO_BASE64 is provided', async () => {
    let sentBody: any = null;
    const provider = createOpenRouterTtsProvider({
      env: {
        OPENROUTER_API_KEY_1: 'or-key-ref',
        OPENROUTER_TTS_REF_AUDIO_BASE64: 'SGVsbG9BdWRpbw==',
        OPENROUTER_TTS_REF_TEXT: 'Sample male voice reference',
      },
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body || '{}'));
        return new Response(new Uint8Array(fakeAudioBuffer(400)), {
          status: 200,
          headers: { 'content-type': 'audio/mp3' },
        });
      },
    });

    const res = await provider.synthesize('Let us begin.', 'en');
    assert.ok(res);
    assert.ok(Array.isArray(sentBody.input_references));
    assert.equal(sentBody.input_references[0].type, 'input_audio');
    assert.equal(
      sentBody.input_references[0].input_audio.data,
      'data:audio/mp3;base64,SGVsbG9BdWRpbw=='
    );
    assert.deepEqual(sentBody.input_references[1], {
      type: 'text',
      text: 'Sample male voice reference',
    });
  });
});

describe('Fish Audio, Google Cloud & Edge TTS providers', () => {
  it('Fish Audio selects distinct Hindi and English male reference_id values', async () => {
    const bodies: any[] = [];
    const provider = createFishAudioTtsProvider({
      env: { FISH_AUDIO_API_KEY: 'fish-key-1' },
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response(new Uint8Array(fakeAudioBuffer(600)), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    });

    const enRes = await provider.synthesize('Hello.', 'en', undefined, 'calm');
    const hiRes = await provider.synthesize('नमस्ते।', 'hi');

    assert.equal(enRes?.voiceUsed, '3d875f1b40184f7c841a050f2d10ec9e');
    assert.equal(hiRes?.voiceUsed, '6366ea69a97d41ada9eb855a64e56fba');
    assert.equal(bodies[0].text, '[calm] Hello.');
    assert.equal(bodies[1].text, 'नमस्ते।');
  });

  it('Google Cloud TTS uses hi-IN-Neural2-B for hi and en-IN-Neural2-B / C for en', async () => {
    const requests: any[] = [];
    const expectedBytes = fakeAudioBuffer(512, 0x77);
    const provider = createGoogleCloudTtsProvider({
      env: { GOOGLE_CLOUD_TTS_API_KEY_1: 'gcp-key-1' },
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ audioContent: expectedBytes.toString('base64') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const hiRes = await provider.synthesize('अब आगे बढ़ते हैं।', 'hi');
    const enResC = await provider.synthesize('Explain Raft consensus.', 'en', 'en-IN-Neural2-C');

    assert.equal(hiRes?.voiceUsed, 'hi-IN-Neural2-B');
    assert.equal(requests[0].voice.languageCode, 'hi-IN');
    assert.equal(requests[0].voice.name, 'hi-IN-Neural2-B');
    assert.equal(enResC?.voiceUsed, 'en-IN-Neural2-C');
    assert.equal(requests[1].voice.languageCode, 'en-IN');
    assert.equal(requests[1].voice.name, 'en-IN-Neural2-C');
  });

  it('Google Cloud TTS supports Bearer OAuth2 access tokens cleanly', async () => {
    let seenAuth = '';
    const expectedBytes = fakeAudioBuffer(400, 0x33);
    const provider = createGoogleCloudTtsProvider({
      env: { GOOGLE_CLOUD_TTS_ACCESS_TOKEN: 'ya29.test-oauth-token' },
      fetchImpl: async (_url, init) => {
        seenAuth = (init?.headers as Record<string, string>)?.Authorization || '';
        return new Response(JSON.stringify({ audioContent: expectedBytes.toString('base64') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const res = await provider.synthesize('नमस्ते।', 'hi');
    assert.ok(res);
    assert.equal(seenAuth, 'Bearer ya29.test-oauth-token');
    assert.equal(res.voiceUsed, 'hi-IN-Neural2-B');
  });

  it('Edge TTS uses hi-IN-MadhurNeural and en-IN-PrabhatNeural defaults', async () => {
    const usedVoices: string[] = [];
    const provider = createEdgeTtsProvider({
      edgeSynthesizeImpl: async (_text, voice) => {
        usedVoices.push(voice);
        return fakeAudioBuffer(512);
      },
    });

    await provider.synthesize('Explain caching.', 'en');
    await provider.synthesize('कैशिंग समझाइए।', 'hi');
    assert.deepEqual(usedVoices, ['en-IN-PrabhatNeural', 'hi-IN-MadhurNeural']);
  });
});

describe('Provider orchestration, auto-fallback & per-sentence language switching', () => {
  it('parses configurable TTS_PROVIDERS order and falls back on error/quota/timeout', async () => {
    assert.deepEqual(parseTtsProviderOrder(undefined), [
      'openrouter',
      'fishaudio',
      'google',
      'edge',
    ]);
    assert.deepEqual(parseTtsProviderOrder('google, edge, openrouter'), [
      'google',
      'edge',
      'openrouter',
    ]);

    const attemptedProviders: string[] = [];
    const orchestrator = createTtsOrchestrator({
      env: {
        TTS_PROVIDERS: 'openrouter,fishaudio,google,edge',
        OPENROUTER_API_KEY_1: 'or-k1',
        FISH_AUDIO_API_KEY_1: 'fish-k1',
        GOOGLE_CLOUD_TTS_API_KEY_1: 'gcp-k1',
      },
      fetchImpl: async (url) => {
        if (url.includes('openrouter.ai')) {
          attemptedProviders.push('openrouter');
          const err = new Error('Timed out');
          err.name = 'TimeoutError';
          throw err;
        }
        if (url.includes('fish.audio')) {
          attemptedProviders.push('fishaudio');
          return new Response('quota exceeded', { status: 402 });
        }
        if (url.includes('texttospeech.googleapis.com')) {
          attemptedProviders.push('google');
          return new Response('server error', { status: 500 });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
      edgeSynthesizeImpl: async (_text, voice) => {
        attemptedProviders.push(`edge:${voice}`);
        return fakeAudioBuffer(640);
      },
    });

    const result = await orchestrator.synthesize(
      'आपका जवाब बहुत अच्छा है।',
      'hi',
      'arjun-in-male',
      'encouraging'
    );

    assert.ok(result);
    assert.equal(result.provider, 'edge');
    assert.equal(result.voiceUsed, 'hi-IN-MadhurNeural');
    assert.deepEqual(attemptedProviders, [
      'openrouter',
      'fishaudio',
      'google',
      'edge:hi-IN-MadhurNeural',
    ]);
  });

  it('detects Devanagari vs English sentences (including mixed technical nouns) and switches voices per sentence', async () => {
    assert.equal(detectSentenceLanguage('Explain horizontal sharding.'), 'en');
    assert.equal(detectSentenceLanguage('अब बताइए कि HashMap कैसे काम करता है?'), 'hi');

    const tagged = normalizeTaggedSentences(
      'Great structure on caching. अब बताइए कि Redis cluster कैसे scale होगा?'
    );
    assert.equal(tagged.length, 2);
    assert.equal(tagged[0].lang, 'en');
    assert.equal(tagged[1].lang, 'hi');

    const seenGoogleVoices: string[] = [];
    const orchestrator = createTtsOrchestrator({
      env: {
        TTS_PROVIDERS: 'google,edge',
        GOOGLE_CLOUD_TTS_API_KEY_1: 'gcp-key',
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        seenGoogleVoices.push(body.voice.name);
        return new Response(
          JSON.stringify({ audioContent: fakeAudioBuffer(400).toString('base64') }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });

    const out = await orchestrator.synthesizeSentences(tagged, 'kabir-in-male-c');
    assert.equal(out.primaryProvider, 'google');
    assert.equal(out.sentences[0].lang, 'en');
    assert.equal(out.sentences[0].voice, 'en-IN-Neural2-C');
    assert.equal(out.sentences[1].lang, 'hi');
    assert.equal(out.sentences[1].voice, 'hi-IN-Neural2-B');
    assert.deepEqual(seenGoogleVoices.sort(), ['en-IN-Neural2-C', 'hi-IN-Neural2-B']);
  });
});
