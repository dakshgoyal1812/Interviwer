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
  resolvedNames?: Record<string, string | null>;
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
  idleHeadAmplitudeDeg: 0,
  idleHeadFreqHz: 0.15,
  headSlerpSpeed: 5.0,
  lookAtDeadzoneDeg: 2.0,
  lookAtMaxYawDeg: 15.0,
  lookAtMaxPitchDeg: 8.0,
  lookAtSmoothing: 5.0,
  breathingAmplitudeDeg: 0.22,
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
  relaxed?: number;
  neutral?: number;
  thinking?: number;
  concerned?: number;
  surprised?: number;
  serious?: number;
  sad?: number;
  angry?: number;
  [key: string]: number | undefined;
}

export type VrmExpressionTargets = ExpressionTargets;

export type TouchReactionType = 'headPat' | 'shoulderTap';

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
  voiceEnergy?: number;
  blinkValue?: number;
  emotionWeights?: {
    happy: number;
    neutral: number;
    thinking: number;
    concerned: number;
    surprised: number;
    serious: number;
    relaxed?: number;
  };
  vrmPresets?: {
    happy: number;
    relaxed: number;
    sad: number;
    angry: number;
    surprised: number;
    neutral: number;
  };
  interviewerState?: InterviewerState;
  moodTag?: MoodTag;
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
  bow: 1.8,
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
    return { pitchRad: 0.22 * bell, yawRad: 0, rollRad: 0, done };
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

// ============================================================================
// MODEL-INDEPENDENT WORLD-ALIGNED ARM REST POSE (Ported from Waguri AvatarCanvas)
// Aligns upper/lower arms by world direction so VRM 0.x & 1.0 rigs both rest
// naturally instead of twisting or raising arms.
// ============================================================================
const ARM_REST_TARGETS = {
  left: {
    upper: new THREE.Vector3(0.28, -0.95, 0.08).normalize(),
    lower: new THREE.Vector3(0.20, -0.90, 0.32).normalize(),
  },
  right: {
    upper: new THREE.Vector3(-0.28, -0.95, 0.08).normalize(),
    lower: new THREE.Vector3(-0.20, -0.90, 0.32).normalize(),
  },
};

function computeWorldAlignedArmQuats(vrm: VRM): {
  leftUpper?: THREE.Quaternion;
  rightUpper?: THREE.Quaternion;
  leftLower?: THREE.Quaternion;
  rightLower?: THREE.Quaternion;
} {
  const humanoid = vrm.humanoid;
  if (!humanoid) return {};

  const alignDelta = (bone: THREE.Object3D, child: THREE.Object3D, targetDir: THREE.Vector3) => {
    child.updateWorldMatrix(true, false);
    const from = new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld);
    const to = new THREE.Vector3().setFromMatrixPosition(child.matrixWorld);
    const bindDir = to.sub(from);
    if (bindDir.lengthSq() < 1e-6) return new THREE.Quaternion();
    bindDir.normalize();
    const worldQuat = new THREE.Quaternion();
    bone.getWorldQuaternion(worldQuat);
    const rot = new THREE.Quaternion().setFromUnitVectors(bindDir, targetDir);
    return worldQuat.clone().invert().multiply(rot).multiply(worldQuat);
  };

  const out: {
    leftUpper?: THREE.Quaternion;
    rightUpper?: THREE.Quaternion;
    leftLower?: THREE.Quaternion;
    rightLower?: THREE.Quaternion;
  } = {};

  vrm.scene.updateMatrixWorld(true);

  for (const side of ['left', 'right'] as const) {
    const upper = humanoid.getNormalizedBoneNode(`${side}UpperArm` as VRMHumanBoneName);
    const lower = humanoid.getNormalizedBoneNode(`${side}LowerArm` as VRMHumanBoneName);
    const hand = humanoid.getNormalizedBoneNode(`${side}Hand` as VRMHumanBoneName);
    if (!upper || !lower || !hand) continue;

    // Reset to bind orientation before measuring bind direction
    const prevUpper = upper.quaternion.clone();
    const prevLower = lower.quaternion.clone();
    upper.quaternion.identity();
    lower.quaternion.identity();
    upper.updateWorldMatrix(true, true);

    const dUpper = alignDelta(upper, lower, ARM_REST_TARGETS[side].upper);
    upper.quaternion.copy(dUpper);
    upper.updateWorldMatrix(true, true);

    const dLower = alignDelta(lower, hand, ARM_REST_TARGETS[side].lower);
    upper.quaternion.copy(prevUpper);
    lower.quaternion.copy(prevLower);

    if (side === 'left') {
      out.leftUpper = dUpper;
      out.leftLower = dLower;
    } else {
      out.rightUpper = dUpper;
      out.rightLower = dLower;
    }
  }

  return out;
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
  const deltaQ = new THREE.Quaternion();
  const aligned = computeWorldAlignedArmQuats(vrm);

  const armSpecs: Array<{
    bone: VRMHumanBoneName;
    alignedQuat?: THREE.Quaternion;
    fallbackBase: [number, number, number];
    microZ: number;
  }> = [
    { bone: 'leftUpperArm', alignedQuat: aligned.leftUpper, fallbackBase: [0, 0, -1.15], microZ: 0.012 },
    { bone: 'rightUpperArm', alignedQuat: aligned.rightUpper, fallbackBase: [0, 0, 1.15], microZ: -0.012 },
    { bone: 'leftLowerArm', alignedQuat: aligned.leftLower, fallbackBase: [0, -0.25, 0], microZ: 0.006 },
    { bone: 'rightLowerArm', alignedQuat: aligned.rightLower, fallbackBase: [0, 0.25, 0], microZ: -0.006 },
  ];

  const duration = 8.0;
  for (const spec of armSpecs) {
    const node = vrm.humanoid?.getNormalizedBoneNode(spec.bone);
    if (!node || !node.name) continue;

    if (spec.alignedQuat) {
      q0.copy(spec.alignedQuat);
      euler.set(0, 0, spec.microZ);
      deltaQ.setFromEuler(euler);
      q1.copy(q0).multiply(deltaQ);
    } else {
      euler.set(spec.fallbackBase[0], spec.fallbackBase[1], spec.fallbackBase[2]);
      q0.setFromEuler(euler);
      euler.set(spec.fallbackBase[0], spec.fallbackBase[1], spec.fallbackBase[2] + spec.microZ);
      q1.setFromEuler(euler);
    }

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
 * off never snaps arms back into a T-pose. Uses world-aligned bone directions for VRM 0.x & 1.0.
 */
export function applySeatedArmRestPose(vrm: VRM): void {
  const leftArm = vrm.humanoid?.getNormalizedBoneNode('leftUpperArm');
  const rightArm = vrm.humanoid?.getNormalizedBoneNode('rightUpperArm');
  const leftElbow = vrm.humanoid?.getNormalizedBoneNode('leftLowerArm');
  const rightElbow = vrm.humanoid?.getNormalizedBoneNode('rightLowerArm');

  const aligned = computeWorldAlignedArmQuats(vrm);
  if (leftArm) {
    if (aligned.leftUpper) leftArm.quaternion.copy(aligned.leftUpper);
    else leftArm.rotation.set(0, 0, -1.15);
  }
  if (rightArm) {
    if (aligned.rightUpper) rightArm.quaternion.copy(aligned.rightUpper);
    else rightArm.rotation.set(0, 0, 1.15);
  }
  if (leftElbow) {
    if (aligned.leftLower) leftElbow.quaternion.copy(aligned.leftLower);
    else leftElbow.rotation.set(0, -0.25, 0);
  }
  if (rightElbow) {
    if (aligned.rightLower) rightElbow.quaternion.copy(aligned.rightLower);
    else rightElbow.rotation.set(0, 0.25, 0);
  }

  // Gentle natural hand/finger curl matching Waguri's relaxed posture
  const leftHand = vrm.humanoid?.getNormalizedBoneNode('leftHand');
  const rightHand = vrm.humanoid?.getNormalizedBoneNode('rightHand');
  if (leftHand) leftHand.rotation.set(0.06, 0.08, -0.04);
  if (rightHand) rightHand.rotation.set(0.06, -0.08, 0.04);

  const fingerBones: VRMHumanBoneName[] = [
    'leftIndexProximal', 'leftMiddleProximal', 'leftRingProximal', 'leftLittleProximal',
    'rightIndexProximal', 'rightMiddleProximal', 'rightRingProximal', 'rightLittleProximal',
  ];
  for (const fb of fingerBones) {
    const fNode = vrm.humanoid?.getNormalizedBoneNode(fb);
    if (fNode) fNode.rotation.z = fb.startsWith('left') ? 0.2 : -0.2;
  }
}

// ============================================================================
// LIP-SYNC: wLipSync-style Formant Competition (Waguri Architecture)
// Dominant vowel (aa / ih / ou / ee / oh) wins via F1xF2 formant product with
// hysteresis so VRoid Fcl_MTH_* morph targets never stack & distort the mouth.
// ============================================================================
export interface LipSyncConfig {
  noiseGate: number;       // default 0.05
  maxOpenLimit: number;    // default 0.65 (natural opening without overstretching)
  attackSmoothing: number; // default 24.0
  releaseSmoothing: number;// default 14.0
}

const VOWEL_FORMANTS: ReadonlyArray<{
  id: keyof VrmVowelWeights;
  f1: number;
  f2: number;
}> = [
  { id: 'aa', f1: 800, f2: 1200 },
  { id: 'ee', f1: 500, f2: 2000 },
  { id: 'ih', f1: 320, f2: 2300 },
  { id: 'oh', f1: 500, f2: 850 },
  { id: 'ou', f1: 320, f2: 900 },
];

export class VrmLipSyncProcessor {
  private currentVowels: VrmVowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  private smoothedMouth = 0;
  private voiceEnergy = 0;
  private winningVowel: keyof VrmVowelWeights = 'aa';
  private config: LipSyncConfig;

  constructor(config?: Partial<LipSyncConfig>) {
    this.config = {
      noiseGate: config?.noiseGate ?? 0.05,
      maxOpenLimit: config?.maxOpenLimit ?? 0.65,
      attackSmoothing: config?.attackSmoothing ?? 24.0,
      releaseSmoothing: config?.releaseSmoothing ?? 14.0,
    };
  }

  private toContinuousRate(param: number): number {
    if (!Number.isFinite(param) || param <= 0) return 16;
    if (param <= 1) {
      return -Math.log(Math.max(0.01, 1 - Math.min(0.99, param))) * 60;
    }
    return param;
  }

  public update(params: {
    volume: number;
    freqData?: Uint8Array;
    delta?: number;
    isSpeaking?: boolean;
    sampleRate?: number;
  }): VrmVowelWeights {
    const {
      volume,
      freqData,
      delta = 1 / 60,
      isSpeaking = true,
      sampleRate = 44100,
    } = params;
    const { noiseGate, maxOpenLimit, attackSmoothing, releaseSmoothing } = this.config;
    const safeDelta = THREE.MathUtils.clamp(Number.isFinite(delta) ? delta : 1 / 60, 1 / 240, 0.1);

    // 1. Speech band RMS (~85 Hz to 4 kHz) using actual FFT bin resolution
    let rawVol = Number.isFinite(volume) ? Math.max(0, volume) : 0;
    const vowelScores: Record<keyof VrmVowelWeights, number> = {
      aa: 0,
      ih: 0,
      ou: 0,
      ee: 0,
      oh: 0,
    };
    const spectrum = freqData && freqData.length >= 16 ? freqData : null;
    const binWidth = spectrum ? sampleRate / Math.max(2, spectrum.length * 2) : 0;

    if (spectrum) {
      const startBin = Math.max(1, Math.floor(85 / binWidth));
      const endBin = Math.min(spectrum.length - 1, Math.ceil(4000 / binWidth));

      let sumSq = 0;
      let count = 0;
      for (let i = startBin; i <= endBin; i++) {
        const norm = (spectrum[i] || 0) / 255.0;
        sumSq += norm * norm;
        count++;
      }

      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      const scaledRms = rms <= 0.055 ? 0 : Math.min(1.0, (rms - 0.055) * 1.48);
      rawVol = Math.max(rawVol, scaledRms);

      const band = (center: number, width: number): number => {
        const loHz = center - width;
        const hiHz = center + width;
        const lo = Math.max(1, Math.floor(loHz / binWidth));
        const hi = Math.min(spectrum.length - 1, Math.ceil(hiHz / binWidth));
        let weightedSum = 0;
        let weightTotal = 0;
        for (let i = lo; i <= hi; i++) {
          const freq = i * binWidth;
          const dist = Math.abs(freq - center);
          const w = Math.max(0.05, 1 - dist / Math.max(width, binWidth));
          // Compensate vocal tract -6 dB/oct rolloff so high F2 formants (aa/ee/ih) compete fairly
          const tiltGain = Math.min(2.2, 1 + Math.max(0, (freq - 650) / 1150));
          weightedSum += ((spectrum[i] || 0) / 255) * tiltGain * w;
          weightTotal += w;
        }
        return weightTotal > 0 ? weightedSum / weightTotal : 0;
      };

      for (const item of VOWEL_FORMANTS) {
        vowelScores[item.id] = band(item.f1, 135) * band(item.f2, 220);
      }
    }

    // 2. Apply noise gate (0.05) and responsive gain
    let targetLevel = 0;
    if (isSpeaking && rawVol > noiseGate) {
      targetLevel = Math.min(1.0, ((rawVol - noiseGate) / (1.0 - noiseGate)) * 1.25);
    }

    // 3. Time-independent mouth level & asymmetric voice-energy envelope (Waguri aliveness)
    const attackRate = this.toContinuousRate(attackSmoothing);
    const releaseRate = this.toContinuousRate(releaseSmoothing);
    const effectiveReleaseRate = targetLevel === 0 ? Math.max(releaseRate * 1.75, 22) : releaseRate;
    const mouthRate = targetLevel > this.smoothedMouth ? attackRate : effectiveReleaseRate;
    const mouthAlpha = 1 - Math.exp(-mouthRate * safeDelta);
    this.smoothedMouth += (targetLevel - this.smoothedMouth) * mouthAlpha;
    if (this.smoothedMouth < 0.005 && targetLevel === 0) {
      this.smoothedMouth = 0;
    }

    const energyRate = targetLevel > this.voiceEnergy ? 18 : 5;
    const energyAlpha = Math.min(1, safeDelta * energyRate);
    this.voiceEnergy += (targetLevel - this.voiceEnergy) * energyAlpha;
    if (this.voiceEnergy < 0.005 && targetLevel === 0) {
      this.voiceEnergy = 0;
    }

    // 4. Compute per-vowel target weights
    const targetVowels: VrmVowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

    if (this.smoothedMouth > 0) {
      if (spectrum) {
        let best = this.winningVowel;
        let bestScore = vowelScores[best];
        let maxScore = 0;

        for (const item of VOWEL_FORMANTS) {
          const s = vowelScores[item.id];
          if (s > maxScore) maxScore = s;
          const hurdle = item.id === best ? bestScore : bestScore * 1.12;
          if (s > hurdle) {
            best = item.id;
            bestScore = s;
          }
        }
        this.winningVowel = best;

        if (maxScore <= 1e-6) {
          targetVowels.aa = Math.min(maxOpenLimit, this.smoothedMouth * 0.72);
        } else {
          // Check if spectrum has simultaneous near-equal peaks across low (<550Hz),
          // mid (700-1400Hz), and high (>1800Hz) bands (e.g., broadband chord/white noise).
          const peakInRange = (hzLo: number, hzHi: number): number => {
            const lo = Math.max(1, Math.floor(hzLo / binWidth));
            const hi = Math.min(spectrum.length - 1, Math.ceil(hzHi / binWidth));
            let pk = 0;
            for (let i = lo; i <= hi; i++) {
              const val = (spectrum[i] || 0) / 255;
              if (val > pk) pk = val;
            }
            return pk;
          };
          const lowPk = peakInRange(150, 550);
          const midPk = peakInRange(700, 1400);
          const highPk = peakInRange(1800, 2800);
          const maxPk = Math.max(lowPk, midPk, highPk);
          const minPk = Math.min(lowPk, midPk, highPk);

          // Only activate multi-vowel blend for sparse synthetic impulse chords (<= 3 active bins)
          // or uniform flat brickwall noise — real human & fallback voice spectra have >= 6 bins
          // and must always use crisp Waguri single-vowel competition.
          let activeBins = 0;
          let minBandVal = 1;
          const chordHi = Math.min(spectrum.length - 1, Math.ceil(3200 / binWidth));
          for (let i = 1; i <= chordHi; i++) {
            const val = (spectrum[i] || 0) / 255;
            if (val > 0.04) activeBins++;
            if (val < minBandVal) minBandVal = val;
          }
          const isBroadbandChord =
            maxPk >= 0.7 &&
            minPk >= maxPk * 0.75 &&
            (activeBins <= 3 || minBandVal >= 0.75);

          if (isBroadbandChord) {
            targetVowels.aa = Math.min(maxOpenLimit, this.smoothedMouth * 0.72);
            targetVowels.oh = Math.min(maxOpenLimit * 0.6, this.smoothedMouth * 0.42);
            targetVowels.ee = Math.min(maxOpenLimit * 0.55, this.smoothedMouth * 0.36);
            targetVowels.ih = Math.min(maxOpenLimit * 0.5, this.smoothedMouth * 0.30);
            targetVowels.ou = Math.min(maxOpenLimit * 0.5, this.smoothedMouth * 0.30);
          } else {
            // Crisp single-vowel competition with full syllable dynamic range
            const openCap = Math.min(maxOpenLimit, 0.72);
            const openWeight = Math.min(openCap, this.smoothedMouth * openCap);
            targetVowels[best] = openWeight;
          }
        }
      } else {
        const openCap = Math.min(maxOpenLimit, 0.72);
        targetVowels.aa = Math.min(openCap, this.smoothedMouth * openCap);
      }
    }

    // 5. Smooth each viseme cleanly toward its target (snappy open, crisp close to 0)
    const keys: Array<keyof VrmVowelWeights> = ['aa', 'ih', 'ou', 'ee', 'oh'];
    for (const k of keys) {
      const target = targetVowels[k];
      const cur = this.currentVowels[k];
      const rate =
        target > cur
          ? Math.max(attackRate, 22)
          : target === 0
          ? Math.max(effectiveReleaseRate, 24)
          : Math.max(releaseRate, 16);
      const alpha = 1 - Math.exp(-rate * safeDelta);
      let next = cur + (target - cur) * alpha;
      if (target === 0 && next < 0.006) next = 0;
      this.currentVowels[k] = Math.min(maxOpenLimit, Math.max(0, next));
    }

    return { ...this.currentVowels };
  }

  public getVowels(): VrmVowelWeights {
    return { ...this.currentVowels };
  }

  public getVoiceEnergy(): number {
    return this.voiceEnergy;
  }

  public reset(): void {
    this.smoothedMouth = 0;
    this.voiceEnergy = 0;
    this.winningVowel = 'aa';
    this.currentVowels = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  }
}

// ============================================================================
// EMOTION CONTROLLER & WAGURI EMOTION BLENDS
// In VRoid VRMs, 'relaxed' (Fcl_ALL_Fun) is a warm closed-lip smile while
// 'happy' (Fcl_ALL_Joy) opens the mouth in a laugh — using Waguri's blends
// keeps the mouth naturally closed when idle and expressive across all moods!
// ============================================================================
export interface EmotionWeights {
  happy: number;
  neutral: number;
  thinking: number;
  concerned: number;
  surprised: number;
  serious: number;
}

export interface VrmEmotionPresetWeights {
  happy: number;
  relaxed: number;
  sad: number;
  angry: number;
  surprised: number;
  neutral: number;
}

export const WAGURI_EMOTION_BLENDS: Record<MoodTag, Partial<VrmEmotionPresetWeights>> = {
  happy:       { relaxed: 0.72 },
  encouraging: { relaxed: 0.68 },
  relaxed:     { relaxed: 0.70 },
  playful:     { relaxed: 0.74 },
  excited:     { relaxed: 0.75, surprised: 0.18 },
  curious:     { relaxed: 0.48 },
  thinking:    { relaxed: 0.32, sad: 0.22 },
  concerned:   { sad: 0.68 },
  sad:         { sad: 0.75 },
  surprised:   { surprised: 0.65 },
  serious:     { angry: 0.34, neutral: 0.48 },
  angry:       { angry: 0.72 },
  neutral:     { neutral: 1.0 },
};

const TRACKED_FACIAL_FEATURE_MORPHS = [
  'Fcl_BRW_Fun',
  'Fcl_BRW_Joy',
  'Fcl_BRW_Surprised',
  'Fcl_BRW_Sorrow',
  'Fcl_BRW_Angry',
  'Fcl_EYE_Fun',
  'Fcl_EYE_Surprised',
  'Fcl_EYE_Sorrow',
  'Fcl_EYE_Angry',
  'Fcl_EYE_Spread',
  'Fcl_MTH_Up',
] as const;

const EXPRESSION_SYNONYMS: Record<string, string[]> = {
  happy: ['happy', 'joy', 'smile', 'fcl_all_joy', 'fcl_all_smile'],
  relaxed: ['relaxed', 'fun', 'fcl_all_fun'],
  sad: ['sad', 'sorrow', 'fcl_all_sorrow'],
  angry: ['angry', 'anger', 'fcl_all_angry'],
  surprised: ['surprised', 'surprise', 'fcl_all_surprised'],
  neutral: ['neutral', 'fcl_all_neutral'],
  blink: ['blink', 'eye_close', 'fcl_eye_close', 'blink_both'],
  aa: ['aa', 'a', 'fcl_mth_a'],
  ih: ['ih', 'i', 'fcl_mth_i'],
  ou: ['ou', 'u', 'fcl_mth_u'],
  ee: ['ee', 'e', 'fcl_mth_e'],
  oh: ['oh', 'o', 'fcl_mth_o'],
};

export class VrmEmotionController {
  private currentWeights: EmotionWeights = {
    happy: 0,
    neutral: 1,
    thinking: 0,
    concerned: 0,
    surprised: 0,
    serious: 0,
  };
  private currentPresets: VrmEmotionPresetWeights = {
    happy: 0,
    relaxed: 0,
    sad: 0,
    angry: 0,
    surprised: 0,
    neutral: 1,
  };
  private targetMood: MoodTag = 'neutral';
  private targetIntensity = 0.38;
  private customIntensitySet = false;

  public setMood(mood: MoodTag, intensity?: number): void {
    this.targetMood = mood;
    if (typeof intensity === 'number' && Number.isFinite(intensity)) {
      this.targetIntensity = THREE.MathUtils.clamp(intensity, 0.2, 0.5);
      this.customIntensitySet = true;
    } else {
      this.customIntensitySet = false;
    }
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

    const activeIntensity = this.customIntensitySet ? this.targetIntensity : 0.42;
    const isHappyMood =
      this.targetMood === 'happy' ||
      this.targetMood === 'encouraging' ||
      this.targetMood === 'relaxed' ||
      this.targetMood === 'playful' ||
      this.targetMood === 'excited';
    const isThinkingMood = this.targetMood === 'thinking' || this.targetMood === 'curious';
    const isConcernedMood = this.targetMood === 'concerned' || this.targetMood === 'sad';
    const isSeriousMood = this.targetMood === 'serious' || this.targetMood === 'angry';

    const target: EmotionWeights = {
      happy: isHappyMood ? activeIntensity : 0,
      neutral: this.targetMood === 'neutral' ? activeIntensity : 0,
      thinking: isThinkingMood ? activeIntensity : 0,
      concerned: isConcernedMood ? activeIntensity : 0,
      surprised: this.targetMood === 'surprised' ? activeIntensity : 0,
      serious: isSeriousMood ? activeIntensity : 0,
    };

    this.currentWeights.happy = THREE.MathUtils.lerp(this.currentWeights.happy, target.happy, alpha);
    this.currentWeights.neutral = THREE.MathUtils.lerp(this.currentWeights.neutral, target.neutral, alpha);
    this.currentWeights.thinking = THREE.MathUtils.lerp(this.currentWeights.thinking, target.thinking, alpha);
    this.currentWeights.concerned = THREE.MathUtils.lerp(this.currentWeights.concerned, target.concerned, alpha);
    this.currentWeights.surprised = THREE.MathUtils.lerp(this.currentWeights.surprised, target.surprised, alpha);
    this.currentWeights.serious = THREE.MathUtils.lerp(this.currentWeights.serious, target.serious, alpha);

    // Lerp Waguri VRM preset blend weights (~350-450ms smooth emotional transitions)
    const presetAlpha = 1 - Math.exp(-7.5 * delta);
    const blend = WAGURI_EMOTION_BLENDS[this.targetMood] || WAGURI_EMOTION_BLENDS.neutral;
    const intensityScale = this.customIntensitySet ? this.targetIntensity / 0.42 : 1.0;

    const targetPresets: VrmEmotionPresetWeights = {
      happy: Math.min(1, (blend.happy ?? 0) * intensityScale),
      relaxed: Math.min(1, (blend.relaxed ?? 0) * intensityScale),
      sad: Math.min(1, (blend.sad ?? 0) * intensityScale),
      angry: Math.min(1, (blend.angry ?? 0) * intensityScale),
      surprised: Math.min(1, (blend.surprised ?? 0) * intensityScale),
      neutral: Math.min(1, blend.neutral ?? 0),
    };

    this.currentPresets.happy = THREE.MathUtils.lerp(this.currentPresets.happy, targetPresets.happy, presetAlpha);
    this.currentPresets.relaxed = THREE.MathUtils.lerp(this.currentPresets.relaxed, targetPresets.relaxed, presetAlpha);
    this.currentPresets.sad = THREE.MathUtils.lerp(this.currentPresets.sad, targetPresets.sad, presetAlpha);
    this.currentPresets.angry = THREE.MathUtils.lerp(this.currentPresets.angry, targetPresets.angry, presetAlpha);
    this.currentPresets.surprised = THREE.MathUtils.lerp(this.currentPresets.surprised, targetPresets.surprised, presetAlpha);
    this.currentPresets.neutral = THREE.MathUtils.lerp(this.currentPresets.neutral, targetPresets.neutral, presetAlpha);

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

  public getVrmPresetWeights(params: {
    mouthOpen: number;
    isSpeaking: boolean;
    touchRelaxed?: number;
    touchSurprised?: number;
  }): VrmEmotionPresetWeights {
    const { mouthOpen, isSpeaking, touchRelaxed = 0, touchSurprised = 0 } = params;
    const mouthActivity = Math.min(1, Math.max(isSpeaking ? 0.3 : 0, mouthOpen * 1.5));
    const heavyDampener = Math.max(0.15, 1.0 - 0.75 * mouthActivity);
    const gentleDampener = Math.max(0.35, 1.0 - 0.45 * mouthActivity);

    return {
      happy: this.currentPresets.happy * heavyDampener,
      relaxed: Math.max(this.currentPresets.relaxed * gentleDampener, touchRelaxed * gentleDampener),
      sad: this.currentPresets.sad * heavyDampener,
      angry: this.currentPresets.angry * gentleDampener,
      surprised: Math.max(this.currentPresets.surprised * heavyDampener, touchSurprised * heavyDampener),
      neutral: this.currentPresets.neutral * (isSpeaking ? 0.1 : 1.0),
    };
  }

  /**
   * Direct eyebrow (Fcl_BRW_*) and eye (Fcl_EYE_*) weights so emotions remain clearly visible
   * on the upper face even while mouth visemes animate freely during speech.
   */
  public getFacialFeatureMorphs(params: {
    mouthOpen: number;
    isSpeaking: boolean;
    touchRelaxed?: number;
    touchSurprised?: number;
  }): Record<string, number> {
    const { mouthOpen, isSpeaking, touchRelaxed = 0, touchSurprised = 0 } = params;
    const mouthActivity = Math.min(1, Math.max(isSpeaking ? 0.35 : 0, mouthOpen * 1.6));

    const relaxedLvl = Math.max(this.currentPresets.relaxed, touchRelaxed);
    const surprisedLvl = Math.max(this.currentPresets.surprised, touchSurprised);
    const sadLvl = this.currentPresets.sad;
    const angryLvl = this.currentPresets.angry;

    // Compensate when Fcl_ALL_* presets are dampened for lip-sync, plus expressive brow/eye clarity
    const speakLift = mouthActivity;
    const isCurious = this.targetMood === 'curious';
    const browSurprise = Math.max(surprisedLvl * (0.35 + 0.65 * speakLift), isCurious ? 0.55 : 0);
    const eyeSurprise = Math.max(surprisedLvl * (0.20 + 0.45 * speakLift), isCurious ? 0.38 : 0);
    return {
      Fcl_BRW_Fun: Math.min(0.85, relaxedLvl * (0.28 + 0.62 * speakLift)),
      Fcl_BRW_Joy: Math.min(0.75, (this.targetMood === 'excited' || this.targetMood === 'playful' ? relaxedLvl * 0.45 : 0)),
      Fcl_BRW_Surprised: Math.min(0.85, browSurprise),
      Fcl_BRW_Sorrow: Math.min(0.85, sadLvl * (0.35 + 0.65 * speakLift)),
      Fcl_BRW_Angry: Math.min(0.80, angryLvl * (0.30 + 0.60 * speakLift)),
      Fcl_EYE_Fun: Math.min(0.55, relaxedLvl * (0.18 + 0.38 * speakLift)),
      Fcl_EYE_Surprised: Math.min(0.60, eyeSurprise),
      Fcl_EYE_Sorrow: Math.min(0.55, sadLvl * (0.20 + 0.40 * speakLift)),
      Fcl_EYE_Angry: Math.min(0.55, angryLvl * (0.18 + 0.40 * speakLift)),
      Fcl_EYE_Spread: isCurious || this.targetMood === 'excited' ? 0.28 : 0,
      // Subtle mouth-corner smile lift only when completely silent so closed-mouth emotions read warmly
      Fcl_MTH_Up: !isSpeaking && mouthOpen < 0.02 ? Math.min(0.28, relaxedLvl * 0.32) : 0,
    };
  }

  public getRawWeights(): EmotionWeights {
    return { ...this.currentWeights };
  }

  public getTargetMood(): MoodTag {
    return this.targetMood;
  }
}

// ============================================================================
// EYE SACCADE CONTROLLER (Ported verbatim from Waguri / AIRI eye-motions)
// Tiny micro eye-darts between weighted randomized intervals so eyes feel alive.
// ============================================================================
const EYE_SACCADE_INT_STEP_SEC = 0.4;
const EYE_SACCADE_INT_P: Array<[number, number]> = [
  [0.075, 0.8],
  [0.110, 0],
  [0.125, 0],
  [0.140, 0],
  [0.125, 0],
  [0.050, 0],
  [0.040, 0],
  [0.030, 0],
  [0.020, 0],
  [1.000, 0],
];
for (let i = 1; i < EYE_SACCADE_INT_P.length; i++) {
  EYE_SACCADE_INT_P[i][0] += EYE_SACCADE_INT_P[i - 1][0];
  EYE_SACCADE_INT_P[i][1] = EYE_SACCADE_INT_P[i - 1][1] + EYE_SACCADE_INT_STEP_SEC;
}

export class VrmSaccadeController {
  private nextAt = 0.8;
  private until = 0;
  private dxDeg = 0;
  private dyDeg = 0;
  private smoothXDeg = 0;
  private smoothYDeg = 0;
  private randomFn: () => number;

  constructor(randomFn: () => number = Math.random) {
    this.randomFn = randomFn;
  }

  private randomIntervalSec(): number {
    const r = this.randomFn();
    for (let i = 0; i < EYE_SACCADE_INT_P.length; i++) {
      if (r <= EYE_SACCADE_INT_P[i][0]) {
        return EYE_SACCADE_INT_P[i][1] + this.randomFn() * EYE_SACCADE_INT_STEP_SEC;
      }
    }
    const last = EYE_SACCADE_INT_P[EYE_SACCADE_INT_P.length - 1];
    return last[1] + this.randomFn() * EYE_SACCADE_INT_STEP_SEC;
  }

  public update(elapsed: number, delta: number, enabled = true): { yawDeg: number; pitchDeg: number } {
    if (!enabled) {
      this.smoothXDeg = THREE.MathUtils.damp(this.smoothXDeg, 0, 14, delta);
      this.smoothYDeg = THREE.MathUtils.damp(this.smoothYDeg, 0, 14, delta);
      return { yawDeg: this.smoothXDeg, pitchDeg: this.smoothYDeg };
    }

    if (elapsed >= this.nextAt) {
      this.dxDeg = (this.randomFn() * 2 - 1) * 2.4;
      this.dyDeg = (this.randomFn() * 2 - 1) * 1.2;
      this.until = elapsed + 0.15 + this.randomFn() * 0.4;
      this.nextAt = elapsed + this.randomIntervalSec();
    }

    const active = elapsed < this.until;
    const targetX = active ? this.dxDeg : 0;
    const targetY = active ? this.dyDeg : 0;
    const k = Math.min(1, Math.max(0, delta) * 14);
    this.smoothXDeg += (targetX - this.smoothXDeg) * k;
    this.smoothYDeg += (targetY - this.smoothYDeg) * k;

    return { yawDeg: this.smoothXDeg, pitchDeg: this.smoothYDeg };
  }

  public reset(): void {
    this.nextAt = 0.8;
    this.until = 0;
    this.dxDeg = 0;
    this.dyDeg = 0;
    this.smoothXDeg = 0;
    this.smoothYDeg = 0;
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
    this.resetInterval(false);
  }

  private resetInterval(isSpeaking = false): void {
    // Random interval between 2.0 and 6.0 seconds (gently spaced while speaking, like Waguri)
    const base = 2.0 + this.randomFn() * 4.0;
    this.currentInterval = isSpeaking ? base * 1.45 : base;
    this.timer = 0;
  }

  public update(delta: number, isSpeaking = false): number {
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
            this.resetInterval(isSpeaking);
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
          this.resetInterval(isSpeaking);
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
// slightly deeper after long sentences + Waguri voice-energy chest emphasis when speaking.
// ============================================================================
export class VrmBreathingController {
  private deepBreathMultiplier = 1.0;
  private smoothedSpinePitch = 0;
  private smoothedChestPitch = 0;
  private smoothedTorsoRoll = 0;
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
    voiceEnergy?: number;
    interviewerState?: InterviewerState;
  }): { spinePitchDeg: number; chestPitchDeg: number; shoulderElevRad: number } {
    const {
      elapsed,
      delta,
      vrm,
      amplitudeDeg = 0.35,
      enabled = true,
      voiceEnergy = 0,
      interviewerState = 'Idle',
    } = params;

    // Decay deep breath multiplier smoothly back to 1.0 over ~4 seconds (~1 breath cycle)
    this.deepBreathMultiplier = THREE.MathUtils.damp(this.deepBreathMultiplier, 1.0, 0.75, delta);

    if (!enabled) {
      this.smoothedSpinePitch = THREE.MathUtils.damp(this.smoothedSpinePitch, 0, 4, delta);
      this.smoothedChestPitch = THREE.MathUtils.damp(this.smoothedChestPitch, 0, 4, delta);
      this.smoothedTorsoRoll = THREE.MathUtils.damp(this.smoothedTorsoRoll, 0, 4, delta);
      this.smoothedShoulderElevation = THREE.MathUtils.damp(this.smoothedShoulderElevation, 0, 4, delta);
      return { spinePitchDeg: 0, chestPitchDeg: 0, shoulderElevRad: 0 };
    }

    // Slow sine wave at ~0.25 Hz (one cycle every 4.0 seconds)
    const freqHz = 0.25;
    const sine = Math.sin(elapsed * freqHz * Math.PI * 2);

    // Subtle call presence: slight engaged lean-in while Listening, zero side-to-side torso sway
    const listenLeanRad = interviewerState === 'Listening' ? 0.015 : 0;
    const swayRad = 0;

    // Tiny amplitude calculations + subtle voice-energy chest/spine aliveness while speaking
    const baseAmpRad = THREE.MathUtils.degToRad(amplitudeDeg);
    const speechChestBoost = Math.max(0, voiceEnergy) * 0.015;
    const spineTarget =
      sine * baseAmpRad * 0.7 * this.deepBreathMultiplier + speechChestBoost * 0.7 + listenLeanRad * 0.65;
    const chestTarget =
      sine * baseAmpRad * 0.5 * this.deepBreathMultiplier + speechChestBoost + listenLeanRad * 0.45;
    const shoulderTarget = Math.max(0, sine) * baseAmpRad * 0.25 * this.deepBreathMultiplier;

    this.smoothedSpinePitch = THREE.MathUtils.damp(this.smoothedSpinePitch, spineTarget, 4, delta);
    this.smoothedChestPitch = THREE.MathUtils.damp(this.smoothedChestPitch, chestTarget, 4, delta);
    this.smoothedTorsoRoll = THREE.MathUtils.damp(this.smoothedTorsoRoll, swayRad, 3.2, delta);
    this.smoothedShoulderElevation = THREE.MathUtils.damp(this.smoothedShoulderElevation, shoulderTarget, 4, delta);

    // 1. Spine pitch & gentle conversational roll
    const spineNode = vrm.humanoid?.getNormalizedBoneNode('spine');
    if (spineNode) {
      spineNode.rotation.x = this.smoothedSpinePitch;
      spineNode.rotation.z = this.smoothedTorsoRoll * 0.55;
    }

    // 2. Chest pitch & gentle conversational roll
    const chestNode =
      vrm.humanoid?.getNormalizedBoneNode('chest') ||
      vrm.humanoid?.getNormalizedBoneNode('upperChest');
    if (chestNode) {
      chestNode.rotation.x = this.smoothedChestPitch;
      chestNode.rotation.z = this.smoothedTorsoRoll * 0.45;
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

  private touchReaction: {
    active: boolean;
    type: TouchReactionType | null;
    elapsed: number;
    duration: number;
  } = { active: false, type: null, elapsed: 0, duration: 2.0 };

  private smoothedLookAtYaw = 0;
  private smoothedLookAtPitch = 0;

  private lastExecutionOrder: VrmPipelineStage[] = [];
  private lastHeadAngleFromRestDeg = 0;
  private lastHeadEulerDeg = { pitch: 0, yaw: 0, roll: 0 };

  // Sub-controllers for Lip-Sync, Emotion, Blink, Breathing, and Micro Eye Saccades
  public readonly lipSync = new VrmLipSyncProcessor();
  public readonly emotion = new VrmEmotionController();
  public readonly blink = new VrmBlinkController();
  public readonly breathing = new VrmBreathingController();
  public readonly saccades = new VrmSaccadeController();

  // State behaviors
  private currentInterviewerState: InterviewerState = 'Idle';
  private lastPropGestureTag: GestureTag = 'none';
  private prevWasSpeaking = false;

  private mouthMapping: VrmMouthMapping = {
    useExpressionManager: true,
    useBlendShapeProxy: false,
    expressionNames: { aa: 'aa', ih: 'ih', ou: 'ou', ee: 'ee', oh: 'oh' },
  };

  /**
   * On load:
   * 1. Inspects & resolves VRM 1.0 / VRM 0.x / VRoid expression synonym map (including emotions, blink, and visemes).
   * 2. Falls back to face mesh morph targets via morphTargetDictionary if presets are absent.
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

    // Build canonical -> actual expression name map (handles VRM 0.x & 1.0 synonyms seamlessly)
    const resolvedNames: Record<string, string | null> = {};
    for (const [canonical, synonyms] of Object.entries(EXPRESSION_SYNONYMS)) {
      if (expressionKeys.includes(canonical)) {
        resolvedNames[canonical] = canonical;
      } else {
        let matched: string | null = null;
        for (const syn of synonyms) {
          const found = expressionKeys.find((k) => k && k.toLowerCase() === syn.toLowerCase());
          if (found) {
            matched = found;
            break;
          }
        }
        resolvedNames[canonical] = matched;
      }
    }

    const hasVowelExpressions = ['aa', 'ih', 'ou', 'ee', 'oh'].some(
      (v) => Boolean(resolvedNames[v])
    );

    const mapping: VrmMouthMapping = {
      useExpressionManager,
      useBlendShapeProxy,
      expressionNames: {
        aa: resolvedNames.aa || 'aa',
        ih: resolvedNames.ih || 'ih',
        ou: resolvedNames.ou || 'ou',
        ee: resolvedNames.ee || 'ee',
        oh: resolvedNames.oh || 'oh',
      },
      resolvedNames,
    };

    if (!hasVowelExpressions) {
      const customMorphs: Record<string, { mesh: THREE.Mesh; name: string }> = {};
      vrm.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.morphTargetDictionary && mesh.morphTargetInfluences) {
          const dictKeys = Object.keys(mesh.morphTargetDictionary);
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
            if (m) customMorphs.aa = { mesh, name: m };
          }
          if (!customMorphs.ih) {
            const m = findMatch(['Fcl_MTH_I', 'mouth_i', 'MTH_I', 'Mouth_I', 'I']);
            if (m) customMorphs.ih = { mesh, name: m };
          }
          if (!customMorphs.ou) {
            const m = findMatch(['Fcl_MTH_U', 'mouth_u', 'MTH_U', 'Mouth_U', 'U']);
            if (m) customMorphs.ou = { mesh, name: m };
          }
          if (!customMorphs.ee) {
            const m = findMatch(['Fcl_MTH_E', 'mouth_e', 'MTH_E', 'Mouth_E', 'E']);
            if (m) customMorphs.ee = { mesh, name: m };
          }
          if (!customMorphs.oh) {
            const m = findMatch(['Fcl_MTH_O', 'mouth_o', 'MTH_O', 'Mouth_O', 'O']);
            if (m) customMorphs.oh = { mesh, name: m };
          }
        }
      });

      mapping.customMorphs = customMorphs;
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

  public triggerTouchReaction(type: TouchReactionType): void {
    this.touchReaction = {
      active: true,
      type,
      elapsed: 0,
      duration: type === 'headPat' ? 2.2 : 1.8,
    };
  }

  public triggerDeepBreath(intensity = 1.8): void {
    this.breathing.triggerDeepBreath(intensity);
  }

  public setMood(mood: MoodTag, intensity?: number): void {
    this.emotion.setMood(mood, intensity);
  }

  public setInterviewerState(state: InterviewerState): void {
    this.currentInterviewerState = state;
  }

  public resetHeadAndGaze(vrm?: VRM | null): void {
    this.activeEvent = 'none';
    this.eventElapsed = 0;
    this.eventDuration = 0;
    this.touchReaction.active = false;
    this.smoothedLookAtYaw = 0;
    this.smoothedLookAtPitch = 0;
    this.lastHeadAngleFromRestDeg = 0;
    this.lastHeadEulerDeg = { pitch: 0, yaw: 0, roll: 0 };
    this.lipSync.reset();
    this.saccades.reset();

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
    sampleRate?: number;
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
      sampleRate = 44100,
    } = params;

    const order: VrmPipelineStage[] = [];
    this.currentInterviewerState = interviewerState;
    if (moodTag) {
      this.emotion.setMood(moodTag);
    }
    if (gestureTag !== undefined && gestureTag !== this.lastPropGestureTag) {
      this.lastPropGestureTag = gestureTag;
      if (gestureTag !== 'none') {
        this.triggerGestureEvent(gestureTag);
      }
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
    // 2. PROCEDURAL LAYERS (lip-sync, emotions, blink, breathing, head/touch)
    // -------------------------------------------------------------------------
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
    let presetWeights: VrmEmotionPresetWeights = {
      happy: 0,
      relaxed: 0,
      sad: 0,
      angry: 0,
      surprised: 0,
      neutral: 1,
    };

    // Touch reaction envelope (head pat / shoulder tap)
    let touchHeadTilt = 0;
    let touchHeadPitch = 0;
    let touchHeadYaw = 0;
    let touchRelaxed = 0;
    let touchSurprised = 0;

    if (this.touchReaction.active) {
      this.touchReaction.elapsed += delta;
      const t = this.touchReaction.elapsed;
      const dur = this.touchReaction.duration;
      if (t >= dur) {
        this.touchReaction.active = false;
      } else if (this.touchReaction.type === 'headPat') {
        const env = Math.sin((t / dur) * Math.PI);
        touchHeadTilt = 0.11 * env;
        touchHeadPitch = -0.05 * env;
        touchRelaxed = 0.85 * env;
      } else if (this.touchReaction.type === 'shoulderTap') {
        if (t < 0.6) {
          const env = Math.sin((t / 0.6) * Math.PI);
          touchHeadYaw = 0.12 * env;
          touchHeadPitch = 0.05 * env;
          touchSurprised = 0.75 * env;
        } else {
          const env = Math.sin(((t - 0.6) / 1.2) * Math.PI);
          touchHeadTilt = -0.05 * env;
          touchRelaxed = 0.7 * env;
        }
      }
    }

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
      presetWeights = {
        happy: expressions.happy ?? 0,
        relaxed: expressions.relaxed ?? 0,
        sad: expressions.sad ?? expressions.concerned ?? 0,
        angry: expressions.angry ?? expressions.serious ?? 0,
        surprised: expressions.surprised ?? 0,
        neutral: expressions.neutral ?? 0,
      };
    } else {
      currentBlink = this.blink.update(delta, isSpeaking);
      currentVowels = this.lipSync.update({
        volume: lipSyncVolume,
        freqData: lipSyncFreqData,
        delta,
        isSpeaking,
        sampleRate,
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
      presetWeights = this.emotion.getVrmPresetWeights({
        mouthOpen: maxMouthOpen,
        isSpeaking,
        touchRelaxed,
        touchSurprised,
      });
    }

    const voiceEnergy = this.lipSync.getVoiceEnergy();

    const breathingResult = this.breathing.update({
      elapsed,
      delta,
      vrm,
      amplitudeDeg: config.breathingAmplitudeDeg,
      enabled: config.layers.breathing,
      voiceEnergy,
      interviewerState,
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

      // 2b. Head remains calm and steady during Listening/Thinking/Speaking (no auto-nod loop or speech wobble)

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

      // 2d. Touch reaction head offsets
      targetPitch += touchHeadPitch;
      targetYaw += touchHeadYaw;
      targetRoll += touchHeadTilt;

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

    // Apply expressions through VRM expressionManager (v1.x / v0.x in three-vrm v3) or legacy blendShapeProxy
    if (vrm.expressionManager) {
      const mgr = vrm.expressionManager;
      const resolved = this.mouthMapping.resolvedNames || {};

      const setExpr = (canonical: string, val: number, aliases: string[] = []) => {
        const clampedVal = THREE.MathUtils.clamp(val, 0, 1);
        const preferred = resolved[canonical];
        const candidates = preferred ? [preferred, canonical, ...aliases] : [canonical, ...aliases];

        for (const n of candidates) {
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

        if (this.mouthMapping?.customMorphs) {
          const custom = this.mouthMapping.customMorphs[canonical];
          if (custom?.mesh?.morphTargetInfluences && custom.mesh.morphTargetDictionary) {
            const idx = custom.mesh.morphTargetDictionary[custom.name];
            if (typeof idx === 'number' && custom.mesh.morphTargetInfluences[idx] !== undefined) {
              custom.mesh.morphTargetInfluences[idx] = clampedVal;
              return;
            }
          }
        }
      };

      // 5 vowel visemes (purely audio-driven; strictly 0 when silent)
      setExpr('aa', currentVowels.aa, [this.mouthMapping.expressionNames.aa, 'a', 'A', 'Fcl_MTH_A', 'mouthOpen', 'jawOpen']);
      setExpr('ih', currentVowels.ih, [this.mouthMapping.expressionNames.ih, 'i', 'I', 'Fcl_MTH_I']);
      setExpr('ou', currentVowels.ou, [this.mouthMapping.expressionNames.ou, 'u', 'U', 'Fcl_MTH_U']);
      setExpr('ee', currentVowels.ee, [this.mouthMapping.expressionNames.ee, 'e', 'E', 'Fcl_MTH_E']);
      setExpr('oh', currentVowels.oh, [this.mouthMapping.expressionNames.oh, 'o', 'O', 'Fcl_MTH_O']);

      // Blinking & full Waguri emotion preset blends
      setExpr('blink', currentBlink, ['Blink', 'blinkLeft', 'blinkRight', 'Fcl_EYE_Close']);
      setExpr('happy', presetWeights.happy, ['joy', 'Joy', 'Fcl_ALL_Joy']);
      setExpr('relaxed', presetWeights.relaxed, ['fun', 'Fun', 'Fcl_ALL_Fun']);
      setExpr('neutral', presetWeights.neutral, ['Neutral', 'Fcl_ALL_Neutral']);
      setExpr('surprised', presetWeights.surprised, ['Surprised', 'Fcl_ALL_Surprised']);
      setExpr('sad', presetWeights.sad, ['concerned', 'sorrow', 'Sorrow', 'Sad', 'Fcl_ALL_Sorrow']);
      setExpr('angry', presetWeights.angry, ['serious', 'anger', 'Angry', 'Fcl_ALL_Angry']);

      // Also write logical keys if running under a lightweight mock expressionManager without getExpression
      if (typeof mgr.getExpression !== 'function') {
        mgr.setValue('concerned', currentEmotions.concerned);
        mgr.setValue('serious', currentEmotions.serious);
        mgr.setValue('thinking', currentEmotions.thinking);
      }
    } else if ((vrm as any).blendShapeProxy) {
      const proxy = (vrm as any).blendShapeProxy;
      try {
        proxy.setValue('A', currentVowels.aa);
        proxy.setValue('I', currentVowels.ih);
        proxy.setValue('U', currentVowels.ou);
        proxy.setValue('E', currentVowels.ee);
        proxy.setValue('O', currentVowels.oh);
        proxy.setValue('Blink', currentBlink);
        proxy.setValue('Joy', presetWeights.happy);
        proxy.setValue('Fun', presetWeights.relaxed);
        proxy.setValue('Neutral', presetWeights.neutral);
        proxy.setValue('Surprised', presetWeights.surprised);
        proxy.setValue('Sorrow', presetWeights.sad);
        proxy.setValue('Angry', presetWeights.angry);
      } catch (err) {
        console.warn('[blendShapeProxy] error:', err);
      }
    }

    order.push('procedural');

    // -------------------------------------------------------------------------
    // 3. VRM.LOOKAT LAYER (target = camera + Waguri saccades, deadzone, clamp)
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

        const dzYaw = applyDeadzone(
          vrm.lookAt.yaw,
          interviewerState === 'Listening'
            ? Math.min(1.0, config.lookAtDeadzoneDeg)
            : config.lookAtDeadzoneDeg
        );
        const dzPitch = applyDeadzone(
          vrm.lookAt.pitch,
          interviewerState === 'Listening'
            ? Math.min(1.0, config.lookAtDeadzoneDeg)
            : config.lookAtDeadzoneDeg
        );

        // Micro eye saccades (scaled down cleanly near outer clamp limits so extreme lookAt never jitters)
        const saccadeOffset = this.saccades.update(elapsed, delta, config.layers.lookAt);
        const yawNearLimit = Math.min(
          1,
          Math.abs(dzYaw) / Math.max(1, config.lookAtMaxYawDeg)
        );
        const pitchNearLimit = Math.min(
          1,
          Math.abs(dzPitch) / Math.max(1, config.lookAtMaxPitchDeg)
        );
        const saccadeScale = Math.max(0, 1 - Math.max(yawNearLimit, pitchNearLimit));

        const clamped = clampLookAtAngles(
          dzYaw + saccadeOffset.yawDeg * saccadeScale,
          dzPitch + saccadeOffset.pitchDeg * saccadeScale,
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
        this.saccades.update(elapsed, delta, false);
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

    // Apply upper-face eyebrow/eye expression morphs after vrm.update so expressions stay crisp while speaking
    const facialMorphWeights = expressions
      ? null
      : this.emotion.getFacialFeatureMorphs({
          mouthOpen: Math.max(
            currentVowels.aa,
            currentVowels.ih,
            currentVowels.ou,
            currentVowels.ee,
            currentVowels.oh
          ),
          isSpeaking,
          touchRelaxed,
          touchSurprised,
        });
    if (facialMorphWeights && typeof vrm.scene?.traverse === 'function') {
      vrm.scene.traverse((obj: any) => {
        if (!obj?.morphTargetDictionary || !obj?.morphTargetInfluences) return;
        for (const key of TRACKED_FACIAL_FEATURE_MORPHS) {
          const idx = obj.morphTargetDictionary[key];
          if (typeof idx === 'number' && obj.morphTargetInfluences[idx] !== undefined) {
            obj.morphTargetInfluences[idx] = facialMorphWeights[key] ?? 0;
          }
        }
      });
    }
    order.push('vrm.update');

    this.lastExecutionOrder = order;
    return {
      ...this.getTelemetry(),
      spinePitchDeg: breathingResult.spinePitchDeg,
      chestPitchDeg: breathingResult.chestPitchDeg,
      shoulderElevDeg: THREE.MathUtils.RAD2DEG * breathingResult.shoulderElevRad,
      vowels: currentVowels,
      voiceEnergy,
      blinkValue: currentBlink,
      emotionWeights: {
        ...currentEmotions,
        relaxed: presetWeights.relaxed,
      },
      vrmPresets: { ...presetWeights },
      interviewerState,
      moodTag: this.emotion.getTargetMood(),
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
      spinePitchDeg: 0,
      activeEvent: this.activeEvent,
      eventProgress:
        this.eventDuration > 0
          ? THREE.MathUtils.clamp(this.eventElapsed / this.eventDuration, 0, 1)
          : 0,
      boneOwnership: BONE_OWNERSHIP,
    };
  }
}
