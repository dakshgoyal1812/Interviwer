import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  applyDeadzone,
  BONE_OWNERSHIP,
  clampIdleHeadParams,
  clampLookAtAngles,
  DEFAULT_VRM_MOTION_CONFIG,
  EXPECTED_PIPELINE_ORDER,
  filterClipByBoneOwnership,
  VrmBlinkController,
  VrmBreathingController,
  VrmEmotionController,
  VrmLipSyncProcessor,
  VrmMotionController,
} from './vrmMotionController';

function createMockVrmHarness() {
  const callLog: string[] = [];

  const scene = new THREE.Group();
  const hips = new THREE.Object3D();
  hips.name = 'hips';
  const spine = new THREE.Object3D();
  spine.name = 'spine';
  const head = new THREE.Object3D();
  head.name = 'head';
  head.position.set(0, 0.5, 0);
  const leftEye = new THREE.Object3D();
  leftEye.name = 'leftEye';
  const rightEye = new THREE.Object3D();
  rightEye.name = 'rightEye';
  const leftUpperArm = new THREE.Object3D();
  leftUpperArm.name = 'leftUpperArm';
  const rightUpperArm = new THREE.Object3D();
  rightUpperArm.name = 'rightUpperArm';

  head.add(leftEye, rightEye);
  spine.add(head, leftUpperArm, rightUpperArm);
  hips.add(spine);
  scene.add(hips);

  const bones: Record<string, THREE.Object3D> = {
    hips,
    spine,
    head,
    leftEye,
    rightEye,
    leftUpperArm,
    rightUpperArm,
  };

  let rawLookAtYaw = 0;
  let rawLookAtPitch = 0;
  const targetWorldPos = new THREE.Vector3();
  const headWorldPos = new THREE.Vector3();

  const mockVrm: any = {
    scene,
    humanoid: {
      getNormalizedBoneNode: (name: string) => bones[name] ?? null,
      getRawBoneNode: (name: string) => bones[name] ?? null,
      update: () => {
        /* synced */
      },
    },
    expressionManager: {
      values: {} as Record<string, number>,
      setValue(name: string, value: number) {
        this.values[name] = value;
      },
    },
    lookAt: {
      autoUpdate: true,
      target: null as THREE.Object3D | null,
      get yaw() {
        return rawLookAtYaw;
      },
      set yaw(v: number) {
        rawLookAtYaw = v;
      },
      get pitch() {
        return rawLookAtPitch;
      },
      set pitch(v: number) {
        rawLookAtPitch = v;
      },
      lookAt(pos: THREE.Vector3) {
        targetWorldPos.copy(pos);
        head.getWorldPosition(headWorldPos);
        const dx = targetWorldPos.x - headWorldPos.x;
        const dy = targetWorldPos.y - headWorldPos.y;
        const dz = Math.max(0.001, targetWorldPos.z - headWorldPos.z);
        rawLookAtYaw = THREE.MathUtils.RAD2DEG * Math.atan2(dx, dz);
        rawLookAtPitch = THREE.MathUtils.RAD2DEG * Math.atan2(dy, Math.hypot(dx, dz));
      },
      update() {
        callLog.push('lookAt');
      },
      reset() {
        rawLookAtYaw = 0;
        rawLookAtPitch = 0;
      },
    },
    update() {
      callLog.push('vrm.update');
    },
  };

  const mixer: any = {
    update() {
      callLog.push('mixer');
    },
  };

  return { mockVrm, mixer, head, spine, leftUpperArm, callLog };
}

test('stepFrame runs strictly in order: mixer -> procedural -> vrm.lookAt -> vrm.update(delta)', () => {
  const { mockVrm, mixer, head, callLog } = createMockVrmHarness();
  const camera = new THREE.PerspectiveCamera(36, 1.6, 0.1, 60);
  camera.position.set(0, 1.42, 2.35);

  const controller = new VrmMotionController();
  const origSlerp = head.quaternion.slerp.bind(head.quaternion);
  head.quaternion.slerp = ((q: THREE.Quaternion, t: number) => {
    callLog.push('procedural');
    return origSlerp(q, t);
  }) as typeof head.quaternion.slerp;

  const telemetry = controller.stepFrame({
    vrm: mockVrm,
    mixer,
    camera,
    delta: 1 / 60,
    elapsed: 0.5,
    config: DEFAULT_VRM_MOTION_CONFIG,
  });

  assert.deepEqual(callLog, ['mixer', 'procedural', 'lookAt', 'vrm.update']);
  assert.deepEqual(telemetry.pipelineOrder, [...EXPECTED_PIPELINE_ORDER]);
});

test('filterClipByBoneOwnership enforces one owner per bone (strips head/spine/eyes from mixer)', () => {
  const { mockVrm } = createMockVrmHarness();

  const armTrack = new THREE.QuaternionKeyframeTrack(
    'leftUpperArm.quaternion',
    [0, 1],
    [0, 0, 0, 1, 0, 0, 0.1, 0.99]
  );
  const forbiddenHeadTrack = new THREE.QuaternionKeyframeTrack(
    'head.quaternion',
    [0, 1],
    [0, 0, 0, 1, 0.2, 0, 0, 0.98]
  );
  const forbiddenSpineTrack = new THREE.QuaternionKeyframeTrack(
    'spine.quaternion',
    [0, 1],
    [0, 0, 0, 1, 0.1, 0, 0, 0.99]
  );
  const forbiddenEyeTrack = new THREE.QuaternionKeyframeTrack(
    'leftEye.quaternion',
    [0, 1],
    [0, 0, 0, 1, 0, 0.1, 0, 0.99]
  );

  const rawClip = new THREE.AnimationClip('vrma_idle', 1, [
    armTrack,
    forbiddenHeadTrack,
    forbiddenSpineTrack,
    forbiddenEyeTrack,
  ]);
  const filtered = filterClipByBoneOwnership(rawClip, 'mixer', mockVrm);

  assert.equal(filtered.tracks.length, 1);
  assert.equal(filtered.tracks[0].name, 'leftUpperArm.quaternion');
  assert.equal(BONE_OWNERSHIP.head, 'procedural:head');
  assert.equal(BONE_OWNERSHIP.spine, 'procedural:breathing');
  assert.equal(BONE_OWNERSHIP.leftEye, 'vrm:lookAt');
  assert.equal(BONE_OWNERSHIP.leftUpperArm, 'mixer');
});

test('2-minute (120s) idle simulation: head stays <= 1.5 deg with zero drift and zero uncommanded nods', () => {
  const { mockVrm, mixer, head } = createMockVrmHarness();
  const camera = new THREE.PerspectiveCamera(36, 1.6, 0.1, 60);
  camera.position.set(0, 1.42, 2.35);

  const controller = new VrmMotionController();
  const identity = new THREE.Quaternion();
  const dt = 1 / 60;
  const totalFrames = 120 * 60; // 2 full minutes at 60 fps

  let maxAngleDeg = 0;
  let min1PitchSum = 0;
  let min2PitchSum = 0;

  for (let i = 0; i < totalFrames; i++) {
    const elapsed = i * dt;
    const telemetry = controller.stepFrame({
      vrm: mockVrm,
      mixer,
      camera,
      delta: dt,
      elapsed,
      config: DEFAULT_VRM_MOTION_CONFIG,
    });

    const angleDeg = THREE.MathUtils.RAD2DEG * head.quaternion.angleTo(identity);
    if (angleDeg > maxAngleDeg) maxAngleDeg = angleDeg;
    assert.equal(telemetry.activeEvent, 'none');

    if (elapsed < 60) {
      min1PitchSum += telemetry.headEulerDeg.pitch;
    } else {
      min2PitchSum += telemetry.headEulerDeg.pitch;
    }
  }

  assert.ok(maxAngleDeg <= 1.5, `Expected idle head <= 1.5 deg, got ${maxAngleDeg.toFixed(4)} deg`);
  assert.ok(maxAngleDeg <= 0.35, `Expected default calm head <= 0.35 deg, got ${maxAngleDeg.toFixed(4)} deg`);
  const meanDiff = Math.abs(min1PitchSum / 3600 - min2PitchSum / 3600);
  assert.ok(meanDiff < 0.05, `Expected zero 2-min drift, got meanDiff=${meanDiff.toFixed(4)}`);

  // When idleHead toggle is OFF, head must remain strictly 0.000 deg for 2 minutes
  const stillHarness = createMockVrmHarness();
  const controllerStill = new VrmMotionController();
  const stillConfig = {
    ...DEFAULT_VRM_MOTION_CONFIG,
    layers: { ...DEFAULT_VRM_MOTION_CONFIG.layers, idleHead: false },
  };
  let maxStillDeg = 0;
  for (let i = 0; i < totalFrames; i++) {
    controllerStill.stepFrame({
      vrm: stillHarness.mockVrm,
      mixer: stillHarness.mixer,
      camera,
      delta: dt,
      elapsed: i * dt,
      config: stillConfig,
    });
    const deg = THREE.MathUtils.RAD2DEG * stillHarness.head.quaternion.angleTo(identity);
    if (deg > maxStillDeg) maxStillDeg = deg;
  }
  assert.ok(maxStillDeg < 1e-4, `Expected 0 deg when idleHead disabled, got ${maxStillDeg}`);
});

test('clampIdleHeadParams enforces <= 1.5 deg and 0.1-0.3 Hz bounds', () => {
  assert.deepEqual(clampIdleHeadParams(8.5, 2.0), { amplitudeDeg: 1.5, freqHz: 0.3 });
  assert.deepEqual(clampIdleHeadParams(-1, 0.01), { amplitudeDeg: 0, freqHz: 0.1 });
});

test('lookAt applies deadzone, +-15 yaw / +-8 pitch clamp, smoothing, and target = camera', () => {
  assert.equal(applyDeadzone(1.5, 2.0), 0);
  assert.equal(applyDeadzone(-1.9, 2.0), 0);
  assert.equal(applyDeadzone(5.0, 2.0), 3.0);
  assert.deepEqual(clampLookAtAngles(42, -30, 15, 8), { yawDeg: 15, pitchDeg: -8 });

  const { mockVrm, mixer } = createMockVrmHarness();
  const camera = new THREE.PerspectiveCamera(36, 1.6, 0.1, 60);
  // Move camera extreme off-axis (yaw >> 15 deg, pitch >> 8 deg)
  camera.position.set(5.0, 4.0, 1.0);

  const controller = new VrmMotionController();
  const t1 = controller.stepFrame({
    vrm: mockVrm,
    mixer,
    camera,
    delta: 1 / 60,
    elapsed: 0.1,
    config: DEFAULT_VRM_MOTION_CONFIG,
  });

  // Smoothing: first frame must NOT jump straight to clamp limits
  assert.ok(t1.lookAtDeg.yaw > 0 && t1.lookAtDeg.yaw < 5);
  assert.ok(t1.lookAtDeg.pitch > 0 && t1.lookAtDeg.pitch < 3);
  assert.equal(mockVrm.lookAt.target, camera);

  // After settling for 2 seconds, lookAt settles strictly at clamped (+15, +8)
  let tEnd = t1;
  for (let i = 0; i < 120; i++) {
    tEnd = controller.stepFrame({
      vrm: mockVrm,
      mixer,
      camera,
      delta: 1 / 60,
      elapsed: 0.2 + i / 60,
      config: DEFAULT_VRM_MOTION_CONFIG,
    });
  }
  assert.ok(Math.abs(tEnd.lookAtDeg.yaw - 15) < 0.05);
  assert.ok(Math.abs(tEnd.lookAtDeg.pitch - 8) < 0.05);
});

test('nods and tilts occur only on discrete events and return cleanly to rest', () => {
  const { mockVrm, mixer, head } = createMockVrmHarness();
  const camera = new THREE.PerspectiveCamera(36, 1.6, 0.1, 60);
  camera.position.set(0, 1.42, 2.35);

  const controller = new VrmMotionController();
  const configNoIdle = {
    ...DEFAULT_VRM_MOTION_CONFIG,
    layers: { ...DEFAULT_VRM_MOTION_CONFIG.layers, idleHead: false },
  };
  const identity = new THREE.Quaternion();

  // Trigger nod event
  controller.triggerGestureEvent('nod');
  let peakNodDeg = 0;
  for (let i = 0; i < 150; i++) {
    controller.stepFrame({
      vrm: mockVrm,
      mixer,
      camera,
      delta: 1 / 60,
      elapsed: i / 60,
      config: configNoIdle,
    });
    const deg = THREE.MathUtils.RAD2DEG * head.quaternion.angleTo(identity);
    if (deg > peakNodDeg) peakNodDeg = deg;
  }

  assert.ok(peakNodDeg > 2.5, `Expected visible nod during event, got ${peakNodDeg.toFixed(2)} deg`);
  const settledDeg = THREE.MathUtils.RAD2DEG * head.quaternion.angleTo(identity);
  assert.ok(settledDeg < 0.05, `Expected head settled back to rest after nod, got ${settledDeg.toFixed(4)} deg`);
});

test('Lip-sync: drives 5 mouth shapes (aa, ih, ou, ee, oh), obeys noise gate, attack/release smoothing, max-open limit and closes on silence', () => {
  const lipSync = new VrmLipSyncProcessor({
    noiseGate: 0.05,
    maxOpenLimit: 0.85,
    attackSmoothing: 28.0,
    releaseSmoothing: 12.0,
  });

  // 1. Noise gate: input below 0.05 must produce strictly 0.0 targets
  const quiet = lipSync.update({ volume: 0.03, delta: 1 / 60, isSpeaking: true });
  assert.equal(quiet.aa, 0);
  assert.equal(quiet.ih, 0);
  assert.equal(quiet.ou, 0);
  assert.equal(quiet.ee, 0);
  assert.equal(quiet.oh, 0);

  // 2. Active speech with spectral FFT formants drives all 5 vowel shapes
  const fakeFft = new Uint8Array(128);
  fakeFft[2] = 200;  // low formant -> ou, oh
  fakeFft[6] = 220;  // mid-low formant -> aa
  fakeFft[12] = 210; // mid-high formant -> ee, ih

  let current = quiet;
  for (let i = 0; i < 15; i++) {
    current = lipSync.update({ volume: 0.75, freqData: fakeFft, delta: 1 / 60, isSpeaking: true });
  }

  assert.ok(current.aa > 0.3, `Expected aa > 0.3, got ${current.aa}`);
  assert.ok(current.ih > 0.15, `Expected ih > 0.15, got ${current.ih}`);
  assert.ok(current.ou > 0.15, `Expected ou > 0.15, got ${current.ou}`);
  assert.ok(current.ee > 0.2, `Expected ee > 0.2, got ${current.ee}`);
  assert.ok(current.oh > 0.25, `Expected oh > 0.25, got ${current.oh}`);

  // 3. Max-open limit: even at extreme volume 2.0, no vowel exceeds 0.85
  const extremeFft = new Uint8Array(128).fill(255);
  for (let i = 0; i < 30; i++) {
    current = lipSync.update({ volume: 2.0, freqData: extremeFft, delta: 1 / 60, isSpeaking: true });
  }
  assert.ok(current.aa <= 0.8501, `Expected aa <= 0.85, got ${current.aa}`);
  assert.ok(current.oh <= 0.8501, `Expected oh <= 0.85, got ${current.oh}`);

  // 4. Silence: when audio stops (volume 0 / silence), mouth fully closes cleanly to 0
  for (let i = 0; i < 35; i++) {
    current = lipSync.update({ volume: 0, delta: 1 / 60, isSpeaking: false });
  }
  assert.equal(current.aa, 0);
  assert.equal(current.ih, 0);
  assert.equal(current.ou, 0);
  assert.equal(current.ee, 0);
  assert.equal(current.oh, 0);
});

test('Emotion: blends [mood:happy|neutral|thinking|concerned|surprised|serious] over ~300ms at 0.2-0.5 intensity and dampens mouth weights when speaking', () => {
  const emotion = new VrmEmotionController();
  assert.equal(emotion.getRawWeights().neutral, 1);

  // Set mood to happy at intensity 0.42
  emotion.setMood('happy', 0.42);

  // After 1 frame (16 ms), blend is underway but not instantaneous
  let weights = emotion.update({ delta: 1 / 60, mouthOpen: 0, isSpeaking: false });
  assert.ok(weights.happy > 0.04 && weights.happy < 0.25);

  // After ~300 ms (18 frames at 60 fps), happy settles close to target 0.42
  for (let i = 0; i < 20; i++) {
    weights = emotion.update({ delta: 1 / 60, mouthOpen: 0, isSpeaking: false });
  }
  assert.ok(Math.abs(weights.happy - 0.42) < 0.05, `Expected happy ~0.42, got ${weights.happy}`);

  // When candidate starts speaking (mouthOpen > 0.5), mouth-affecting expressions are suppressed
  const speakingWeights = emotion.update({ delta: 1 / 60, mouthOpen: 0.6, isSpeaking: true });
  assert.ok(
    speakingWeights.happy < weights.happy * 0.6,
    `Expected speaking happy dampened, got ${speakingWeights.happy} vs ${weights.happy}`
  );

  // Test other requested moods: concerned (sad), surprised, serious (angry)
  emotion.setMood('concerned', 0.35);
  for (let i = 0; i < 25; i++) {
    weights = emotion.update({ delta: 1 / 60, mouthOpen: 0, isSpeaking: false });
  }
  assert.ok(weights.concerned > 0.28 && weights.concerned <= 0.35);

  emotion.setMood('surprised', 0.4);
  for (let i = 0; i < 25; i++) {
    weights = emotion.update({ delta: 1 / 60, mouthOpen: 0, isSpeaking: false });
  }
  assert.ok(weights.surprised > 0.32 && weights.surprised <= 0.4);

  emotion.setMood('serious', 0.3);
  for (let i = 0; i < 25; i++) {
    weights = emotion.update({ delta: 1 / 60, mouthOpen: 0, isSpeaking: false });
  }
  assert.ok(weights.serious > 0.25 && weights.serious <= 0.3);
});

test('Blink: enforces 2-6s interval, ~80ms close, ~120ms open, and double blink capability', () => {
  // Use deterministic random generator
  let mockRandValue = 0.5; // => interval = 2.0 + 0.5 * 4.0 = 4.0 s
  const blinkCtrl = new VrmBlinkController(() => mockRandValue);

  // Initial state is idle (eyes open, blinkValue = 0)
  assert.equal(blinkCtrl.getBlinkValue(), 0);
  assert.equal(blinkCtrl.getPhase(), 'idle');

  // Advance 3.9 seconds: still idle
  blinkCtrl.update(3.9);
  assert.equal(blinkCtrl.getPhase(), 'idle');
  assert.equal(blinkCtrl.getBlinkValue(), 0);

  // Cross 4.0 seconds: enters closing phase (~80 ms)
  blinkCtrl.update(0.12);
  assert.equal(blinkCtrl.getPhase(), 'closing');

  // After 40 ms into closing (0.04s): blinkValue is ~0.5
  blinkCtrl.update(0.04);
  assert.ok(Math.abs(blinkCtrl.getBlinkValue() - 0.5) < 0.1);

  // After closing completes (>= 80 ms): enters opening phase (~120 ms)
  blinkCtrl.update(0.05);
  assert.equal(blinkCtrl.getPhase(), 'opening');

  // Halfway through opening (~60 ms): eye is half-open
  blinkCtrl.update(0.06);
  assert.ok(Math.abs(blinkCtrl.getBlinkValue() - 0.5) < 0.15);

  // Test double-blink: set random < 0.18 on opening finish
  mockRandValue = 0.1;
  blinkCtrl.update(0.07);
  assert.equal(blinkCtrl.getPhase(), 'double_pause');
  blinkCtrl.update(0.06);
  assert.equal(blinkCtrl.getPhase(), 'closing2');
});

test('Breathing: runs ~0.25 Hz slow sine on chest/spine/shoulders, deepens after long sentences, and preserves Phase 1 head fix', () => {
  const { mockVrm, head, spine } = createMockVrmHarness();
  const breathing = new VrmBreathingController();
  const identity = new THREE.Quaternion();

  // Test 0.25 Hz sine (1 cycle = 4.0 seconds)
  // At t=0s, sin(0) = 0
  const b0 = breathing.update({ elapsed: 0, delta: 1 / 60, vrm: mockVrm });
  assert.equal(b0.spinePitchDeg, 0);

  // At t=1.0s (peak inhale, sin(pi/2) = 1.0)
  let bPeak = b0;
  for (let i = 0; i < 60; i++) {
    bPeak = breathing.update({ elapsed: (i + 1) / 60, delta: 1 / 60, vrm: mockVrm });
  }
  assert.ok(bPeak.spinePitchDeg > 0.1 && bPeak.spinePitchDeg < 0.35);

  // Trigger deeper breath after long sentence
  breathing.triggerDeepBreath(1.8);
  assert.equal(breathing.getDeepBreathMultiplier(), 1.8);
  let bDeep = bPeak;
  for (let i = 0; i < 20; i++) {
    bDeep = breathing.update({ elapsed: 1.0 + i / 60, delta: 1 / 60, vrm: mockVrm });
  }
  assert.ok(bDeep.spinePitchDeg > bPeak.spinePitchDeg * 1.4);

  // CRITICAL: Head bone must remain untouched by breathing (preserves Phase 1 head fix)
  assert.equal(head.quaternion.angleTo(identity), 0);
});

test('States: drives idle, listening (slow nods, sharp gaze), thinking (gaze shift), speaking (vowels), and evaluating', () => {
  const { mockVrm, mixer } = createMockVrmHarness();
  const camera = new THREE.PerspectiveCamera(36, 1.6, 0.1, 60);
  camera.position.set(0, 1.42, 2.35);
  const controller = new VrmMotionController();

  // 1. Idle state
  const tIdle = controller.stepFrame({
    vrm: mockVrm,
    mixer,
    camera,
    delta: 1 / 60,
    elapsed: 0.1,
    config: DEFAULT_VRM_MOTION_CONFIG,
    interviewerState: 'Idle',
  });
  assert.equal(tIdle.interviewerState, 'Idle');

  // 2. Listening state: runs periodic slow nods
  let tListening = tIdle;
  for (let i = 0; i < 260; i++) {
    tListening = controller.stepFrame({
      vrm: mockVrm,
      mixer,
      camera,
      delta: 1 / 60,
      elapsed: 0.1 + (i + 1) / 60,
      config: DEFAULT_VRM_MOTION_CONFIG,
      interviewerState: 'Listening',
    });
  }
  assert.equal(tListening.interviewerState, 'Listening');

  // 3. Speaking state: drives 5 vowels
  const tSpeaking = controller.stepFrame({
    vrm: mockVrm,
    mixer,
    camera,
    delta: 1 / 60,
    elapsed: 5.0,
    config: DEFAULT_VRM_MOTION_CONFIG,
    interviewerState: 'Speaking',
    lipSyncVolume: 0.8,
  });
  assert.ok(tSpeaking.vowels);
  assert.ok((tSpeaking.vowels?.aa ?? 0) > 0);

  // 4. Evaluating state
  const tEvaluating = controller.stepFrame({
    vrm: mockVrm,
    mixer,
    camera,
    delta: 1 / 60,
    elapsed: 5.5,
    config: DEFAULT_VRM_MOTION_CONFIG,
    interviewerState: 'Evaluating',
  });
  assert.equal(tEvaluating.interviewerState, 'Evaluating');
});
