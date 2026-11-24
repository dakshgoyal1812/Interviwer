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
// With Attack/Release smoothing, Noise Gate, Max-Open limit, and full closure on silence.
// ============================================================================
export interface LipSyncConfig {
  noiseGate: number;       // default 0.05
  maxOpenLimit: number;    // default 0.85
  attackSmoothing: number; // default 28.0 (fast opening)
  releaseSmoothing: number;// default 12.0 (natural smooth closure)
}

export class VrmLipSyncProcessor {
  private currentVowels: VrmVowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  private config: LipSyncConfig;

  constructor(config?: Partial<LipSyncConfig>) {
    this.config = {
      noiseGate: config?.noiseGate ?? 0.05,
      maxOpenLimit: config?.maxOpenLimit ?? 0.85,
      attackSmoothing: config?.attackSmoothing ?? 28.0,
      releaseSmoothing: config?.releaseSmoothing ?? 12.0,
    };
  }

  public update(params: {
    volume: number;
    freqData?: Uint8Array;
    delta: number;
    isSpeaking?: boolean;
  }): VrmVowelWeights {
    const { volume, freqData, delta, isSpeaking = true } = params;
    const { noiseGate, maxOpenLimit, attackSmoothing, releaseSmoothing } = this.config;

    // Noise gate: if volume is below threshold or speaker is inactive, target is strictly 0
    const isSilenced = !isSpeaking || volume <= noiseGate;
    const effectiveVolume = isSilenced ? 0 : Math.min(1, (volume - noiseGate) / (1 - noiseGate));

    let targetAa = 0;
    let targetIh = 0;
    let targetOu = 0;
    let targetEe = 0;
    let targetOh = 0;

    if (!isSilenced && effectiveVolume > 0) {
      if (freqData && freqData.length >= 16) {
        // Formant peak and mean extraction across standard speech frequency bands:
        const getBandEnergy = (start: number, end: number) => {
          let maxVal = 0;
          let sumVal = 0;
          const count = end - start + 1;
          for (let i = start; i <= end; i++) {
            const v = freqData[i] || 0;
            if (v > maxVal) maxVal = v;
            sumVal += v;
          }
          return 0.7 * (maxVal / 255) + 0.3 * (sumVal / count / 255);
        };

        // Low bins 1..3 (~180 - 600 Hz): /u/, /o/
        const lowEnergy = getBandEnergy(1, 3);

        // Mid-low bins 4..8 (~700 - 1500 Hz): /a/, /o/
        const midLowEnergy = getBandEnergy(4, 8);

        // Mid-high bins 9..18 (~1600 - 3200 Hz): /i/, /e/
        const midHighEnergy = getBandEnergy(9, 18);

        // High bins 19..32 (~3400 - 6000 Hz): sibilance / high front
        const highEnergy = getBandEnergy(19, 32);

        targetAa = Math.min(maxOpenLimit, midLowEnergy * 1.5);
        targetOh = Math.min(maxOpenLimit, lowEnergy * 1.3);
        targetOu = Math.min(maxOpenLimit, lowEnergy * 0.9 + midLowEnergy * 0.3);
        targetEe = Math.min(maxOpenLimit, midHighEnergy * 1.35);
        targetIh = Math.min(maxOpenLimit, midHighEnergy * 0.8 + highEnergy * 0.5);
      } else {
        // Acoustic vowel model when only scalar volume is provided
        targetAa = Math.min(maxOpenLimit, effectiveVolume * 0.85);
        targetOu = Math.min(maxOpenLimit, effectiveVolume * 0.35);
        targetOh = Math.min(maxOpenLimit, effectiveVolume * 0.45);
        targetEe = Math.min(maxOpenLimit, effectiveVolume * 0.25);
        targetIh = Math.min(maxOpenLimit, effectiveVolume * 0.2);
      }
    }

    // Apply attack/release smoothing per vowel shape
    const smoothVowel = (current: number, target: number): number => {
      if (target <= 0.0001) {
        // Fast clean release to 0 on silence (mouth fully closes)
        const alpha = 1 - Math.exp(-releaseSmoothing * 1.6 * delta);
        const next = current * (1 - alpha);
        return next < 0.005 ? 0 : next;
      }
      const isAttack = target > current;
      const speed = isAttack ? attackSmoothing : releaseSmoothing;
      const alpha = 1 - Math.exp(-speed * delta);
      return Math.min(maxOpenLimit, THREE.MathUtils.lerp(current, target, alpha));
    };

    this.currentVowels.aa = smoothVowel(this.currentVowels.aa, targetAa);
    this.currentVowels.ih = smoothVowel(this.currentVowels.ih, targetIh);
    this.currentVowels.ou = smoothVowel(this.currentVowels.ou, targetOu);
    this.currentVowels.ee = smoothVowel(this.currentVowels.ee, targetEe);
    this.currentVowels.oh = smoothVowel(this.currentVowels.oh, targetOh);

    return { ...this.currentVowels };
  }

  public getVowels(): VrmVowelWeights {
    return { ...this.currentVowels };
  }

  public reset(): void {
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

    if (vrm.expressionManager) {
      const setExpr = (primary: string, val: number | undefined, aliases: string[] = []) => {
        if (typeof val !== 'number') return;
        const mgr = vrm.expressionManager!;
        const clampedVal = THREE.MathUtils.clamp(val, 0, 1);
        const allNames = [primary, ...aliases];
        let applied = false;

        for (const n of allNames) {
          if (typeof mgr.getExpression === 'function') {
            if (mgr.getExpression(n)) {
              mgr.setValue(n, clampedVal);
              applied = true;
            }
          } else if (typeof mgr.setValue === 'function') {
            mgr.setValue(n, clampedVal);
            applied = true;
          }
        }

        // Case-insensitive expression search fallback
        if (!applied && Array.isArray(mgr.expressions)) {
          const lower = primary.toLowerCase();
          for (const expr of mgr.expressions) {
            if (expr && typeof expr.expressionName === 'string' && expr.expressionName.toLowerCase() === lower) {
              expr.weight = clampedVal;
              applied = true;
              break;
            }
          }
        }

        // Direct mesh morph target fallback for VRMs without registered expression bindings
        if (!applied) {
          vrm.scene.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (mesh.morphTargetDictionary && mesh.morphTargetInfluences) {
              for (const n of allNames) {
                const idx = mesh.morphTargetDictionary[n];
                if (typeof idx === 'number' && mesh.morphTargetInfluences[idx] !== undefined) {
                  mesh.morphTargetInfluences[idx] = clampedVal;
                }
              }
            }
          });
        }
      };

      setExpr('blink', currentBlink, ['Blink', 'blinkLeft', 'blinkRight', 'Fcl_EYE_Close']);
      // 5 standard VRM vowel mouth shapes with VRM 0.0, VRoid, and viseme fallbacks
      setExpr('aa', currentVowels.aa, ['a', 'A', 'Fcl_MTH_A', 'mouthOpen', 'jawOpen', 'viseme_aa']);
      setExpr('ih', currentVowels.ih, ['i', 'I', 'Fcl_MTH_I', 'viseme_I', 'viseme_ih']);
      setExpr('ou', currentVowels.ou, ['u', 'U', 'Fcl_MTH_U', 'viseme_U', 'viseme_ou']);
      setExpr('ee', currentVowels.ee, ['e', 'E', 'Fcl_MTH_E', 'viseme_E', 'viseme_ee']);
      setExpr('oh', currentVowels.oh, ['o', 'O', 'Fcl_MTH_O', 'viseme_O', 'viseme_oh']);

      // Emotions with VRM 0.0 fallbacks
      setExpr('happy', currentEmotions.happy, ['joy', 'Joy', 'Fcl_ALL_Joy']);
      setExpr('neutral', currentEmotions.neutral, ['Neutral', 'Fcl_ALL_Neutral']);
      setExpr('surprised', currentEmotions.surprised, ['Surprised', 'Fcl_ALL_Surprised']);
      setExpr('concerned', currentEmotions.concerned, ['sad', 'sorrow', 'Sad', 'Sorrow', 'Fcl_ALL_Sorrow']);
      setExpr('serious', currentEmotions.serious, ['angry', 'Angry', 'Fcl_ALL_Angry']);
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
