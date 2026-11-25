import type { SpeechChunk, SpeechLang } from './speechChunker';
import { audioLipSyncBridge, getSharedAudioContext, getSharedAnalyser } from './audioLipSyncBridge';

export interface AudioBufferLike {
  readonly duration: number;
}

export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): void;
  linearRampToValueAtTime(value: number, endTime: number): void;
  cancelScheduledValues?(cancelTime: number): void;
}

export interface GainNodeLike {
  readonly gain: AudioParamLike;
  connect(destination: unknown): unknown;
  disconnect?(): void;
}

export interface AnalyserNodeLike {
  fftSize: number;
  readonly frequencyBinCount: number;
  connect(destination: unknown): unknown;
  getByteFrequencyData(array: Uint8Array): void;
  disconnect?(): void;
}

export interface BufferSourceLike {
  buffer: AudioBufferLike | null;
  onended: (() => void) | null;
  connect(destination: unknown): unknown;
  start(when?: number): void;
  stop(when?: number): void;
  disconnect?(): void;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  resume(): Promise<void>;
  createGain(): GainNodeLike;
  createAnalyser(): AnalyserNodeLike;
  createBufferSource(): BufferSourceLike;
  decodeAudioData(audioData: ArrayBuffer): Promise<AudioBufferLike>;
}

export interface StreamingTtsTelemetry {
  sessionId: number;
  firstTokenAtMs: number | null;
  firstChunkQueuedAtMs: number | null;
  firstAudioScheduledAtMs: number | null;
  firstAudioFromTokenMs: number | null;
  chunksEnqueued: number;
  chunksScheduled: number;
  maxConcurrentPrefetches: number;
  scheduledGapsMs: number[];
  fillerPlayed: string | null;
  bargeInCount: number;
  lastProvider: string | null;
}

export interface StreamingTtsPlayerOptions {
  /** Strictly bounded to 1-2 chunks ahead of current playback (default 2). */
  prefetchAhead?: number;
  /** Natural pause between sentence chunks clamped to [80, 150] ms (default 120 ms). */
  naturalPauseMs?: number;
  /** Brief clause pause after comma chunk clamped to [80, 150] ms (default 90 ms). */
  commaPauseMs?: number;
  /** Linear gain ramp-down duration on barge-in (default 100 ms). */
  bargeInFadeOutMs?: number;
  /** Delay before playing rare cached thinking filler (default 420 ms). */
  fillerDelayMs?: number;
  /** Cooldown between rare fillers so they never fire every turn (default 28000 ms). */
  fillerCooldownMs?: number;
  /** Probability [0..1] of playing rare cached filler when LLM waits (default 0.3). */
  fillerProbability?: number;
  /** Custom AudioContext factory (defaults to browser AudioContext). */
  createAudioContext?: () => AudioContextLike;
  /** Custom fetch function for `/api/tts/chunk` and `/api/tts/filler`. */
  fetchImpl?: typeof fetch;
  /** Custom random generator [0..1) for deterministic testing. */
  randomFn?: () => number;
  /** Callback to pump avatar lip-sync amplitude [0..1]. */
  onLipSyncVolume?: (volume: number) => void;
  /** Optional callback receiving raw frequency FFT bins and volume from the AnalyserNode. */
  onLipSyncFreqData?: (freqData: Uint8Array, volume: number) => void;
  /** Callback when audio starts or finishes speaking cleanly. */
  onSpeakingStateChange?: (isSpeaking: boolean) => void;
  /** Optional browser fallback speaker when server returns no audio for a chunk. */
  onBrowserFallbackChunk?: (chunk: SpeechChunk) => Promise<void>;
}

interface QueuedChunkItem {
  chunk: SpeechChunk;
  voicePresetId: string;
  instructions?: string;
  status: 'pending' | 'fetching' | 'ready' | 'failed';
  audioBuffer?: AudioBufferLike;
  abortController?: AbortController;
}

function clampPauseMs(ms: number): number {
  return Math.max(80, Math.min(150, ms));
}

function createDefaultAudioContext(): AudioContextLike {
  const Ctor =
    (globalThis as unknown as { AudioContext?: new () => AudioContextLike }).AudioContext ||
    (globalThis as unknown as { webkitAudioContext?: new () => AudioContextLike })
      .webkitAudioContext;
  if (!Ctor) {
    throw new Error('Web Audio API AudioContext is unavailable in this environment');
  }
  return new Ctor();
}

/**
 * Gapless Web Audio streaming TTS controller with bounded prefetch (1-2 chunks ahead),
 * 80-150ms sample-accurate inter-chunk pauses, rare cached thinking fillers, and fade-out barge-in.
 */
export class StreamingTtsPlayer {
  private readonly prefetchAhead: number;
  private readonly naturalPauseMs: number;
  private readonly commaPauseMs: number;
  private readonly bargeInFadeOutMs: number;
  private readonly fillerDelayMs: number;
  private readonly fillerCooldownMs: number;
  private readonly fillerProbability: number;
  private readonly createAudioContextFn: () => AudioContextLike;
  private readonly fetchFn: typeof fetch;
  private readonly randomFn: () => number;
  private readonly onLipSyncVolume?: (vol: number) => void;
  private readonly onLipSyncFreqData?: (freqData: Uint8Array, vol: number) => void;
  private readonly onSpeakingStateChange?: (speaking: boolean) => void;
  private readonly onBrowserFallbackChunk?: (chunk: SpeechChunk) => Promise<void>;

  private audioCtx: AudioContextLike | null = null;
  private masterGain: GainNodeLike | null = null;
  private analyser: AnalyserNodeLike | null = null;

  private sessionId = 0;
  private streamAbortController: AbortController | null = null;
  private queue: QueuedChunkItem[] = [];
  private streamCompleted = true;
  private scheduleCursor = 0;
  private currentlyPlayingIndex = -1;
  private scheduledTimelineEndSec = 0;
  private lastScheduledChunk: SpeechChunk | null = null;
  private inFlightPrefetches = 0;

  private activeSources = new Set<BufferSourceLike>();
  private playingStartTimers = new Set<ReturnType<typeof setTimeout>>();
  private fillerTimer: ReturnType<typeof setTimeout> | null = null;
  private fillerEndTimeSec = 0;
  private lastFillerPlayedAtMs = -Infinity;
  private fillerMemoryCache = new Map<string, AudioBufferLike>();
  private fillerBytesCache = new Map<string, ArrayBuffer>();

  private lipSyncRaf = 0;
  private isSpeakingActive = false;
  private voicePresetId = 'arjun-in-male';
  private defaultInstructions: string | undefined;

  private telemetry: StreamingTtsTelemetry = {
    sessionId: 0,
    firstTokenAtMs: null,
    firstChunkQueuedAtMs: null,
    firstAudioScheduledAtMs: null,
    firstAudioFromTokenMs: null,
    chunksEnqueued: 0,
    chunksScheduled: 0,
    maxConcurrentPrefetches: 0,
    scheduledGapsMs: [],
    fillerPlayed: null,
    bargeInCount: 0,
    lastProvider: null,
  };

  constructor(options: StreamingTtsPlayerOptions = {}) {
    this.prefetchAhead = Math.max(1, Math.min(2, options.prefetchAhead ?? 2));
    this.naturalPauseMs = clampPauseMs(options.naturalPauseMs ?? 120);
    this.commaPauseMs = clampPauseMs(options.commaPauseMs ?? 90);
    this.bargeInFadeOutMs = Math.max(30, Math.min(300, options.bargeInFadeOutMs ?? 100));
    this.fillerDelayMs = Math.max(150, options.fillerDelayMs ?? 420);
    this.fillerCooldownMs = options.fillerCooldownMs ?? 28_000;
    this.fillerProbability = Math.max(0, Math.min(1, options.fillerProbability ?? 0.3));
    this.createAudioContextFn = options.createAudioContext || createDefaultAudioContext;
    this.fetchFn = options.fetchImpl || ((input, init) => globalThis.fetch(input, init));
    this.randomFn = options.randomFn || Math.random;
    this.onLipSyncVolume = options.onLipSyncVolume;
    this.onLipSyncFreqData = options.onLipSyncFreqData;
    this.onSpeakingStateChange = options.onSpeakingStateChange;
    this.onBrowserFallbackChunk = options.onBrowserFallbackChunk;
  }

  public getTelemetry(): StreamingTtsTelemetry {
    return {
      ...this.telemetry,
      scheduledGapsMs: [...this.telemetry.scheduledGapsMs],
    };
  }

  public isPlayingOrQueued(): boolean {
    return (
      this.isSpeakingActive ||
      this.activeSources.size > 0 ||
      this.queue.some((item) => item.status === 'pending' || item.status === 'fetching') ||
      this.scheduleCursor < this.queue.length
    );
  }

  /**
   * Starts a fresh utterance turn session, returning an AbortController that cancels
   * the upstream LLM SSE stream on barge-in. Optionally schedules a rare cached filler
   * if LLM thinking exceeds `fillerDelayMs`.
   */
  public beginTurnSession(config: {
    voicePresetId: string;
    instructions?: string;
    enableRareFillers?: boolean;
    forceFiller?: boolean;
    langHint?: SpeechLang;
  }): AbortController {
    this.clearCurrentAudio({ fadeOutMs: 40, countAsBargeIn: false });

    this.sessionId += 1;
    const mySessionId = this.sessionId;
    this.voicePresetId = config.voicePresetId || 'arjun-in-male';
    this.defaultInstructions = config.instructions;

    this.queue = [];
    this.streamCompleted = false;
    this.scheduleCursor = 0;
    this.currentlyPlayingIndex = -1;
    this.scheduledTimelineEndSec = 0;
    this.lastScheduledChunk = null;
    this.inFlightPrefetches = 0;
    this.fillerEndTimeSec = 0;

    this.telemetry = {
      sessionId: mySessionId,
      firstTokenAtMs: null,
      firstChunkQueuedAtMs: null,
      firstAudioScheduledAtMs: null,
      firstAudioFromTokenMs: null,
      chunksEnqueued: 0,
      chunksScheduled: 0,
      maxConcurrentPrefetches: 0,
      scheduledGapsMs: [],
      fillerPlayed: null,
      bargeInCount: this.telemetry.bargeInCount,
      lastProvider: null,
    };

    this.streamAbortController = new AbortController();

    // Pre-warm audio context & optionally schedule rare thinking filler
    this.ensureAudioGraph().catch(() => {});

    if (config.enableRareFillers !== false) {
      const now = Date.now();
      const cooldownElapsed = now - this.lastFillerPlayedAtMs >= this.fillerCooldownMs;
      const roll = config.forceFiller ? true : cooldownElapsed && this.randomFn() < this.fillerProbability;

      if (roll) {
        this.fillerTimer = setTimeout(() => {
          this.fillerTimer = null;
          if (this.sessionId !== mySessionId || this.telemetry.firstAudioScheduledAtMs !== null) {
            return;
          }
          const fillerId = config.langHint === 'hi' ? 'hi-achha' : 'en-hmm';
          void this.playCachedFiller(mySessionId, fillerId, this.voicePresetId);
        }, this.fillerDelayMs);
      }
    }

    return this.streamAbortController;
  }

  public markFirstTokenReceived(timestampMs = Date.now()): void {
    if (this.telemetry.firstTokenAtMs === null) {
      this.telemetry.firstTokenAtMs = timestampMs;
    }
  }

  /**
   * Queues a sanitized sentence/clause chunk immediately and starts bounded prefetching.
   */
  public enqueueChunk(chunk: SpeechChunk, instructions?: string): void {
    const activeSession = this.sessionId;
    if (activeSession === 0 || !chunk.text.trim()) return;

    if (this.telemetry.firstChunkQueuedAtMs === null) {
      this.telemetry.firstChunkQueuedAtMs = Date.now();
    }
    this.telemetry.chunksEnqueued += 1;

    this.queue.push({
      chunk,
      voicePresetId: this.voicePresetId,
      instructions: instructions ?? this.defaultInstructions,
      status: 'pending',
    });

    this.pumpPrefetch(activeSession);
  }

  /**
   * Marks that the LLM token stream has completed (no more chunks will arrive).
   */
  public markStreamComplete(): void {
    this.streamCompleted = true;
    this.checkIfPlaybackFinished(this.sessionId);
  }

  /**
   * Smoothly fades out active audio, stops scheduled nodes, aborts fetches & LLM SSE stream,
   * clears queued chunks, and resets avatar state to idle/listening.
   */
  public bargeIn(): void {
    this.clearCurrentAudio({ fadeOutMs: this.bargeInFadeOutMs, countAsBargeIn: true });
  }

  private clearCurrentAudio(opts: { fadeOutMs: number; countAsBargeIn: boolean }): void {
    const hadActiveOrQueued = this.isPlayingOrQueued() || Boolean(this.streamAbortController);
    if (opts.countAsBargeIn && hadActiveOrQueued) {
      this.telemetry.bargeInCount += 1;
    }

    this.sessionId += 1;

    if (this.fillerTimer) {
      clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }

    if (this.streamAbortController) {
      try {
        this.streamAbortController.abort();
      } catch {
        /* ignore */
      }
      this.streamAbortController = null;
    }

    for (const item of this.queue) {
      item.abortController?.abort();
    }
    this.queue = [];
    this.streamCompleted = true;
    this.scheduleCursor = 0;
    this.currentlyPlayingIndex = -1;
    this.inFlightPrefetches = 0;

    for (const t of this.playingStartTimers) {
      clearTimeout(t);
    }
    this.playingStartTimers.clear();

    if (this.lipSyncRaf) {
      cancelAnimationFrame(this.lipSyncRaf);
      this.lipSyncRaf = 0;
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }

    const activeSourcesSnapshot = Array.from(this.activeSources);
    this.activeSources.clear();

    if (this.audioCtx && this.masterGain && activeSourcesSnapshot.length > 0) {
      const ctx = this.audioCtx;
      const gainNode = this.masterGain;
      const now = ctx.currentTime;
      const fadeSec = opts.fadeOutMs / 1000;

      gainNode.gain.cancelScheduledValues?.(now);
      gainNode.gain.setValueAtTime(gainNode.gain.value, now);
      gainNode.gain.linearRampToValueAtTime(0, now + fadeSec);

      for (const src of activeSourcesSnapshot) {
        src.onended = null;
        try {
          src.stop(now + fadeSec + 0.015);
        } catch {
          /* already stopped */
        }
      }
      // Replace gain node cleanly for next turn so a stale linearRamp never mutes future speech
      const oldGain = gainNode;
      setTimeout(() => {
        try {
          oldGain.disconnect?.();
        } catch {
          /* ignore */
        }
      }, Math.ceil(opts.fadeOutMs + 40));
      this.masterGain = null;
      this.analyser = null;
    } else {
      for (const src of activeSourcesSnapshot) {
        src.onended = null;
        try {
          src.stop(0);
        } catch {
          /* ignore */
        }
      }
    }

    audioLipSyncBridge.reset();
    this.onLipSyncVolume?.(0);
    this.onLipSyncFreqData?.(new Uint8Array(0), 0);
    if (this.isSpeakingActive) {
      this.isSpeakingActive = false;
      this.onSpeakingStateChange?.(false);
    }
  }

  private async ensureAudioGraph(): Promise<AudioContextLike> {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = (typeof window !== 'undefined' ? getSharedAudioContext() : this.createAudioContextFn()) as any;
      this.masterGain = null;
      this.analyser = null;
    }
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => {});
    }
    if (!this.masterGain || !this.analyser) {
      const gain = this.audioCtx.createGain();
      gain.gain.setValueAtTime(1, this.audioCtx.currentTime);
      const usingSharedCtx =
        typeof window !== 'undefined' && this.audioCtx === (getSharedAudioContext() as unknown);
      const analyser = (
        usingSharedCtx ? getSharedAnalyser() : this.audioCtx.createAnalyser()
      ) as any;
      analyser.fftSize = 512;
      analyser.minDecibels = -78;
      analyser.maxDecibels = -14;
      analyser.smoothingTimeConstant = 0.2;
      gain.connect(analyser);
      if (!usingSharedCtx) {
        analyser.connect(this.audioCtx.destination);
      }
      this.masterGain = gain;
      this.analyser = analyser;
    }
    return this.audioCtx;
  }

  private pumpPrefetch(activeSession: number): void {
    if (this.sessionId !== activeSession) return;

    // Strictly bounded window: fetch up to `prefetchAhead` (1-2) chunks ahead of current playback.
    const maxAllowedIndex =
      this.currentlyPlayingIndex < 0
        ? Math.max(1, this.prefetchAhead) - 1
        : this.currentlyPlayingIndex + this.prefetchAhead;

    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i];
      if (item.chunk.index > maxAllowedIndex) break;
      if (item.status === 'pending') {
        void this.fetchAndDecodeChunk(activeSession, item);
      }
    }
  }

  private async fetchAndDecodeChunk(activeSession: number, item: QueuedChunkItem): Promise<void> {
    if (this.sessionId !== activeSession || item.status !== 'pending') return;

    item.status = 'fetching';
    item.abortController = new AbortController();
    this.inFlightPrefetches += 1;
    if (this.inFlightPrefetches > this.telemetry.maxConcurrentPrefetches) {
      this.telemetry.maxConcurrentPrefetches = this.inFlightPrefetches;
    }

    try {
      const resp = await this.fetchFn('/api/tts/chunk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: item.chunk.text,
          lang: item.chunk.lang,
          voicePresetId: item.voicePresetId,
          instructions: item.instructions,
        }),
        signal: item.abortController.signal,
      });

      if (this.sessionId !== activeSession) return;

      const providerHeader = resp.headers?.get?.('X-TTS-Provider');
      if (providerHeader) this.telemetry.lastProvider = providerHeader;

      if (resp.status === 204 || !resp.ok) {
        item.status = 'failed';
      } else {
        const audioBytes = await resp.arrayBuffer();
        if (this.sessionId !== activeSession) return;
        const ctx = await this.ensureAudioGraph();
        if (this.sessionId !== activeSession) return;
        item.audioBuffer = await ctx.decodeAudioData(audioBytes.slice(0));
        item.status = 'ready';
      }
    } catch {
      item.status = 'failed';
    } finally {
      this.inFlightPrefetches = Math.max(0, this.inFlightPrefetches - 1);
      item.abortController = undefined;
    }

    if (this.sessionId === activeSession) {
      await this.scheduleReadySequentialChunks(activeSession);
    }
  }

  private async scheduleReadySequentialChunks(activeSession: number): Promise<void> {
    if (this.sessionId !== activeSession) return;

    while (this.scheduleCursor < this.queue.length) {
      if (this.sessionId !== activeSession) return;
      const item = this.queue[this.scheduleCursor];

      if (item.status === 'pending' || item.status === 'fetching') {
        break; // Maintain strict sequential order
      }

      this.scheduleCursor += 1;

      if (item.status === 'failed' || !item.audioBuffer) {
        if (this.onBrowserFallbackChunk) {
          if (!this.isSpeakingActive) {
            this.isSpeakingActive = true;
            this.onSpeakingStateChange?.(true);
          }
          audioLipSyncBridge.setSpeaking(true);
          await this.onBrowserFallbackChunk(item.chunk).catch(() => {});
        }
        this.lastScheduledChunk = item.chunk;
        this.currentlyPlayingIndex = item.chunk.index;
        this.pumpPrefetch(activeSession);
        continue;
      }

      const ctx = await this.ensureAudioGraph();
      if (this.sessionId !== activeSession || !this.masterGain) return;

      if (this.fillerTimer) {
        clearTimeout(this.fillerTimer);
        this.fillerTimer = null;
      }

      const now = ctx.currentTime;
      const minStartSec = now + 0.012;
      let startAt = minStartSec;

      if (this.telemetry.chunksScheduled === 0) {
        // First LLM audio chunk: start right away (or cleanly after a playing filler + 85ms pause)
        if (this.fillerEndTimeSec > now) {
          startAt = Math.max(minStartSec, this.fillerEndTimeSec + 0.085);
        }
      } else {
        const pauseSec =
          (this.lastScheduledChunk?.endedWithComma ? this.commaPauseMs : this.naturalPauseMs) / 1000;
        const targetStart = this.scheduledTimelineEndSec + pauseSec;
        startAt = Math.max(minStartSec, targetStart);
        this.telemetry.scheduledGapsMs.push(
          Math.round((startAt - this.scheduledTimelineEndSec) * 1000)
        );
      }

      const src = ctx.createBufferSource();
      src.buffer = item.audioBuffer;
      src.connect(this.masterGain);

      this.activeSources.add(src);
      src.onended = () => {
        this.activeSources.delete(src);
        if (this.sessionId !== activeSession) return;
        this.checkIfPlaybackFinished(activeSession);
      };

      src.start(startAt);
      this.scheduledTimelineEndSec = startAt + item.audioBuffer.duration;
      this.lastScheduledChunk = item.chunk;
      this.telemetry.chunksScheduled += 1;

      if (this.telemetry.firstAudioScheduledAtMs === null) {
        const scheduledNow = Date.now();
        this.telemetry.firstAudioScheduledAtMs = scheduledNow;
        if (this.telemetry.firstTokenAtMs !== null) {
          this.telemetry.firstAudioFromTokenMs = Math.max(
            0,
            scheduledNow - this.telemetry.firstTokenAtMs
          );
        }
      }

      if (!this.isSpeakingActive) {
        this.isSpeakingActive = true;
        this.onSpeakingStateChange?.(true);
        this.startLipSyncLoop(activeSession);
      }

      // Advance `currentlyPlayingIndex` accurately as each scheduled buffer starts playing
      const delayUntilPlayMs = Math.max(0, (startAt - now) * 1000);
      if (delayUntilPlayMs <= 15) {
        this.currentlyPlayingIndex = item.chunk.index;
        this.pumpPrefetch(activeSession);
      } else {
        const t = setTimeout(() => {
          this.playingStartTimers.delete(t);
          if (this.sessionId !== activeSession) return;
          if (item.chunk.index > this.currentlyPlayingIndex) {
            this.currentlyPlayingIndex = item.chunk.index;
            this.pumpPrefetch(activeSession);
          }
        }, delayUntilPlayMs);
        this.playingStartTimers.add(t);
      }
    }

    this.checkIfPlaybackFinished(activeSession);
  }

  private async playCachedFiller(
    activeSession: number,
    fillerId: string,
    voicePresetId: string
  ): Promise<void> {
    if (this.sessionId !== activeSession) return;
    const cacheKey = `${voicePresetId}:${fillerId}`;

    try {
      const ctx = await this.ensureAudioGraph();
      if (this.sessionId !== activeSession || !this.masterGain) return;

      let buf = this.fillerMemoryCache.get(cacheKey);
      if (!buf) {
        let bytes = this.fillerBytesCache.get(cacheKey);
        if (!bytes) {
          const resp = await this.fetchFn(
            `/api/tts/filler?fillerId=${encodeURIComponent(fillerId)}&presetId=${encodeURIComponent(voicePresetId)}`,
            { signal: this.streamAbortController?.signal }
          );
          if (!resp.ok || resp.status === 204) return;
          bytes = await resp.arrayBuffer();
          this.fillerBytesCache.set(cacheKey, bytes);
        }
        buf = await ctx.decodeAudioData(bytes.slice(0));
        this.fillerMemoryCache.set(cacheKey, buf);
      }

      // Check again after async fetch/decode: skip filler if real LLM speech already arrived!
      if (this.sessionId !== activeSession || this.telemetry.firstAudioScheduledAtMs !== null) {
        return;
      }

      const startAt = ctx.currentTime + 0.01;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.masterGain);
      this.activeSources.add(src);
      src.onended = () => {
        this.activeSources.delete(src);
        if (this.sessionId === activeSession) {
          this.checkIfPlaybackFinished(activeSession);
        }
      };

      src.start(startAt);
      this.fillerEndTimeSec = startAt + buf.duration;
      this.lastFillerPlayedAtMs = Date.now();
      this.telemetry.fillerPlayed = fillerId;

      if (!this.isSpeakingActive) {
        this.isSpeakingActive = true;
        this.onSpeakingStateChange?.(true);
        this.startLipSyncLoop(activeSession);
      }
    } catch {
      /* Filler is strictly optional — ignore errors silently */
    }
  }

  private startLipSyncLoop(activeSession: number): void {
    if (this.lipSyncRaf || typeof requestAnimationFrame !== 'function') return;
    const freqData = this.analyser
      ? new Uint8Array(this.analyser.frequencyBinCount)
      : new Uint8Array(64);

    const step = () => {
      if (this.sessionId !== activeSession || !this.isSpeakingActive || !this.analyser) {
        this.lipSyncRaf = 0;
        return;
      }
      this.analyser.getByteFrequencyData(freqData);
      const sampleRate = (this.audioCtx as any)?.sampleRate || 44100;
      const vol = audioLipSyncBridge.processSpeechBandRms(freqData, sampleRate);
      audioLipSyncBridge.setFrame(vol, freqData, true, sampleRate);
      this.onLipSyncVolume?.(vol);
      this.onLipSyncFreqData?.(freqData, vol);
      this.lipSyncRaf = requestAnimationFrame(step);
    };

    this.lipSyncRaf = requestAnimationFrame(step);
  }

  private checkIfPlaybackFinished(activeSession: number): void {
    if (this.sessionId !== activeSession) return;
    if (!this.streamCompleted) return;
    if (this.scheduleCursor < this.queue.length) return;
    if (this.activeSources.size > 0) return;

    if (this.lipSyncRaf) {
      cancelAnimationFrame(this.lipSyncRaf);
      this.lipSyncRaf = 0;
    }
    audioLipSyncBridge.reset();
    this.onLipSyncVolume?.(0);
    this.onLipSyncFreqData?.(new Uint8Array(0), 0);
    if (this.isSpeakingActive) {
      this.isSpeakingActive = false;
      this.onSpeakingStateChange?.(false);
    }
  }
}

export interface SseTurnCallbacks<TMeta = Record<string, any>> {
  onToken: (delta: string) => void;
  onMeta?: (meta: TMeta) => void;
  onError?: (errMessage: string) => void;
}

/**
 * Consumes an SSE stream emitted by `/api/interview/turn/stream`, invoking `onToken`
 * immediately as deltas arrive and `onMeta` when the trailing evaluation metadata arrives.
 */
export async function consumeSseTurnStream<TMeta = Record<string, any>>(
  body: ReadableStream<Uint8Array>,
  callbacks: SseTurnCallbacks<TMeta>,
  signal?: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');

    try {
      const parsed = JSON.parse(rawData);
      if (eventName === 'token' && typeof parsed?.delta === 'string') {
        callbacks.onToken(parsed.delta);
      } else if (eventName === 'meta') {
        callbacks.onMeta?.(parsed as TMeta);
      } else if (eventName === 'error' && typeof parsed?.error === 'string') {
        callbacks.onError?.(parsed.error);
      }
    } catch {
      /* ignore malformed frame */
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx = buffer.search(/\r?\n\r?\n/);
      while (sepIdx >= 0) {
        const frame = buffer.slice(0, sepIdx);
        const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
        buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
        dispatchFrame(frame);
        sepIdx = buffer.search(/\r?\n\r?\n/);
      }
    }

    if (buffer.trim()) {
      dispatchFrame(buffer.trim());
    }
  } finally {
    reader.releaseLock();
  }
}
