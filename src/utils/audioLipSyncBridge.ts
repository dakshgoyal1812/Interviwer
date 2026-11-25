// ============================================================================
// ZERO-LATENCY AUDIO LIP-SYNC BRIDGE (Waguri Architecture)
// Shared Web Audio graph (fftSize 512) + Speech Band RMS Analyser (85 Hz - 4 kHz)
// + wLipSync-style F1xF2 vowel competition + Direct Three.js VRM driver bridge.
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
  speaking: boolean;
  sampleRate: number;
  timestamp: number;
  smoothedMouth: number;
  visemes: VrmVisemeWeights;
}

// ---------------------------------------------------------------------------
// 1. Shared AudioContext & AnalyserNode (fftSize 512 for crisp vowel formants)
// ---------------------------------------------------------------------------
let sharedAudioContext: AudioContext | null = null;
let sharedAnalyser: AnalyserNode | null = null;
const mediaElementSources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>();
const connectedAnalysers = new WeakSet<object>();

export function getSharedAudioContext(): AudioContext {
  if (typeof window === 'undefined') {
    throw new Error('AudioContext is only available in browser environments');
  }
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    sharedAudioContext = new AudioCtx();
    sharedAnalyser = null;
  }
  return sharedAudioContext;
}

export function getSharedAnalyser(): AnalyserNode {
  const ctx = getSharedAudioContext();
  if (!sharedAnalyser) {
    sharedAnalyser = ctx.createAnalyser();
    sharedAnalyser.fftSize = 512;
    sharedAnalyser.minDecibels = -78;
    sharedAnalyser.maxDecibels = -14;
    sharedAnalyser.smoothingTimeConstant = 0.2;
  }
  if (!connectedAnalysers.has(sharedAnalyser)) {
    try {
      sharedAnalyser.connect(ctx.destination);
      connectedAnalysers.add(sharedAnalyser);
    } catch {
      /* ignore if already connected or mock */
    }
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

const VOWEL_FORMANTS = [
  { id: 'aa' as const, f1: 800, f2: 1200 },
  { id: 'ee' as const, f1: 500, f2: 2000 },
  { id: 'ih' as const, f1: 320, f2: 2300 },
  { id: 'oh' as const, f1: 500, f2: 850 },
  { id: 'ou' as const, f1: 320, f2: 900 },
];

// ---------------------------------------------------------------------------
// 2. Global Audio Lip-Sync Bridge & Speech Band RMS Processor
// ---------------------------------------------------------------------------
class GlobalAudioLipSyncBridge {
  private volume = 0;
  private smoothedMouth = 0;
  private freqData: Uint8Array = new Uint8Array(256);
  private sampleRate = 44100;
  private lastUpdateMs = 0;
  private isSpeaking = false;
  private winningVowel: keyof VrmVisemeWeights = 'aa';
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
   * Computes normalized RMS volume across the human speech band (~85 Hz to 4 kHz),
   * calibrated for Web Audio AnalyserNode MP3/TTS speech levels.
   */
  public processSpeechBandRms(freqData: Uint8Array, sampleRate = 44100): number {
    if (!freqData || freqData.length === 0) return 0;
    const fftSize = Math.max(2, freqData.length * 2);
    const binWidth = sampleRate / fftSize;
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
    if (rms <= 0.055) return 0;
    return Math.min(1.0, (rms - 0.055) * 1.48);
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
  public setFrame(
    volume: number,
    freqData?: Uint8Array,
    isSpeaking = true,
    sampleRate?: number
  ): void {
    this.volume = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0;
    if (typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 8000) {
      this.sampleRate = sampleRate;
    }
    if (freqData && freqData.length > 0) {
      if (this.freqData.length !== freqData.length) {
        this.freqData = new Uint8Array(freqData.length);
      }
      this.freqData.set(freqData);
    }
    this.isSpeaking = isSpeaking;
    this.lastUpdateMs = performance.now();

    const target = this.isSpeaking ? this.volume : 0;
    const lerpFactor = target > this.smoothedMouth ? 0.5 : 0.25;
    this.smoothedMouth += (target - this.smoothedMouth) * lerpFactor;
    if (this.smoothedMouth < 0.005) {
      this.smoothedMouth = 0;
    }

    if (this.smoothedMouth <= 0) {
      this.visemes.aa = 0;
      this.visemes.ih = 0;
      this.visemes.ou = 0;
      this.visemes.ee = 0;
      this.visemes.oh = 0;
      return;
    }

    // Dominant vowel competition (Waguri / wLipSync architecture):
    // Only the winning formant viseme opens cleanly so morph targets never clash.
    let best: keyof VrmVisemeWeights = this.winningVowel;
    if (this.freqData.length >= 16) {
      const binHz = this.sampleRate / Math.max(2, this.freqData.length * 2);
      const band = (center: number, width: number) => {
        const lo = Math.max(1, Math.floor((center - width) / binHz));
        const hi = Math.min(this.freqData.length - 1, Math.ceil((center + width) / binHz));
        let weightedSum = 0;
        let weightTotal = 0;
        for (let i = lo; i <= hi; i++) {
          const freq = i * binHz;
          const dist = Math.abs(freq - center);
          const w = Math.max(0.05, 1 - dist / Math.max(width, binHz));
          // High-frequency pre-emphasis so male fundamental bass never buries F2 formants (aa/ee/ih)
          const tiltGain = Math.min(2.2, 1 + Math.max(0, (freq - 650) / 1150));
          weightedSum += ((this.freqData[i] || 0) / 255) * tiltGain * w;
          weightTotal += w;
        }
        return weightTotal > 0 ? weightedSum / weightTotal : 0;
      };

      let bestScore = 0;
      for (const v of VOWEL_FORMANTS) {
        const score = band(v.f1, 135) * band(v.f2, 220);
        const hurdle = v.id === best ? bestScore : bestScore * 1.12;
        if (score > hurdle) {
          best = v.id;
          bestScore = score;
        }
      }
      this.winningVowel = best;
    } else {
      best = 'aa';
    }

    const openWeight = Math.min(0.72, this.smoothedMouth * 0.72);
    this.visemes.aa = best === 'aa' ? openWeight : 0;
    this.visemes.ih = best === 'ih' ? openWeight : 0;
    this.visemes.ou = best === 'ou' ? openWeight : 0;
    this.visemes.ee = best === 'ee' ? openWeight : 0;
    this.visemes.oh = best === 'oh' ? openWeight : 0;
  }

  /**
   * Reads latest live audio frame in the 3D scene animation loop.
   */
  public getFrame(): AudioLipSyncFrame {
    const now = performance.now();
    const elapsed = now - this.lastUpdateMs;

    // Decay cleanly when no frames pushed or when not speaking
    if (elapsed > 200 || !this.isSpeaking) {
      this.volume = 0;
      this.smoothedMouth = Math.max(0, this.smoothedMouth * 0.72 - 0.02);
      if (this.smoothedMouth < 0.005) {
        this.smoothedMouth = 0;
        this.visemes.aa = 0;
        this.visemes.ih = 0;
        this.visemes.ou = 0;
        this.visemes.ee = 0;
        this.visemes.oh = 0;
      } else {
        this.visemes.aa *= 0.72;
        this.visemes.oh *= 0.72;
        this.visemes.ou *= 0.72;
        this.visemes.ee *= 0.72;
        this.visemes.ih *= 0.72;
      }
    }

    const active = this.smoothedMouth > 0.01 && this.isSpeaking;

    return {
      volume: this.volume,
      freqData: this.freqData,
      active,
      speaking: this.isSpeaking,
      sampleRate: this.sampleRate,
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
