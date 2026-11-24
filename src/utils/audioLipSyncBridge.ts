// ============================================================================
// ZERO-LATENCY AUDIO LIP-SYNC BRIDGE (Waguri Architecture)
// Shared Web Audio graph + Speech Band RMS Analyser (85 Hz - 4 kHz) +
// Direct Three.js VRM expression driver loop.
// ============================================================================

export interface VrmVisemeWeights {
  aa: number;
  ih: number;
  ou: number;
  ee: number;
  oh: number;
}

export interface AudioLipSyncFrame {
  volume: number;
  freqData: Uint8Array;
  active: boolean;
  timestamp: number;
  smoothedMouth: number;
  visemes: VrmVisemeWeights;
}

// ---------------------------------------------------------------------------
// 1. Shared AudioContext & AnalyserNode (fftSize 256, smoothingTimeConstant 0.6)
// ---------------------------------------------------------------------------
let sharedAudioContext: AudioContext | null = null;
let sharedAnalyser: AnalyserNode | null = null;
const mediaElementSources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>();

export function getSharedAudioContext(): AudioContext {
  if (typeof window === 'undefined') {
    throw new Error('AudioContext is only available in browser environments');
  }
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    sharedAudioContext = new AudioCtx();
  }
  return sharedAudioContext;
}

export function getSharedAnalyser(): AnalyserNode {
  const ctx = getSharedAudioContext();
  if (!sharedAnalyser) {
    sharedAnalyser = ctx.createAnalyser();
    sharedAnalyser.fftSize = 256;
    sharedAnalyser.smoothingTimeConstant = 0.6;
  }
  return sharedAnalyser;
}

// Autoplay policy: automatically resume AudioContext on the first user click/touch/keypress
if (typeof window !== 'undefined') {
  const resumeOnFirstInteraction = () => {
    if (sharedAudioContext && sharedAudioContext.state === 'suspended') {
      sharedAudioContext.resume().catch(() => {});
    }
  };
  window.addEventListener('click', resumeOnFirstInteraction, { passive: true });
  window.addEventListener('keydown', resumeOnFirstInteraction, { passive: true });
  window.addEventListener('touchstart', resumeOnFirstInteraction, { passive: true });
}

// ---------------------------------------------------------------------------
// 2. Global Audio Lip-Sync Bridge & Speech Band RMS Processor
// ---------------------------------------------------------------------------
class GlobalAudioLipSyncBridge {
  private volume = 0;
  private smoothedMouth = 0;
  private freqData: Uint8Array = new Uint8Array(128);
  private lastUpdateMs = 0;
  private isSpeaking = false;
  private visemes: VrmVisemeWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

  /**
   * Connects an HTMLAudioElement AI voice source to the shared analyser and destination.
   * Guarantees createMediaElementSource is created ONLY ONCE per element.
   */
  public connectAudioElement(element: HTMLAudioElement): MediaElementAudioSourceNode | null {
    if (typeof window === 'undefined') return null;
    try {
      const ctx = getSharedAudioContext();
      const analyser = getSharedAnalyser();

      let source = mediaElementSources.get(element);
      if (!source) {
        source = ctx.createMediaElementSource(element);
        mediaElementSources.set(element, source);
        source.connect(analyser);
        analyser.connect(ctx.destination);
      }

      element.addEventListener('play', () => {
        this.setSpeaking(true);
      });
      element.addEventListener('pause', () => {
        this.setSpeaking(false);
      });
      element.addEventListener('ended', () => {
        this.setSpeaking(false);
        this.reset();
      });

      return source;
    } catch (err) {
      console.warn('[AudioLipSyncBridge] connectAudioElement warning:', err);
      return null;
    }
  }

  /**
   * Computes the normalized RMS volume across the speech band (~85 Hz to 4 kHz),
   * applying a noise gate (ignore below 0.05) and small gain.
   */
  public processSpeechBandRms(freqData: Uint8Array, sampleRate = 44100): number {
    if (!freqData || freqData.length === 0) return 0;
    const binWidth = sampleRate / 256;
    const startBin = Math.max(1, Math.floor(85 / binWidth));
    const endBin = Math.min(freqData.length - 1, Math.ceil(4000 / binWidth));

    let sumSq = 0;
    let count = 0;
    for (let i = startBin; i <= endBin; i++) {
      const norm = (freqData[i] || 0) / 255.0;
      sumSq += norm * norm;
      count++;
    }

    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    if (rms <= 0.05) return 0;
    return Math.min(1.0, ((rms - 0.05) / 0.95) * 1.3);
  }

  public setSpeaking(isSpeaking: boolean): void {
    this.isSpeaking = isSpeaking;
    if (!isSpeaking) {
      this.volume = 0;
    }
    this.lastUpdateMs = performance.now();
  }

  /**
   * Pumps live audio metrics into the bridge every frame.
   */
  public setFrame(volume: number, freqData?: Uint8Array, isSpeaking = true): void {
    this.volume = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0;
    if (freqData && freqData.length > 0) {
      if (this.freqData.length !== freqData.length) {
        this.freqData = new Uint8Array(freqData.length);
      }
      this.freqData.set(freqData);
    }
    this.isSpeaking = isSpeaking;
    this.lastUpdateMs = performance.now();

    // Compute target volume
    const target = this.isSpeaking ? this.volume : 0;

    // Smooth mouth: lerp toward target (fast open ~0.5, slower close ~0.25) to avoid flickering
    const lerpFactor = target > this.smoothedMouth ? 0.5 : 0.25;
    this.smoothedMouth += (target - this.smoothedMouth) * lerpFactor;
    if (this.smoothedMouth < 0.005) {
      this.smoothedMouth = 0;
    }

    // Map to visemes: always drive 'aa' with smoothed volume (max ~0.7), optionally blend oh/ee/ou
    if (this.smoothedMouth <= 0) {
      this.visemes.aa = 0;
      this.visemes.ih = 0;
      this.visemes.ou = 0;
      this.visemes.ee = 0;
      this.visemes.oh = 0;
    } else {
      this.visemes.aa = Math.min(0.7, this.smoothedMouth * 0.7);

      // Dominant frequency band balance (low = ou/oh, mid = aa, high = ee/ih)
      if (this.freqData.length >= 16) {
        let lowEnergy = 0;
        let midEnergy = 0;
        let highEnergy = 0;

        for (let i = 1; i < 5; i++) lowEnergy += this.freqData[i] || 0;
        for (let i = 5; i < 11; i++) midEnergy += this.freqData[i] || 0;
        for (let i = 11; i < 24; i++) highEnergy += this.freqData[i] || 0;

        const total = lowEnergy + midEnergy + highEnergy;
        const lowRatio = total > 0 ? lowEnergy / total : 0.33;
        const highRatio = total > 0 ? highEnergy / total : 0.33;

        this.visemes.oh = Math.min(0.3, this.smoothedMouth * 0.28 * (0.6 + 0.4 * lowRatio));
        this.visemes.ou = Math.min(0.2, this.smoothedMouth * 0.18 * (0.6 + 0.4 * lowRatio));
        this.visemes.ee = Math.min(0.25, this.smoothedMouth * 0.22 * (0.6 + 0.4 * highRatio));
        this.visemes.ih = Math.min(0.2, this.smoothedMouth * 0.18 * (0.6 + 0.4 * highRatio));
      } else {
        this.visemes.oh = Math.min(0.3, this.smoothedMouth * 0.25);
        this.visemes.ou = Math.min(0.2, this.smoothedMouth * 0.15);
        this.visemes.ee = Math.min(0.25, this.smoothedMouth * 0.2);
        this.visemes.ih = Math.min(0.2, this.smoothedMouth * 0.15);
      }
    }
  }

  /**
   * Reads latest live audio frame in the 3D scene animation loop.
   */
  public getFrame(): AudioLipSyncFrame {
    const now = performance.now();
    const elapsed = now - this.lastUpdateMs;

    // Decay when no frames pushed or when not speaking
    if (elapsed > 180 || !this.isSpeaking) {
      this.volume = 0;
      this.smoothedMouth = Math.max(0, this.smoothedMouth * 0.75 - 0.02);
      if (this.smoothedMouth < 0.005) {
        this.smoothedMouth = 0;
        this.visemes.aa = 0;
        this.visemes.ih = 0;
        this.visemes.ou = 0;
        this.visemes.ee = 0;
        this.visemes.oh = 0;
      } else {
        this.visemes.aa = Math.min(0.7, this.smoothedMouth * 0.7);
        this.visemes.oh *= 0.75;
        this.visemes.ou *= 0.75;
        this.visemes.ee *= 0.75;
        this.visemes.ih *= 0.75;
      }
    }

    const active = this.smoothedMouth > 0.01 && this.isSpeaking;

    return {
      volume: this.volume,
      freqData: this.freqData,
      active,
      timestamp: this.lastUpdateMs,
      smoothedMouth: this.smoothedMouth,
      visemes: { ...this.visemes },
    };
  }

  /**
   * Smoothly returns all mouth expressions to 0 (used on speech finish, pause, or barge-in).
   */
  public reset(): void {
    this.volume = 0;
    this.isSpeaking = false;
    this.smoothedMouth = 0;
    this.visemes = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    this.freqData.fill(0);
    this.lastUpdateMs = performance.now();
  }
}

export const audioLipSyncBridge = new GlobalAudioLipSyncBridge();
