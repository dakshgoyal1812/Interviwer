import * as THREE from 'three';
import { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { GestureTag, InterviewerState, MoodTag } from './interviewRules';

export type BoneOwnerLayer =
  | 'mixer'
  | 'procedural:breathing'
  | 'procedural:head'
  | 'vrm:lookAt';

/**
 * Single authoritative owner per humanoid bone.
 * No two layers are ever allowed to mutate the same bone.
 */
export const BONE_OWNERSHIP: Partial<Record<VRMHumanBoneName, BoneOwnerLayer>> = {
  leftUpperArm: 'mixer',
  rightUpperArm: 'mixer',
  leftLowerArm: 'mixer',
  rightLowerArm: 'mixer',
  leftShoulder: 'mixer',
  rightShoulder: 'mixer',
  spine: 'procedural:breathing',
  head: 'procedural:head',
  leftEye: 'vrm:lookAt',
  rightEye: 'vrm:lookAt',
};

export type VrmPipelineStage = 'mixer' | 'procedural' | 'lookAt' | 'vrm.update';

export const EXPECTED_PIPELINE_ORDER: readonly VrmPipelineStage[] = [
  'mixer',
  'procedural',
  'lookAt',
  'vrm.update',
];

export interface VrmLayerToggles {
  mixer: boolean;
  breathing: boolean;
  idleHead: boolean;
  eventGestures: boolean;
  lookAt: boolean;
}

export interface VrmMouthMapping {
  useExpressionManager: boolean;
  useBlendShapeProxy: boolean;
  expressionNames: {
    aa: string;
    ih: string;
    ou: string;
    ee: string;
    oh: string;
  };
  customMorphs?: Record<string, { mesh: THREE.Mesh; name: string }>;
}

export interface VrmMotionConfig {
  layers: VrmLayerToggles;
  idleHeadAmplitudeDeg: number; // Clamped to [0, 1.5]
  idleHeadFreqHz: number;       // Clamped to [0.1, 0.3]
  headSlerpSpeed: number;
  lookAtDeadzoneDeg: number;
  lookAtMaxYawDeg: number;      // Clamped to [0, 15]
  lookAtMaxPitchDeg: number;    // Clamped to [0, 8]
  lookAtSmoothing: number;
  breathingAmplitudeDeg: number;
}

export const DEFAULT_VRM_MOTION_CONFIG: VrmMotionConfig = {
  layers: {
    mixer: true,
    breathing: true,
    idleHead: true,
    eventGestures: true,
    lookAt: true,
  },
  idleHeadAmplitudeDeg: 0.25,
  idleHeadFreqHz: 0.15,
  headSlerpSpeed: 5.0,
  lookAtDeadzoneDeg: 2.0,
  lookAtMaxYawDeg: 15.0,
  lookAtMaxPitchDeg: 8.0,
  lookAtSmoothing: 5.0,
  breathingAmplitudeDeg: 0.3,
};

export interface VrmVowelWeights {
  aa: number;
  ih: number;
  ou: number;
  ee: number;
  oh: number;
}

export interface ExpressionTargets {
  blink?: number;
  aa?: number;
  ih?: number;
  ou?: number;
  ee?: number;
  oh?: number;
  happy?: number;
  neutral?: number;
  thinking?: number;
  concerned?: number;
  surprised?: number;
  serious?: number;
  [key: string]: number | undefined;
}

export type VrmExpressionTargets = ExpressionTargets;

export interface VrmMotionTelemetry {
  pipelineOrder: VrmPipelineStage[];
  headEulerDeg: { pitch: number; yaw: number; roll: number };
  headAngleFromRestDeg: number;
  lookAtDeg: { yaw: number; pitch: number };
  spinePitchDeg: number;
  chestPitchDeg?: number;
  shoulderElevDeg?: number;
  activeEvent: GestureTag;
  eventProgress: number;
  boneOwnership: Partial<Record<VRMHumanBoneName, BoneOwnerLayer>>;
  vowels?: VrmVowelWeights;
  blinkValue?: number;
  emotionWeights?: {
    happy: number;
    neutral: number;
    thinking: number;
    concerned: number;
    surprised: number;
    serious: number;
  };
  interviewerState?: InterviewerState;
}

export function clampIdleHeadParams(
  amplitudeDeg: number,
  freqHz: number
): { amplitudeDeg: number; freqHz: number } {
  return {
    amplitudeDeg: THREE.MathUtils.clamp(Number.isFinite(amplitudeDeg) ? amplitudeDeg : 0, 0, 1.5),
    freqHz: THREE.MathUtils.clamp(Number.isFinite(freqHz) ? freqHz : 0.15, 0.1, 0.3),
  };
}

export function applyDeadzone(valueDeg: number, deadzoneDeg: number): number {
  if (!Number.isFinite(valueDeg)) return 0;
  const dz = Math.max(0, Number.isFinite(deadzoneDeg) ? deadzoneDeg : 0);
  const absVal = Math.abs(valueDeg);
  if (absVal <= dz) return 0;
  return Math.sign(valueDeg) * (absVal - dz);
}

export function clampLookAtAngles(
  yawDeg: number,
  pitchDeg: number,
  maxYawDeg = 15,
  maxPitchDeg = 8
): { yawDeg: number; pitchDeg: number } {
  const safeMaxYaw = THREE.MathUtils.clamp(maxYawDeg, 0, 15);
  const safeMaxPitch = THREE.MathUtils.clamp(maxPitchDeg, 0, 8);
  return {
    yawDeg: THREE.MathUtils.clamp(Number.isFinite(yawDeg) ? yawDeg : 0, -safeMaxYaw, safeMaxYaw),
    pitchDeg: THREE.MathUtils.clamp(
      Number.isFinite(pitchDeg) ? pitchDeg : 0,
      -safeMaxPitch,
      safeMaxPitch
    ),
  };
}

const GESTURE_DURATIONS: Record<GestureTag, number> = {
  none: 0,
  nod: 0.95,
  head_tilt: 1.45,
  bow: 1.4,
  explain: 0.9,
};

/**
 * Evaluates a finite one-shot event gesture envelope (C1 smooth start/end).
 * Always starts and ends cleanly at zero offset.
 */
export function evaluateEventGestureOffsets(
  eventType: GestureTag,
  elapsed: number,
  duration: number
): { pitchRad: number; yawRad: number; rollRad: number; done: boolean } {
  if (eventType === 'none' || duration <= 0) {
    return { pitchRad: 0, yawRad: 0, rollRad: 0, done: true };
  }
  const u = THREE.MathUtils.clamp(elapsed / duration, 0, 1);
  const done = elapsed >= duration;

  // C1 raised-cosine bell: 0 at u=0 and u=1, 1 at u=0.5
  const bell = 0.5 * (1 - Math.cos(2 * Math.PI * u));

  if (eventType === 'nod') {
    return { pitchRad: 0.095 * bell, yawRad: 0, rollRad: 0, done };
  }
  if (eventType === 'head_tilt') {
    return { pitchRad: -0.02 * bell, yawRad: 0, rollRad: 0.11 * bell, done };
  }
  if (eventType === 'bow') {
    return { pitchRad: 0.16 * bell, yawRad: 0, rollRad: 0, done };
  }
  if (eventType === 'explain') {
    return { pitchRad: 0.055 * bell, yawRad: 0.03 * Math.sin(2 * Math.PI * u) * bell, rollRad: 0, done };
  }
  return { pitchRad: 0, yawRad: 0, rollRad: 0, done: true };
}

/**
 * Filters a THREE.AnimationClip so it only retains tracks targeting bones
 * explicitly owned by `owner`. Prevents mixer vs procedural vs lookAt fighting.
 */
export function filterClipByBoneOwnership(
  clip: THREE.AnimationClip,
  owner: BoneOwnerLayer,
  vrm: VRM
): THREE.AnimationClip {
  const allowedNodeNames = new Set<string>();
  (Object.keys(BONE_OWNERSHIP) as VRMHumanBoneName[]).forEach((boneName) => {
    if (BONE_OWNERSHIP[boneName] === owner) {
      const normalized = vrm.humanoid?.getNormalizedBoneNode(boneName);
      if (normalized?.name) allowedNodeNames.add(normalized.name);
      const raw = vrm.humanoid?.getRawBoneNode(boneName);
      if (raw?.name) allowedNodeNames.add(raw.name);
    }
  });

  const keptTracks = clip.tracks.filter((track) => {
    const nodeName = track.name.split('.')[0];
    return allowedNodeNames.has(nodeName);
  });

  return new THREE.AnimationClip(clip.name, clip.duration, keptTracks);
}

/**
 * Creates a calm seated desk posture AnimationClip owned exclusively by `mixer`
 * (arms only — never touches spine, neck, head, or eyes).
 */
export function createSeatedIdleClip(vrm: VRM): THREE.AnimationClip | null {
  const tracks: THREE.KeyframeTrack[] = [];
  const euler = new THREE.Euler();
  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion();

  const armSpecs: Array<{
    bone: VRMHumanBoneName;
    base: [number, number, number];
    microZ: number;
  }> = [
    { bone: 'leftUpperArm', base: [0, 0, -1.15], microZ: 0.008 },
    { bone: 'rightUpperArm', base: [0, 0, 1.15], microZ: -0.008 },
    { bone: 'leftLowerArm', base: [0, -0.25, 0], microZ: 0.005 },
    { bone: 'rightLowerArm', base: [0, 0.25, 0], microZ: -0.005 },
  ];

  const duration = 8.0;
  for (const spec of armSpecs) {
    const node = vrm.humanoid?.getNormalizedBoneNode(spec.bone);
    if (!node || !node.name) continue;

    euler.set(spec.base[0], spec.base[1], spec.base[2]);
    q0.setFromEuler(euler);
    euler.set(spec.base[0], spec.base[1], spec.base[2] + spec.microZ);
    q1.setFromEuler(euler);

    tracks.push(
      new THREE.QuaternionKeyframeTrack(
        `${node.name}.quaternion`,
        [0, duration * 0.5, duration],
        [
          q0.x, q0.y, q0.z, q0.w,
          q1.x, q1.y, q1.z, q1.w,
          q0.x, q0.y, q0.z, q0.w,
        ]
      )
    );
  }

  if (tracks.length === 0) return null;
  const rawClip = new THREE.AnimationClip('seated_idle_arms', duration, tracks);
  return filterClipByBoneOwnership(rawClip, 'mixer', vrm);
}

/**
 * Applies the seated rest pose to arm bones immediately so toggling the mixer layer
 * off never snaps arms back into a T-pose.
 */
export function applySeatedArmRestPose(vrm: VRM): void {
  const leftArm = vrm.humanoid?.getNormalizedBoneNode('leftUpperArm');
  const rightArm = vrm.humanoid?.getNormalizedBoneNode('rightUpperArm');
  const leftElbow = vrm.humanoid?.getNormalizedBoneNode('leftLowerArm');
  const rightElbow = vrm.humanoid?.getNormalizedBoneNode('rightLowerArm');
  if (leftArm) leftArm.rotation.set(0, 0, -1.15);
  if (rightArm) rightArm.rotation.set(0, 0, 1.15);
  if (leftElbow) leftElbow.rotation.set(0, -0.25, 0);
  if (rightElbow) rightElbow.rotation.set(0, 0.25, 0);
}

// ============================================================================
// LIP-SYNC: AnalyserNode -> VRM Mouth Shapes (aa, ih, ou, ee, oh)
// Audio-driven speech band RMS (~85 Hz to 4 kHz), noise gate 0.05,
// fast open (~0.5) / slower close (~0.25) lerp smoothing, full closure on silence.
// ============================================================================
export interface LipSyncConfig {
  noiseGate: number;       // default 0.05
  maxOpenLimit: number;    // default 0.70
  attackSmoothing: number; // fast open ~0.5
  releaseSmoothing: number;// slower close ~0.25
}

export class VrmLipSyncProcessor {
  private currentVowels: VrmVowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  private smoothedMouth = 0;
  private config: LipSyncConfig;

  constructor(config?: Partial<LipSyncConfig>) {
    this.config = {
      noiseGate: config?.noiseGate ?? 0.05,
      maxOpenLimit: config?.maxOpenLimit ?? 0.85,
      attackSmoothing: config?.attackSmoothing ?? 0.5,
      releaseSmoothing: config?.releaseSmoothing ?? 0.25,
    };
  }

  public update(params: {
    volume: number;
    freqData?: Uint8Array;
    delta?: number;
    isSpeaking?: boolean;
    sampleRate?: number;
  }): VrmVowelWeights {
    const { volume, freqData, isSpeaking = true, sampleRate = 44100 } = params;
    const { noiseGate, maxOpenLimit } = this.config;

    // 1. Calculate speech band RMS volume (~85 Hz to 4 kHz) if frequency spectrum is provided
    let rawVol = volume;
    let lowRatio = 0.33;
    let highRatio = 0.33;

    if (freqData && freqData.length >= 16) {
      const binWidth = sampleRate / 256;
      const startBin = Math.max(1, Math.floor(85 / binWidth));
      const endBin = Math.min(freqData.length - 1, Math.ceil(4000 / binWidth));

      let sumSq = 0;
      let count = 0;
      let lowEnergy = 0;
      let midEnergy = 0;
      let highEnergy = 0;

      const midStart = Math.max(startBin + 3, Math.floor(700 / binWidth));
      const highStart = Math.max(midStart + 3, Math.floor(1800 / binWidth));

      for (let i = startBin; i <= endBin; i++) {
        const norm = (freqData[i] || 0) / 255.0;
        sumSq += norm * norm;
        count++;

        if (i < midStart) {
          lowEnergy += freqData[i] || 0;
        } else if (i < highStart) {
          midEnergy += freqData[i] || 0;
        } else {
          highEnergy += freqData[i] || 0;
        }
      }

      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      rawVol = Math.max(volume, rms);

      const totalEnergy = lowEnergy + midEnergy + highEnergy;
      if (totalEnergy > 0) {
        lowRatio = lowEnergy / totalEnergy;
        highRatio = highEnergy / totalEnergy;
      }
    }

    // 2. Apply noise gate (ignore below 0.05) and small gain
    let target = 0;
    if (isSpeaking && rawVol > noiseGate) {
      target = Math.min(1.0, ((rawVol - noiseGate) / (1.0 - noiseGate)) * 1.3);
    }

    // 3. Smooth the mouth value: lerp toward target (fast open ~0.5, slower close ~0.25)
    const lerpFactor = target > this.smoothedMouth ? 0.5 : 0.25;
    this.smoothedMouth += (target - this.smoothedMouth) * lerpFactor;
    if (this.smoothedMouth < 0.005) {
      this.smoothedMouth = 0;
    }

    // 4. Map to visemes: always drive 'aa' with smoothed volume (max ~0.7), optionally blend oh/ee/ou
    if (this.smoothedMouth <= 0) {
      this.currentVowels.aa = 0;
      this.currentVowels.ih = 0;
      this.currentVowels.ou = 0;
      this.currentVowels.ee = 0;
      this.currentVowels.oh = 0;
    } else {
      this.currentVowels.aa = Math.min(maxOpenLimit, this.smoothedMouth * 0.7);
      this.currentVowels.oh = Math.min(0.45, this.smoothedMouth * 0.38 * (0.6 + 0.4 * lowRatio));
      this.currentVowels.ou = Math.min(0.35, this.smoothedMouth * 0.28 * (0.6 + 0.4 * lowRatio));
      this.currentVowels.ee = Math.min(0.4, this.smoothedMouth * 0.32 * (0.6 + 0.4 * highRatio));
      this.currentVowels.ih = Math.min(0.35, this.smoothedMouth * 0.28 * (0.6 + 0.4 * highRatio));
    }

    return { ...this.currentVowels };
  }

  public getVowels(): VrmVowelWeights {
    return { ...this.currentVowels };
  }

  public reset(): void {
    this.smoothedMouth = 0;
    this.currentVowels = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  }
}

// ============================================================================
// EMOTION CONTROLLER: [mood:happy|neutral|thinking|concerned|surprised|serious]
// ~300 ms blend transition, intensity 0.2-0.5, reduce mouth-affecting weights while speaking.
// ============================================================================
export interface EmotionWeights {
  happy: number;
  neutral: number;
  thinking: number;
  concerned: number;
  surprised: number;
  serious: number;
}

export class VrmEmotionController {
  private currentWeights: EmotionWeights = {
    happy: 0,
    neutral: 1,
    thinking: 0,
    concerned: 0,
    surprised: 0,
    serious: 0,
  };
  private targetMood: MoodTag = 'neutral';
  private targetIntensity = 0.38; // Clamped to [0.2, 0.5]

  public setMood(mood: MoodTag, intensity = 0.38): void {
    this.targetMood = mood;
    this.targetIntensity = THREE.MathUtils.clamp(intensity, 0.2, 0.5);
  }

  public update(params: {
    delta: number;
    mouthOpen: number;
    isSpeaking: boolean;
  }): EmotionWeights {
    const { delta, mouthOpen, isSpeaking } = params;

    // ~300 ms blend speed: blendRate = 10.0 gives 95% blend in 0.3s
    const blendRate = 10.0;
    const alpha = 1 - Math.exp(-blendRate * delta);

    const target: EmotionWeights = {
      happy: (this.targetMood === 'happy' || this.targetMood === 'encouraging') ? this.targetIntensity : 0,
      neutral: this.targetMood === 'neutral' ? this.targetIntensity : 0,
      thinking: this.targetMood === 'thinking' ? this.targetIntensity : 0,
      concerned: this.targetMood === 'concerned' ? this.targetIntensity : 0,
      surprised: this.targetMood === 'surprised' ? this.targetIntensity : 0,
      serious: this.targetMood === 'serious' ? this.targetIntensity : 0,
    };

    this.currentWeights.happy = THREE.MathUtils.lerp(this.currentWeights.happy, target.happy, alpha);
    this.currentWeights.neutral = THREE.MathUtils.lerp(this.currentWeights.neutral, target.neutral, alpha);
    this.currentWeights.thinking = THREE.MathUtils.lerp(this.currentWeights.thinking, target.thinking, alpha);
    this.currentWeights.concerned = THREE.MathUtils.lerp(this.currentWeights.concerned, target.concerned, alpha);
    this.currentWeights.surprised = THREE.MathUtils.lerp(this.currentWeights.surprised, target.surprised, alpha);
    this.currentWeights.serious = THREE.MathUtils.lerp(this.currentWeights.serious, target.serious, alpha);

    // Reduce mouth-affecting weights while speaking so mouth vowel shapes are unhindered
    const mouthActivity = Math.min(1, Math.max(isSpeaking ? 0.3 : 0, mouthOpen * 1.5));
    const mouthDampener = Math.max(0.12, 1.0 - 0.75 * mouthActivity);

    return {
      happy: this.currentWeights.happy * mouthDampener,
      neutral: this.currentWeights.neutral * (isSpeaking ? 0.05 : 1.0),
      thinking: this.currentWeights.thinking,
      concerned: this.currentWeights.concerned * mouthDampener,
      surprised: this.currentWeights.surprised * mouthDampener,
      serious: this.currentWeights.serious,
    };
  }

  public getRawWeights(): EmotionWeights {
    return { ...this.currentWeights };
  }
}

// ============================================================================
// BLINK CONTROLLER: Random 2-6 s, close ~80 ms, open ~120 ms, occasional double blink.
// ============================================================================
export type BlinkPhase = 'idle' | 'closing' | 'opening' | 'double_pause' | 'closing2' | 'opening2';

export class VrmBlinkController {
  private phase: BlinkPhase = 'idle';
  private timer = 0;
  private currentInterval = 3.5;
  private blinkValue = 0;
  private randomFn: () => number;

  constructor(randomFn: () => number = Math.random) {
    this.randomFn = randomFn;
    this.resetInterval();
  }

  private resetInterval(): void {
    // Random interval between 2.0 and 6.0 seconds
    this.currentInterval = 2.0 + this.randomFn() * 4.0;
    this.timer = 0;
  }

  public update(delta: number): number {
    this.timer += delta;

    switch (this.phase) {
      case 'idle':
        this.blinkValue = 0;
        if (this.timer >= this.currentInterval) {
          this.phase = 'closing';
          this.timer = 0;
        }
        break;

      case 'closing': {
        // Close in ~80 ms (0.08 s)
        const closeDuration = 0.08;
        this.blinkValue = Math.min(1, this.timer / closeDuration);
        if (this.timer >= closeDuration) {
          this.phase = 'opening';
          this.timer = 0;
        }
        break;
      }

      case 'opening': {
        // Open in ~120 ms (0.12 s)
        const openDuration = 0.12;
        this.blinkValue = Math.max(0, 1.0 - this.timer / openDuration);
        if (this.timer >= openDuration) {
          // Occasional double blink (~18% probability)
          if (this.randomFn() < 0.18) {
            this.phase = 'double_pause';
            this.timer = 0;
          } else {
            this.phase = 'idle';
            this.resetInterval();
          }
        }
        break;
      }

      case 'double_pause':
        this.blinkValue = 0;
        if (this.timer >= 0.05) {
          this.phase = 'closing2';
          this.timer = 0;
        }
        break;

      case 'closing2': {
        const closeDuration = 0.07;
        this.blinkValue = Math.min(1, this.timer / closeDuration);
        if (this.timer >= closeDuration) {
          this.phase = 'opening2';
          this.timer = 0;
        }
        break;
      }

      case 'opening2': {
        const openDuration = 0.10;
        this.blinkValue = Math.max(0, 1.0 - this.timer / openDuration);
        if (this.timer >= openDuration) {
          this.phase = 'idle';
          this.resetInterval();
        }
        break;
      }
    }

    return this.blinkValue;
  }

  public getBlinkValue(): number {
    return this.blinkValue;
  }

  public getPhase(): BlinkPhase {
    return this.phase;
  }

  public triggerBlinkNow(): void {
    this.phase = 'closing';
    this.timer = 0;
  }
}

// ============================================================================
// BREATHING CONTROLLER: Slow sine ~0.25 Hz on chest/spine/shoulders, tiny amplitude,
// slightly deeper after long sentences. Must not conflict with the Phase 1 head fix.
// ============================================================================
export class VrmBreathingController {
  private deepBreathMultiplier = 1.0;
  private smoothedSpinePitch = 0;
  private smoothedChestPitch = 0;
  private smoothedShoulderElevation = 0;

  /**
   * Triggers a deeper breath cycle after long sentences.
   */
  public triggerDeepBreath(intensity = 1.8): void {
    this.deepBreathMultiplier = Math.max(this.deepBreathMultiplier, intensity);
  }

  public update(params: {
    elapsed: number;
    delta: number;
    vrm: VRM;
    amplitudeDeg?: number;
    enabled?: boolean;
  }): { spinePitchDeg: number; chestPitchDeg: number; shoulderElevRad: number } {
    const { elapsed, delta, vrm, amplitudeDeg = 0.35, enabled = true } = params;

    // Decay deep breath multiplier smoothly back to 1.0 over ~4 seconds (~1 breath cycle)
    this.deepBreathMultiplier = THREE.MathUtils.damp(this.deepBreathMultiplier, 1.0, 0.75, delta);

    if (!enabled) {
      this.smoothedSpinePitch = THREE.MathUtils.damp(this.smoothedSpinePitch, 0, 4, delta);
      this.smoothedChestPitch = THREE.MathUtils.damp(this.smoothedChestPitch, 0, 4, delta);
      this.smoothedShoulderElevation = THREE.MathUtils.damp(this.smoothedShoulderElevation, 0, 4, delta);
      return { spinePitchDeg: 0, chestPitchDeg: 0, shoulderElevRad: 0 };
    }

    // Slow sine wave at ~0.25 Hz (one cycle every 4.0 seconds)
    const freqHz = 0.25;
    const sine = Math.sin(elapsed * freqHz * Math.PI * 2);

    // Tiny amplitude calculations
    const baseAmpRad = THREE.MathUtils.degToRad(amplitudeDeg);
    const spineTarget = sine * baseAmpRad * 0.7 * this.deepBreathMultiplier;
    const chestTarget = sine * baseAmpRad * 0.5 * this.deepBreathMultiplier;
    const shoulderTarget = Math.max(0, sine) * baseAmpRad * 0.25 * this.deepBreathMultiplier;

    this.smoothedSpinePitch = THREE.MathUtils.damp(this.smoothedSpinePitch, spineTarget, 4, delta);
    this.smoothedChestPitch = THREE.MathUtils.damp(this.smoothedChestPitch, chestTarget, 4, delta);
    this.smoothedShoulderElevation = THREE.MathUtils.damp(this.smoothedShoulderElevation, shoulderTarget, 4, delta);

    // 1. Spine pitch
    const spineNode = vrm.humanoid?.getNormalizedBoneNode('spine');
    if (spineNode) {
      spineNode.rotation.x = this.smoothedSpinePitch;
    }

    // 2. Chest pitch
    const chestNode =
      vrm.humanoid?.getNormalizedBoneNode('chest') ||
      vrm.humanoid?.getNormalizedBoneNode('upperChest');
    if (chestNode) {
      chestNode.rotation.x = this.smoothedChestPitch;
    }

    // 3. Shoulders subtle rise & fall
    const leftShoulder = vrm.humanoid?.getNormalizedBoneNode('leftShoulder');
    const rightShoulder = vrm.humanoid?.getNormalizedBoneNode('rightShoulder');
    if (leftShoulder) {
      leftShoulder.rotation.z = -this.smoothedShoulderElevation;
    }
    if (rightShoulder) {
      rightShoulder.rotation.z = this.smoothedShoulderElevation;
    }

    // Note: Head and eyes are never touched by breathing, preserving the Phase 1 head fix!

    return {
      spinePitchDeg: THREE.MathUtils.RAD2DEG * this.smoothedSpinePitch,
      chestPitchDeg: THREE.MathUtils.RAD2DEG * this.smoothedChestPitch,
      shoulderElevRad: this.smoothedShoulderElevation,
    };
  }

  public getDeepBreathMultiplier(): number {
    return this.deepBreathMultiplier;
  }
}

// ============================================================================
// MAIN VRM MOTION CONTROLLER
// ============================================================================
export class VrmMotionController {
  // Pre-allocated scratch math objects (zero per-frame allocations)
  private readonly _targetHeadEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly _targetHeadQuat = new THREE.Quaternion();
  private readonly _identityQuat = new THREE.Quaternion();
  private readonly _telemetryEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly _camWorldPos = new THREE.Vector3();

  private activeEvent: GestureTag = 'none';
  private eventElapsed = 0;
  private eventDuration = 0;

  private smoothedLookAtYaw = 0;
  private smoothedLookAtPitch = 0;

  private lastExecutionOrder: VrmPipelineStage[] = [];
  private lastHeadAngleFromRestDeg = 0;
  private lastHeadEulerDeg = { pitch: 0, yaw: 0, roll: 0 };

  // Sub-controllers for Lip-Sync, Emotion, Blink, and Breathing
  public readonly lipSync = new VrmLipSyncProcessor();
  public readonly emotion = new VrmEmotionController();
  public readonly blink = new VrmBlinkController();
  public readonly breathing = new VrmBreathingController();

  // State behaviors
  private currentInterviewerState: InterviewerState = 'Idle';
  private listeningNodTimer = 0;
  private prevWasSpeaking = false;

  private mouthMapping: VrmMouthMapping = {
    useExpressionManager: true,
    useBlendShapeProxy: false,
    expressionNames: { aa: 'aa', ih: 'ih', ou: 'ou', ee: 'ee', oh: 'oh' },
  };

  /**
   * On load:
   * 1. Logs all available expressions (vrm.expressionManager.expressionMap keys) to console.
   * 2. If the model has no aa/ih/ou/ee/oh, finds the real mouth morph targets on the face mesh
   *    (e.g. names containing "MTH", "mouth", "jawOpen", "A", "I", "U", "E", "O") via morphTargetDictionary.
   * 3. Prints the chosen mapping to console.
   */
  public initVrmExpressions(vrm: VRM): VrmMouthMapping {
    let expressionKeys: string[] = [];
    let useExpressionManager = false;
    let useBlendShapeProxy = false;

    if (vrm.expressionManager) {
      useExpressionManager = true;
      if (vrm.expressionManager.expressionMap) {
        expressionKeys = Object.keys(vrm.expressionManager.expressionMap);
      } else if (Array.isArray((vrm.expressionManager as any).expressions)) {
        expressionKeys = (vrm.expressionManager as any).expressions.map((e: any) => e.expressionName);
      } else if ((vrm.expressionManager as any).values) {
        expressionKeys = Object.keys((vrm.expressionManager as any).values);
      }
    } else if ((vrm as any).blendShapeProxy) {
      useBlendShapeProxy = true;
      if ((vrm as any).blendShapeProxy.blendShapeGroupNames) {
        expressionKeys = (vrm as any).blendShapeProxy.blendShapeGroupNames;
      }
    }

    // Task 3: On load, log all available expressions (vrm.expressionManager.expressionMap keys) to console
    console.log('[VRM Expressions] Loaded model available expressions (expressionMap keys):', expressionKeys);

    const hasVrm1Vowels = ['aa', 'ih', 'ou', 'ee', 'oh'].some((v) => expressionKeys.includes(v));
    const hasVrm0Vowels = ['a', 'i', 'u', 'e', 'o', 'A', 'I', 'U', 'E', 'O'].some((v) => expressionKeys.includes(v));

    const mapping: VrmMouthMapping = {
      useExpressionManager,
      useBlendShapeProxy,
      expressionNames: {
        aa: expressionKeys.includes('aa') ? 'aa' : (expressionKeys.includes('a') ? 'a' : 'A'),
        ih: expressionKeys.includes('ih') ? 'ih' : (expressionKeys.includes('i') ? 'i' : 'I'),
        ou: expressionKeys.includes('ou') ? 'ou' : (expressionKeys.includes('u') ? 'u' : 'U'),
        ee: expressionKeys.includes('ee') ? 'ee' : (expressionKeys.includes('e') ? 'e' : 'E'),
        oh: expressionKeys.includes('oh') ? 'oh' : (expressionKeys.includes('o') ? 'o' : 'O'),
      },
    };

    if (hasVrm1Vowels || hasVrm0Vowels) {
      console.log('[VRM Expressions] Using VRM expression system for mouth visemes:', mapping.expressionNames);
    } else {
      // Find real mouth morph targets on the face mesh via morphTargetDictionary
      const customMorphs: Record<string, { mesh: THREE.Mesh; name: string }> = {};
      const chosenMapping: Record<string, string> = {};

      vrm.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.morphTargetDictionary && mesh.morphTargetInfluences) {
          const dict = mesh.morphTargetDictionary;
          const dictKeys = Object.keys(dict);

          const findMatch = (candidates: string[]) => {
            for (const cand of candidates) {
              const exact = dictKeys.find((k) => k.toLowerCase() === cand.toLowerCase());
              if (exact) return exact;
              const partial = dictKeys.find((k) => k.toLowerCase().includes(cand.toLowerCase()));
              if (partial) return partial;
            }
            return undefined;
          };

          if (!customMorphs.aa) {
            const m = findMatch(['Fcl_MTH_A', 'mouth_a', 'mouthOpen', 'jawOpen', 'MTH_A', 'Mouth_A', 'A']);
            if (m) { customMorphs.aa = { mesh, name: m }; chosenMapping.aa = `${mesh.name || 'Face'}:${m}`; }
          }
          if (!customMorphs.ih) {
            const m = findMatch(['Fcl_MTH_I', 'mouth_i', 'MTH_I', 'Mouth_I', 'I']);
            if (m) { customMorphs.ih = { mesh, name: m }; chosenMapping.ih = `${mesh.name || 'Face'}:${m}`; }
          }
          if (!customMorphs.ou) {
            const m = findMatch(['Fcl_MTH_U', 'mouth_u', 'MTH_U', 'Mouth_U', 'U']);
            if (m) { customMorphs.ou = { mesh, name: m }; chosenMapping.ou = `${mesh.name || 'Face'}:${m}`; }
          }
          if (!customMorphs.ee) {
            const m = findMatch(['Fcl_MTH_E', 'mouth_e', 'MTH_E', 'Mouth_E', 'E']);
            if (m) { customMorphs.ee = { mesh, name: m }; chosenMapping.ee = `${mesh.name || 'Face'}:${m}`; }
          }
          if (!customMorphs.oh) {
            const m = findMatch(['Fcl_MTH_O', 'mouth_o', 'MTH_O', 'Mouth_O', 'O']);
            if (m) { customMorphs.oh = { mesh, name: m }; chosenMapping.oh = `${mesh.name || 'Face'}:${m}`; }
          }
        }
      });

      mapping.customMorphs = customMorphs;
      console.log('[VRM Expressions] Fallback: Model has no aa/ih/ou/ee/oh in expressionManager. Chosen face mesh morph target mapping:', chosenMapping);
    }

    this.mouthMapping = mapping;
    return mapping;
  }

  public triggerGestureEvent(gesture: GestureTag): void {
    if (gesture === 'none') {
      return;
    }
    this.activeEvent = gesture;
    this.eventElapsed = 0;
    this.eventDuration = GESTURE_DURATIONS[gesture] ?? 1.0;
  }

  public triggerDeepBreath(intensity = 1.8): void {
    this.breathing.triggerDeepBreath(intensity);
  }

  public setMood(mood: MoodTag, intensity = 0.38): void {
    this.emotion.setMood(mood, intensity);
  }

  public setInterviewerState(state: InterviewerState): void {
    this.currentInterviewerState = state;
  }

  public resetHeadAndGaze(vrm?: VRM | null): void {
    this.activeEvent = 'none';
    this.eventElapsed = 0;
    this.eventDuration = 0;
    this.smoothedLookAtYaw = 0;
    this.smoothedLookAtPitch = 0;
    this.lastHeadAngleFromRestDeg = 0;
    this.lastHeadEulerDeg = { pitch: 0, yaw: 0, roll: 0 };
    this.lipSync.reset();

    if (vrm) {
      const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
      if (headNode) headNode.quaternion.identity();
      const spineNode = vrm.humanoid?.getNormalizedBoneNode('spine');
      if (spineNode) spineNode.quaternion.identity();
      const chestNode = vrm.humanoid?.getNormalizedBoneNode('chest');
      if (chestNode) chestNode.quaternion.identity();
      if (vrm.lookAt) {
        vrm.lookAt.reset();
        vrm.lookAt.update(0);
      }
    }
  }

  /**
   * Executes one frame in strict deterministic order:
   * 1. mixer -> 2. procedural layers -> 3. vrm.lookAt -> 4. vrm.update(delta)
   */
  public stepFrame(params: {
    vrm: VRM;
    mixer: THREE.AnimationMixer | null;
    camera: THREE.Object3D;
    delta: number;
    elapsed: number;
    config: VrmMotionConfig;
    expressions?: ExpressionTargets;
    interviewerState?: InterviewerState;
    moodTag?: MoodTag;
    gestureTag?: GestureTag;
    lipSyncVolume?: number;
    lipSyncFreqData?: Uint8Array;
  }): VrmMotionTelemetry {
    const {
      vrm,
      mixer,
      camera,
      delta,
      elapsed,
      config,
      expressions,
      interviewerState = this.currentInterviewerState,
      moodTag,
      gestureTag,
      lipSyncVolume = 0,
      lipSyncFreqData,
    } = params;

    const order: VrmPipelineStage[] = [];
    this.currentInterviewerState = interviewerState;
    if (moodTag) {
      this.emotion.setMood(moodTag);
    }
    if (gestureTag && gestureTag !== 'none' && this.activeEvent === 'none') {
      this.triggerGestureEvent(gestureTag);
    }

    // Detect speech finish transition to trigger deep breath recovery after sentences
    const isSpeaking = interviewerState === 'Speaking' || lipSyncVolume > 0.05;
    if (this.prevWasSpeaking && !isSpeaking) {
      this.breathing.triggerDeepBreath(1.8);
    }
    this.prevWasSpeaking = isSpeaking;

    // -------------------------------------------------------------------------
    // 1. MIXER LAYER (arms only; head/spine/eyes stripped by BONE_OWNERSHIP)
    // -------------------------------------------------------------------------
    if (config.layers.mixer && mixer) {
      mixer.update(delta);
    }
    order.push('mixer');

    // -------------------------------------------------------------------------
    // 2. PROCEDURAL LAYERS (spine/chest/shoulders=breathing, head=headCtrl)
    // -------------------------------------------------------------------------
    const breathingResult = this.breathing.update({
      elapsed,
      delta,
      vrm,
      amplitudeDeg: config.breathingAmplitudeDeg,
      enabled: config.layers.breathing,
    });

    const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
    if (headNode) {
      let targetPitch = 0;
      let targetYaw = 0;
      let targetRoll = 0;

      // 2a. Idle head micro-motion (strictly <= 1.5 deg, 0.1 - 0.3 Hz)
      if (config.layers.idleHead) {
        const { amplitudeDeg, freqHz } = clampIdleHeadParams(
          config.idleHeadAmplitudeDeg,
          config.idleHeadFreqHz
        );
        const ampRad = THREE.MathUtils.degToRad(amplitudeDeg);
        const twoPi = Math.PI * 2;
        const pitchFreq = THREE.MathUtils.clamp(freqHz * 0.8, 0.1, 0.3);
        targetYaw += ampRad * 0.75 * Math.sin(elapsed * freqHz * twoPi);
        targetPitch += ampRad * 0.6 * Math.sin(elapsed * pitchFreq * twoPi + 1.3);
      }

      // 2b. State-based head postures
      if (interviewerState === 'Listening') {
        // Listening: occasional slow gentle nod every 4 seconds if no active event
        this.listeningNodTimer += delta;
        if (this.listeningNodTimer >= 4.0 && this.activeEvent === 'none') {
          this.triggerGestureEvent('nod');
          this.listeningNodTimer = 0;
        }
      } else if (interviewerState === 'Thinking') {
        // Thinking: slight thoughtful tilt
        targetRoll += 0.035;
        targetPitch -= 0.02;
      }

      // 2c. Event-only nods / tilts / bows (finite one-shot envelope)
      if (config.layers.eventGestures && this.activeEvent !== 'none') {
        this.eventElapsed += delta;
        const evt = evaluateEventGestureOffsets(
          this.activeEvent,
          this.eventElapsed,
          this.eventDuration
        );
        targetPitch += evt.pitchRad;
        targetYaw += evt.yawRad;
        targetRoll += evt.rollRad;
        if (evt.done) {
          this.activeEvent = 'none';
          this.eventElapsed = 0;
          this.eventDuration = 0;
        }
      } else if (!config.layers.eventGestures && this.activeEvent !== 'none') {
        this.activeEvent = 'none';
        this.eventElapsed = 0;
        this.eventDuration = 0;
      }

      // Single slerp write onto head bone (zero bone fighting, zero drift)
      this._targetHeadEuler.set(targetPitch, targetYaw, targetRoll, 'YXZ');
      this._targetHeadQuat.setFromEuler(this._targetHeadEuler);
      const slerpSpeed = THREE.MathUtils.clamp(config.headSlerpSpeed, 0.5, 30);
      const slerpAlpha = 1 - Math.exp(-slerpSpeed * delta);
      headNode.quaternion.slerp(this._targetHeadQuat, slerpAlpha);

      this._telemetryEuler.setFromQuaternion(headNode.quaternion, 'YXZ');
      this.lastHeadEulerDeg = {
        pitch: THREE.MathUtils.RAD2DEG * this._telemetryEuler.x,
        yaw: THREE.MathUtils.RAD2DEG * this._telemetryEuler.y,
        roll: THREE.MathUtils.RAD2DEG * this._telemetryEuler.z,
      };
      this.lastHeadAngleFromRestDeg =
        THREE.MathUtils.RAD2DEG * headNode.quaternion.angleTo(this._identityQuat);
    }

    // 2d. Expressions: Lip-sync (aa, ih, ou, ee, oh), Emotions & Blinking
    let currentVowels: VrmVowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    let currentBlink = 0;
    let currentEmotions: EmotionWeights = {
      happy: 0,
      neutral: 1,
      thinking: 0,
      concerned: 0,
      surprised: 0,
      serious: 0,
    };

    if (expressions) {
      // Direct explicit expression targets passed (e.g. from tests or overrides)
      currentBlink = expressions.blink ?? 0;
      currentVowels = {
        aa: expressions.aa ?? 0,
        ih: expressions.ih ?? 0,
        ou: expressions.ou ?? 0,
        ee: expressions.ee ?? 0,
        oh: expressions.oh ?? 0,
      };
      currentEmotions = {
        happy: expressions.happy ?? 0,
        neutral: expressions.neutral ?? 0,
        thinking: expressions.thinking ?? 0,
        concerned: expressions.concerned ?? 0,
        surprised: expressions.surprised ?? 0,
        serious: expressions.serious ?? 0,
      };
    } else {
      // Integrated procedural controllers
      currentBlink = this.blink.update(delta);
      currentVowels = this.lipSync.update({
        volume: lipSyncVolume,
        freqData: lipSyncFreqData,
        delta,
        isSpeaking,
      });
      const maxMouthOpen = Math.max(
        currentVowels.aa,
        currentVowels.ih,
        currentVowels.ou,
        currentVowels.ee,
        currentVowels.oh
      );
      currentEmotions = this.emotion.update({
        delta,
        mouthOpen: maxMouthOpen,
        isSpeaking,
      });
    }

    // Apply expressions strictly through VRM expressionManager (v1.x) or blendShapeProxy (v0.x)
    if (vrm.expressionManager) {
      const mgr = vrm.expressionManager;
      const setVrm1 = (primary: string, val: number, aliases: string[] = []) => {
        const clampedVal = THREE.MathUtils.clamp(val, 0, 1);
        for (const n of [primary, ...aliases]) {
          if (typeof mgr.getExpression === 'function') {
            if (mgr.getExpression(n)) {
              mgr.setValue(n, clampedVal);
              return;
            }
          } else if (typeof mgr.setValue === 'function') {
            mgr.setValue(n, clampedVal);
            return;
          }
        }

        // If fallback morph targets mapped on face mesh
        if (this.mouthMapping?.customMorphs) {
          const custom = this.mouthMapping.customMorphs[primary];
          if (custom?.mesh?.morphTargetInfluences && custom.mesh.morphTargetDictionary) {
            const idx = custom.mesh.morphTargetDictionary[custom.name];
            if (typeof idx === 'number' && custom.mesh.morphTargetInfluences[idx] !== undefined) {
              custom.mesh.morphTargetInfluences[idx] = clampedVal;
              return;
            }
          }
        }
      };

      // 5 standard VRM 1.0 vowel mouth shapes
      setVrm1(this.mouthMapping.expressionNames.aa || 'aa', currentVowels.aa, ['a', 'A', 'Fcl_MTH_A', 'mouthOpen', 'jawOpen']);
      setVrm1(this.mouthMapping.expressionNames.ih || 'ih', currentVowels.ih, ['i', 'I', 'Fcl_MTH_I']);
      setVrm1(this.mouthMapping.expressionNames.ou || 'ou', currentVowels.ou, ['u', 'U', 'Fcl_MTH_U']);
      setVrm1(this.mouthMapping.expressionNames.ee || 'ee', currentVowels.ee, ['e', 'E', 'Fcl_MTH_E']);
      setVrm1(this.mouthMapping.expressionNames.oh || 'oh', currentVowels.oh, ['o', 'O', 'Fcl_MTH_O']);

      // Blinking & Emotions
      setVrm1('blink', currentBlink, ['Blink', 'blinkLeft', 'blinkRight', 'Fcl_EYE_Close']);
      setVrm1('happy', currentEmotions.happy, ['joy', 'Joy', 'Fcl_ALL_Joy']);
      setVrm1('neutral', currentEmotions.neutral, ['Neutral', 'Fcl_ALL_Neutral']);
      setVrm1('surprised', currentEmotions.surprised, ['Surprised', 'Fcl_ALL_Surprised']);
      setVrm1('concerned', currentEmotions.concerned, ['sad', 'sorrow', 'Sad', 'Sorrow', 'Fcl_ALL_Sorrow']);
      setVrm1('serious', currentEmotions.serious, ['angry', 'Angry', 'Fcl_ALL_Angry']);
    } else if ((vrm as any).blendShapeProxy) {
      // v0.x: vrm.blendShapeProxy.setValue(VRMSchema.BlendShapePresetName.A / I / U / E / O, value)
      const proxy = (vrm as any).blendShapeProxy;
      try {
        proxy.setValue('A', currentVowels.aa);
        proxy.setValue('I', currentVowels.ih);
        proxy.setValue('U', currentVowels.ou);
        proxy.setValue('E', currentVowels.ee);
        proxy.setValue('O', currentVowels.oh);
        proxy.setValue('Blink', currentBlink);
        proxy.setValue('Joy', currentEmotions.happy);
        proxy.setValue('Neutral', currentEmotions.neutral);
        proxy.setValue('Surprised', currentEmotions.surprised);
        proxy.setValue('Sorrow', currentEmotions.concerned);
        proxy.setValue('Angry', currentEmotions.serious);
      } catch (err) {
        console.warn('[blendShapeProxy] error:', err);
      }
    }

    order.push('procedural');

    // -------------------------------------------------------------------------
    // 3. VRM.LOOKAT LAYER (target = camera, deadzone, +-15 yaw / +-8 pitch clamp, smoothing)
    // -------------------------------------------------------------------------
    vrm.humanoid?.update();
    vrm.scene.updateMatrixWorld(true);

    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = false;
      if (config.layers.lookAt) {
        vrm.lookAt.target = camera;
        camera.updateMatrixWorld();
        camera.getWorldPosition(this._camWorldPos);

        // In Thinking state, add subtle natural gaze wander
        if (interviewerState === 'Thinking') {
          this._camWorldPos.x += Math.sin(elapsed * 0.5) * 0.15;
          this._camWorldPos.y += 0.08;
        }

        vrm.lookAt.lookAt(this._camWorldPos);

        const deadzone =
          interviewerState === 'Listening'
            ? Math.min(1.0, config.lookAtDeadzoneDeg)
            : config.lookAtDeadzoneDeg;

        const dzYaw = applyDeadzone(vrm.lookAt.yaw, deadzone);
        const dzPitch = applyDeadzone(vrm.lookAt.pitch, deadzone);
        const clamped = clampLookAtAngles(
          dzYaw,
          dzPitch,
          config.lookAtMaxYawDeg,
          config.lookAtMaxPitchDeg
        );

        const smoothSpeed = THREE.MathUtils.clamp(
          interviewerState === 'Listening' ? config.lookAtSmoothing * 1.2 : config.lookAtSmoothing,
          0.5,
          30
        );
        this.smoothedLookAtYaw = THREE.MathUtils.damp(
          this.smoothedLookAtYaw,
          clamped.yawDeg,
          smoothSpeed,
          delta
        );
        this.smoothedLookAtPitch = THREE.MathUtils.damp(
          this.smoothedLookAtPitch,
          clamped.pitchDeg,
          smoothSpeed,
          delta
        );
      } else {
        vrm.lookAt.target = null;
        this.smoothedLookAtYaw = THREE.MathUtils.damp(this.smoothedLookAtYaw, 0, 8, delta);
        this.smoothedLookAtPitch = THREE.MathUtils.damp(this.smoothedLookAtPitch, 0, 8, delta);
      }

      vrm.lookAt.yaw = this.smoothedLookAtYaw;
      vrm.lookAt.pitch = this.smoothedLookAtPitch;
      vrm.lookAt.update(delta);
    }
    order.push('lookAt');

    // -------------------------------------------------------------------------
    // 4. VRM.UPDATE(DELTA) LAST (expressions, constraints, spring bones, materials)
    // -------------------------------------------------------------------------
    vrm.update(delta);
    order.push('vrm.update');

    this.lastExecutionOrder = order;
    return {
      ...this.getTelemetry(),
      spinePitchDeg: breathingResult.spinePitchDeg,
      chestPitchDeg: breathingResult.chestPitchDeg,
      shoulderElevDeg: THREE.MathUtils.RAD2DEG * breathingResult.shoulderElevRad,
      vowels: currentVowels,
      blinkValue: currentBlink,
      emotionWeights: currentEmotions,
      interviewerState,
    };
  }

  public getTelemetry(): VrmMotionTelemetry {
    return {
      pipelineOrder: [...this.lastExecutionOrder],
      headEulerDeg: { ...this.lastHeadEulerDeg },
      headAngleFromRestDeg: this.lastHeadAngleFromRestDeg,
      lookAtDeg: {
        yaw: this.smoothedLookAtYaw,
        pitch: this.smoothedLookAtPitch,
      },
      spinePitchDeg: THREE.MathUtils.RAD2DEG * 0,
      activeEvent: this.activeEvent,
      eventProgress:
        this.eventDuration > 0
          ? THREE.MathUtils.clamp(this.eventElapsed / this.eventDuration, 0, 1)
          : 0,
      boneOwnership: BONE_OWNERSHIP,
    };
  }
}
