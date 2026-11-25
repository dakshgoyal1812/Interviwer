import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { VRMLoaderPlugin, VRM, VRMUtils } from '@pixiv/three-vrm';
import {
  InterviewerState,
  MoodTag,
  GestureTag,
} from '../utils/interviewRules';
import {
  applySeatedArmRestPose,
  createSeatedIdleClip,
  DEFAULT_VRM_MOTION_CONFIG,
  TouchReactionType,
  VrmMotionConfig,
  VrmMotionController,
  VrmMotionTelemetry,
} from '../utils/vrmMotionController';
import { audioLipSyncBridge } from '../utils/audioLipSyncBridge';
import { VrmDebugPanel } from './VrmDebugPanel';
import { InterviewerPersona } from '../data/seedData';

export interface Interviewer3DSceneProps {
  persona: InterviewerPersona;
  interviewerState: InterviewerState;
  moodTag: MoodTag;
  gestureTag: GestureTag;
  gestureEventSeq?: number;
  lipSyncVolume: number; // 0.0 to 1.0 driven by Web Audio API AnalyserNode
  lipSyncFreqData?: Uint8Array;
  customVrmUrl?: string | null;
  customRoomGlbUrl?: string | null;
  cameraPreset?: 'call' | 'desk' | 'closeup' | 'wide';
  compact?: boolean;
  onModelStatusChange?: (status: string) => void;
  onTouchReaction?: (type: TouchReactionType) => void;
}

// Pre-allocated scratch math objects outside the render loop (Zero GC)
const _targetCamPos = new THREE.Vector3();
const _targetLookAt = new THREE.Vector3();
const _currentLookAt = new THREE.Vector3(0, 1.32, -0.1);
const _tapMouse = new THREE.Vector2();
const _tapRaycaster = new THREE.Raycaster();
const _headPosVec = new THREE.Vector3();

function createWoodGrainBumpTexture(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 2) {
    const shade = 115 + Math.floor(Math.sin(y * 0.15) * 18 + (Math.random() - 0.5) * 12);
    ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
    ctx.fillRect(0, y, 256, 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 2);
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}

function createFloorGridTexture(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#090e1c';
  ctx.fillRect(0, 0, 512, 512);
  ctx.strokeStyle = '#16213e';
  ctx.lineWidth = 2;
  for (let i = 0; i <= 512; i += 64) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 512);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(512, i);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 8);
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}

export const Interviewer3DScene: React.FC<Interviewer3DSceneProps> = ({
  persona,
  interviewerState,
  moodTag,
  gestureTag,
  gestureEventSeq = 0,
  lipSyncVolume,
  lipSyncFreqData,
  customVrmUrl = '/models/interviewer.vrm',
  customRoomGlbUrl,
  cameraPreset = 'call',
  compact = false,
  onModelStatusChange,
  onTouchReaction,
}) => {
  const canvasMountRef = useRef<HTMLDivElement | null>(null);

  const [debugOpen, setDebugOpen] = useState(false);
  const [debugConfig, setDebugConfig] = useState<VrmMotionConfig>(DEFAULT_VRM_MOTION_CONFIG);
  const [telemetry, setTelemetry] = useState<VrmMotionTelemetry | null>(null);

  const debugConfigRef = useRef<VrmMotionConfig>(debugConfig);
  const debugOpenRef = useRef<boolean>(debugOpen);
  useEffect(() => {
    debugConfigRef.current = debugConfig;
  }, [debugConfig]);
  useEffect(() => {
    debugOpenRef.current = debugOpen;
  }, [debugOpen]);

  const onModelStatusChangeRef = useRef(onModelStatusChange);
  useEffect(() => {
    onModelStatusChangeRef.current = onModelStatusChange;
  }, [onModelStatusChange]);

  const onTouchReactionRef = useRef(onTouchReaction);
  useEffect(() => {
    onTouchReactionRef.current = onTouchReaction;
  }, [onTouchReaction]);

  // Store latest mutable props in refs so React HUD updates never recreate the WebGL context
  const stateRef = useRef({
    persona,
    interviewerState,
    moodTag,
    gestureTag,
    gestureEventSeq,
    lipSyncVolume,
    lipSyncFreqData,
    cameraPreset,
  });

  useEffect(() => {
    stateRef.current = {
      persona,
      interviewerState,
      moodTag,
      gestureTag,
      gestureEventSeq,
      lipSyncVolume,
      lipSyncFreqData,
      cameraPreset,
    };
  }, [
    persona,
    interviewerState,
    moodTag,
    gestureTag,
    gestureEventSeq,
    lipSyncVolume,
    lipSyncFreqData,
    cameraPreset,
  ]);

  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const vrmRef = useRef<VRM | null>(null);
  const mixerRef = useRef<THREE.AnimationMixer | null>(null);
  const motionControllerRef = useRef<VrmMotionController>(new VrmMotionController());
  const roomGroupRef = useRef<THREE.Group | null>(null);
  const keyLightRef = useRef<THREE.SpotLight | null>(null);

  // Trigger one-shot nods/tilts strictly on discrete events
  const prevGestureRef = useRef<{ tag: GestureTag; seq: number }>({
    tag: gestureTag,
    seq: gestureEventSeq,
  });
  useEffect(() => {
    const prev = prevGestureRef.current;
    const seqChanged = gestureEventSeq !== prev.seq;
    const tagActivated = gestureTag !== 'none' && gestureTag !== prev.tag;
    if ((seqChanged || tagActivated) && gestureTag !== 'none') {
      motionControllerRef.current.triggerGestureEvent(gestureTag);
    }
    prevGestureRef.current = { tag: gestureTag, seq: gestureEventSeq };
  }, [gestureTag, gestureEventSeq]);

  const handleTriggerDebugGesture = useCallback((gesture: GestureTag) => {
    motionControllerRef.current.triggerGestureEvent(gesture);
  }, []);

  const handleResetPose = useCallback(() => {
    const vrm = vrmRef.current;
    motionControllerRef.current.resetHeadAndGaze(vrm);
    if (vrm) {
      applySeatedArmRestPose(vrm);
    }
  }, []);

  useEffect(() => {
    const container = canvasMountRef.current;
    if (!container) return;

    // 1. Software-WebGL Detection Guard (SwiftShader / llvmpipe / headless Chromium)
    const isSoftwareGl = (() => {
      const probeCanvas = document.createElement('canvas');
      const gl = probeCanvas.getContext('webgl2');
      if (!gl) return true;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
      const gpu = String(gl.getParameter(param));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    const width = container.clientWidth || 960;
    const height = container.clientHeight || 600;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    sceneRef.current = scene;
    const bgHex = 0x0c1322;
    scene.background = new THREE.Color(bgHex);
    scene.fog = new THREE.FogExp2(bgHex, 0.055);

    // 2. Studio PBR Environment Reflection via RoomEnvironment + PMREMGenerator
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    pmremGenerator.dispose();

    // 3. Camera & Damped OrbitControls (natural webcam eye-level framing)
    const getPresetCoords = (preset: 'call' | 'desk' | 'closeup' | 'wide') => {
      if (preset === 'closeup') {
        return { pos: [0, 1.54, 0.66] as const, look: [0, 1.49, -0.12] as const };
      }
      if (preset === 'call') {
        return { pos: [0, 1.50, 0.80] as const, look: [0, 1.44, -0.12] as const };
      }
      if (preset === 'wide') {
        return { pos: [0, 1.54, 2.35] as const, look: [0, 1.24, -0.12] as const };
      }
      return { pos: [0, 1.46, 1.48] as const, look: [0, 1.32, -0.10] as const };
    };

    const initialCoords = getPresetCoords(stateRef.current.cameraPreset);
    const camera = new THREE.PerspectiveCamera(32, width / height, 0.1, 60);
    camera.position.set(initialCoords.pos[0], initialCoords.pos[1], initialCoords.pos[2]);
    _currentLookAt.set(initialCoords.look[0], initialCoords.look[1], initialCoords.look[2]);
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.06;
    controls.target.copy(_currentLookAt);
    controls.minDistance = 0.50;
    controls.maxDistance = 4.2;
    controls.maxPolarAngle = Math.PI * 0.52;
    controls.minPolarAngle = Math.PI * 0.25;
    controls.update();

    // 4. Webcam Call 3-Point Lighting + Monitor Screen Bounce & Warm Lamp Accent
    const hemiLight = new THREE.HemisphereLight(0xbfdbfe, 0x1e1b2e, 0.9);
    hemiLight.position.set(0, 6, 0);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff4ea, 1.65);
    keyLight.position.set(1.8, 3.0, 2.4);
    keyLight.castShadow = !isSoftwareGl;
    if (!isSoftwareGl) {
      keyLight.shadow.mapSize.width = 1024;
      keyLight.shadow.mapSize.height = 1024;
      keyLight.shadow.camera.near = 0.5;
      keyLight.shadow.camera.far = 12;
      const d = 3.2;
      keyLight.shadow.camera.left = -d;
      keyLight.shadow.camera.right = d;
      keyLight.shadow.camera.top = d;
      keyLight.shadow.camera.bottom = -d;
      keyLight.shadow.bias = -0.0005;
      keyLight.shadow.normalBias = 0.02;
    }
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x7dd3fc, 0.72);
    fillLight.position.set(-2.2, 2.1, 1.9);
    scene.add(fillLight);

    // Subtle front laptop/monitor screen bounce light illuminating face gently without washing out skin
    const screenBounceLight = new THREE.PointLight(0xe0f2fe, 0.28, 2.0, 1.5);
    screenBounceLight.position.set(0, 1.24, 0.54);
    scene.add(screenBounceLight);

    // Warm golden ambient lamp glow on left shelf behind speaker for natural bokeh depth
    const warmLampLight = new THREE.PointLight(0xffb347, 2.1, 5.2, 1.35);
    warmLampLight.position.set(-1.15, 1.78, -1.65);
    scene.add(warmLampLight);

    const rimSpot = new THREE.SpotLight(0x93c5fd, 2.2, 10, Math.PI / 4, 0.65, 1.4);
    rimSpot.position.set(0.3, 2.7, -2.0);
    rimSpot.target.position.set(0, 1.35, -0.1);
    scene.add(rimSpot);
    scene.add(rimSpot.target);
    keyLightRef.current = rimSpot;

    // 5. Cozy Home-Office Video Call Studio (Desk, Laptop, Mic, Shelves, Dusk Window)
    const roomGroup = new THREE.Group();
    roomGroupRef.current = roomGroup;
    scene.add(roomGroup);

    const woodBump = createWoodGrainBumpTexture(renderer);
    const floorTex = createFloorGridTexture(renderer);

    // 5a. Studio Floor + Contact Shadow Grounding
    const floorGeo = new THREE.PlaneGeometry(18, 18);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: floorTex,
      roughness: 0.78,
      metalness: 0.12,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.receiveShadow = true;
    roomGroup.add(floorMesh);

    const contactShadowGeo = new THREE.CircleGeometry(1.75, 32);
    const contactShadowMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 0.36,
      depthWrite: false,
    });
    const contactShadowMesh = new THREE.Mesh(contactShadowGeo, contactShadowMat);
    contactShadowMesh.rotation.x = -Math.PI / 2;
    contactShadowMesh.position.set(0, 0.015, 0.25);
    roomGroup.add(contactShadowMesh);

    // 5b. Home-Office Back Wall with Walnut Framing, Bookshelf, Warm Lamp & Evening Window Bokeh
    const backWallGroup = new THREE.Group();
    backWallGroup.position.set(0, 0, -2.55);

    const wallBase = new THREE.Mesh(
      new THREE.BoxGeometry(14, 7.5, 0.2),
      new THREE.MeshStandardMaterial({ color: 0x111a2e, roughness: 0.9, metalness: 0.04 })
    );
    wallBase.position.set(0, 3.7, 0);
    backWallGroup.add(wallBase);

    // Warm oak slat paneling on left outer edge only so behind the head stays calm & readable
    const slatMat = new THREE.MeshStandardMaterial({
      color: 0x2a1f1d,
      bumpMap: woodBump,
      bumpScale: 0.02,
      roughness: 0.65,
      metalness: 0.08,
    });
    for (let x = -3.4; x <= -1.42; x += 0.22) {
      const slat = new THREE.Mesh(new THREE.BoxGeometry(0.11, 6.2, 0.04), slatMat);
      slat.position.set(x, 3.2, 0.11);
      backWallGroup.add(slat);
    }

    // Floating walnut shelf with books & warm glowing bedside/studio lamp sphere behind left shoulder
    const shelfPlank = new THREE.Mesh(
      new THREE.BoxGeometry(1.05, 0.038, 0.26),
      new THREE.MeshStandardMaterial({ color: 0x3b2820, bumpMap: woodBump, roughness: 0.55 })
    );
    shelfPlank.position.set(-0.92, 1.56, 0.22);
    backWallGroup.add(shelfPlank);

    const bookSpecs: Array<[number, number, number, number, number]> = [
      [-1.30, 1.69, 0.20, 0.06, 0x3b82f6],
      [-1.23, 1.67, 0.18, 0.055, 0x6366f1],
      [-1.16, 1.70, 0.22, 0.05, 0x0ea5e9],
      [-1.08, 1.66, 0.16, 0.06, 0xf59e0b],
    ];
    bookSpecs.forEach(([bx, by, bh, bw, col]) => {
      const book = new THREE.Mesh(
        new THREE.BoxGeometry(bw, bh, 0.16),
        new THREE.MeshStandardMaterial({ color: col, roughness: 0.7 })
      );
      book.position.set(bx, by, 0.21);
      backWallGroup.add(book);
    });

    // Warm glowing accent globe lamp on the shelf
    const lampBase = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.07, 0.05, 20),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.6, roughness: 0.3 })
    );
    lampBase.position.set(-0.66, 1.605, 0.22);
    const lampOrb = new THREE.Mesh(
      new THREE.SphereGeometry(0.09, 20, 16),
      new THREE.MeshStandardMaterial({
        color: 0xffedd5,
        emissive: 0xffa94d,
        emissiveIntensity: 2.0,
        roughness: 0.25,
      })
    );
    lampOrb.position.set(-0.66, 1.70, 0.22);
    backWallGroup.add(lampBase, lampOrb);

    // Framed minimalist art print behind center-left wall
    const frameOuter = new THREE.Mesh(
      new THREE.BoxGeometry(0.48, 0.60, 0.028),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5 })
    );
    frameOuter.position.set(-0.48, 2.08, 0.12);
    const frameMatte = new THREE.Mesh(
      new THREE.PlaneGeometry(0.40, 0.52),
      new THREE.MeshBasicMaterial({ color: 0x1e2b45 })
    );
    frameMatte.position.set(-0.48, 2.08, 0.136);
    backWallGroup.add(frameOuter, frameMatte);

    // Evening window frame + twilight sky backdrop + subtle city bokeh dots behind right shoulder
    const winGroup = new THREE.Group();
    winGroup.position.set(1.12, 1.78, 0.12);
    const winGlass = new THREE.Mesh(
      new THREE.PlaneGeometry(1.15, 1.45),
      new THREE.MeshBasicMaterial({ color: 0x13203b })
    );
    winGroup.add(winGlass);
    const frameMatDark = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.45, metalness: 0.4 });
    const mullionV = new THREE.Mesh(new THREE.BoxGeometry(0.035, 1.45, 0.04), frameMatDark);
    mullionV.position.z = 0.015;
    const mullionH = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.035, 0.04), frameMatDark);
    mullionH.position.z = 0.015;
    const borderTop = new THREE.Mesh(new THREE.BoxGeometry(1.22, 0.045, 0.05), frameMatDark);
    borderTop.position.set(0, 0.725, 0.02);
    const borderBot = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.055, 0.08), frameMatDark);
    borderBot.position.set(0, -0.725, 0.03);
    winGroup.add(mullionV, mullionH, borderTop, borderBot);

    const bokehDots: Array<[number, number, number, number]> = [
      [-0.36, 0.25, 0.032, 0xfef08a],
      [-0.20, -0.15, 0.024, 0x93c5fd],
      [0.24, 0.34, 0.028, 0xfdba74],
      [0.38, -0.22, 0.034, 0xfef08a],
      [0.14, 0.08, 0.022, 0xfda4af],
      [-0.28, -0.42, 0.026, 0x7dd3fc],
    ];
    bokehDots.forEach(([dx, dy, dr, col]) => {
      const dot = new THREE.Mesh(
        new THREE.CircleGeometry(dr, 14),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.45 })
      );
      dot.position.set(dx, dy, 0.008);
      winGroup.add(dot);
    });
    backWallGroup.add(winGroup);

    roomGroup.add(backWallGroup);

    // 5c. Executive Minimalist Desk (Matte Warm Slate/Walnut Top)
    const deskGroup = new THREE.Group();
    deskGroup.position.set(0, 0, 0.32);

    const deskTop = new THREE.Mesh(
      new THREE.BoxGeometry(1.9, 0.048, 0.82),
      new THREE.MeshStandardMaterial({
        color: 0x262b38,
        bumpMap: woodBump,
        bumpScale: 0.025,
        roughness: 0.48,
        metalness: 0.18,
      })
    );
    deskTop.position.set(0, 0.74, 0);
    deskTop.castShadow = !isSoftwareGl;
    deskTop.receiveShadow = true;
    deskGroup.add(deskTop);

    const legMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.35, metalness: 0.85 });
    const legGeo = new THREE.BoxGeometry(0.045, 0.74, 0.045);
    [
      [-0.88, 0.37, -0.34],
      [0.88, 0.37, -0.34],
      [-0.88, 0.37, 0.34],
      [0.88, 0.37, 0.34],
    ].forEach(([x, y, z]) => {
      const leg = new THREE.Mesh(legGeo, legMat);
      leg.position.set(x, y, z);
      leg.castShadow = !isSoftwareGl;
      deskGroup.add(leg);
    });

    // Sleek Desk Laptop facing the speaker (so it looks like a live video call across a laptop!)
    const laptopGroup = new THREE.Group();
    laptopGroup.position.set(-0.34, 0.765, 0.06);
    laptopGroup.rotation.y = 0.24;

    const laptopBase = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.012, 0.22),
      new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.8, roughness: 0.25 })
    );
    const laptopScreen = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.21, 0.01),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.6, roughness: 0.4 })
    );
    laptopScreen.position.set(0, 0.1, -0.1);
    laptopScreen.rotation.x = -0.22;

    const screenGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(0.29, 0.18),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
    );
    screenGlow.position.set(0, 0.1, -0.094);
    screenGlow.rotation.x = -0.22;

    laptopGroup.add(laptopBase, laptopScreen, screenGlow);
    deskGroup.add(laptopGroup);

    // Ceramic Coffee Mug + Desk Succulent Plant + Condenser Call Mic
    const mugBody = new THREE.Mesh(
      new THREE.CylinderGeometry(0.038, 0.034, 0.09, 20),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.35 })
    );
    mugBody.position.set(-0.58, 0.81, 0.10);
    deskGroup.add(mugBody);

    const plantPot = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.042, 0.09, 18),
      new THREE.MeshStandardMaterial({ color: 0x9a3412, roughness: 0.75 })
    );
    plantPot.position.set(0.62, 0.81, 0.04);
    const plantCanopy = new THREE.Mesh(
      new THREE.DodecahedronGeometry(0.075, 1),
      new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.7 })
    );
    plantCanopy.position.set(0.62, 0.90, 0.04);
    deskGroup.add(plantPot, plantCanopy);

    const micGroup = new THREE.Group();
    micGroup.position.set(0.38, 0.765, 0.10);
    const micBase = new THREE.Mesh(
      new THREE.CylinderGeometry(0.045, 0.048, 0.015, 24),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.8, roughness: 0.3 })
    );
    const micStem = new THREE.Mesh(
      new THREE.CylinderGeometry(0.008, 0.008, 0.18, 16),
      new THREE.MeshStandardMaterial({ color: 0x64748b, metalness: 0.9, roughness: 0.2 })
    );
    micStem.position.set(0, 0.09, 0);
    const micCapsule = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.022, 0.065, 8, 16),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.7, roughness: 0.35 })
    );
    micCapsule.position.set(0.02, 0.24, -0.02);
    micCapsule.rotation.x = 0.35;
    micGroup.add(micBase, micStem, micCapsule);
    deskGroup.add(micGroup);

    roomGroup.add(deskGroup);

    // 5d. Low-Profile Ergonomic Chair behind shoulders (no bright flat square slab behind the head!)
    const chairGroup = new THREE.Group();
    chairGroup.position.set(0, 0, -0.22);
    const chairBack = new THREE.Mesh(
      new THREE.BoxGeometry(0.48, 0.52, 0.06),
      new THREE.MeshStandardMaterial({ color: 0x0b1120, roughness: 0.75, metalness: 0.12 })
    );
    chairBack.position.set(0, 0.96, -0.20);
    chairGroup.add(chairBack);
    roomGroup.add(chairGroup);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    const onResize = () => {
      if (!container) return;
      const w = container.clientWidth || 960;
      const h = container.clientHeight || 600;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', onResize);

    const resizeObserver = new ResizeObserver(() => {
      onResize();
    });
    resizeObserver.observe(container);

    // Camera preset transitions yield immediately if user drags OrbitControls
    let prevCamPreset = stateRef.current.cameraPreset;
    let camPresetAnimating = false;
    const onControlsStart = () => {
      camPresetAnimating = false;
    };
    controls.addEventListener('start', onControlsStart);

    // Interactive Waguri touch reactions (headPat / shoulderTap) on quick stationary click
    let downX = 0;
    let downY = 0;
    let downAt = 0;
    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
      downAt = performance.now();
    };
    const onPointerUp = (e: PointerEvent) => {
      const vrm = vrmRef.current;
      if (!vrm) return;
      const dt = performance.now() - downAt;
      const dist = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (dt > 280 || dist > 6) return;

      const rect = renderer.domElement.getBoundingClientRect();
      _tapMouse.set(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      _tapRaycaster.setFromCamera(_tapMouse, camera);
      const hits = _tapRaycaster.intersectObject(vrm.scene, true);
      if (hits.length === 0) return;

      const hit = hits[0];
      let isHead = false;
      const headBone = vrm.humanoid?.getNormalizedBoneNode('head');
      if (headBone) {
        headBone.getWorldPosition(_headPosVec);
        if (hit.point.distanceTo(_headPosVec) < 0.30 || hit.point.y >= _headPosVec.y - 0.06) {
          isHead = true;
        }
      } else if (hit.point.y > 1.32) {
        isHead = true;
      }

      const reaction: TouchReactionType = isHead ? 'headPat' : 'shoulderTap';
      motionControllerRef.current.triggerTouchReaction(reaction);
      onTouchReactionRef.current?.(reaction);
    };
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    // 6. Frame-Rate Independent Animation Loop for VRM Only
    let frameId = 0;
    let unmounted = false;
    const clock = new THREE.Clock();
    let lastTelemetryPushTime = -1;
    let lastTelemetry: VrmMotionTelemetry | null = null;

    // Expose live read-only/debug inspection handle for automated tests & dev tooling
    if (!compact) {
      (window as any).__VRM_DEBUG__ = {
        isVrmLoaded: () => Boolean(vrmRef.current),
        getTelemetry: () => lastTelemetry || motionControllerRef.current.getTelemetry(),
        getVowels: () => motionControllerRef.current.lipSync.getVowels(),
        getExpressionValues: () => {
          const vrm = vrmRef.current;
          if (!vrm?.expressionManager) return null;
          const out: Record<string, number> = {};
          const keys = Object.keys((vrm.expressionManager as any).expressionMap || {});
          for (const k of keys) {
            out[k] = vrm.expressionManager.getValue(k) ?? 0;
          }
          return out;
        },
        getFaceMorphs: () => {
          const vrm = vrmRef.current;
          if (!vrm) return null;
          const out: Record<string, number> = {};
          vrm.scene.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (
              mesh.name.toLowerCase().includes('face') &&
              mesh.morphTargetDictionary &&
              mesh.morphTargetInfluences
            ) {
              for (const [k, idx] of Object.entries(mesh.morphTargetDictionary)) {
                const val = mesh.morphTargetInfluences[idx];
                if (val && val > 0.001) out[k] = Number(val.toFixed(4));
              }
            }
          });
          return out;
        },
        getConfig: () => debugConfigRef.current,
        setConfig: (patch: Partial<VrmMotionConfig>) => {
          setDebugConfig((prev) => ({
            ...prev,
            ...patch,
            layers: patch.layers ? { ...prev.layers, ...patch.layers } : prev.layers,
          }));
        },
        triggerGesture: (gesture: GestureTag) => {
          motionControllerRef.current.triggerGestureEvent(gesture);
        },
        triggerTouch: (type: TouchReactionType = 'headPat') => {
          motionControllerRef.current.triggerTouchReaction(type);
          onTouchReactionRef.current?.(type);
        },
      };
    }

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
      gl.flush();
      const poll = () => {
        if (unmounted) return;
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function tick() {
      if (unmounted) return;
      const delta = Math.min(0.1, clock.getDelta());
      const elapsed = clock.getElapsedTime();

      const {
        interviewerState: curState,
        moodTag: curMood,
        gestureTag: curGesture,
        lipSyncVolume: curLipVol,
        cameraPreset: curPreset,
      } = stateRef.current;

      const bridgeFrame = audioLipSyncBridge.getFrame();
      const bridgeLive = bridgeFrame.speaking || bridgeFrame.active;
      const effectiveLipVol = bridgeLive ? bridgeFrame.volume : curLipVol;
      const effectiveFreqData = bridgeLive ? bridgeFrame.freqData : stateRef.current.lipSyncFreqData;
      const effectiveSampleRate = bridgeLive ? bridgeFrame.sampleRate : 44100;
      const effectiveInterviewerState =
        (bridgeFrame.speaking || bridgeFrame.active) && curState !== 'Speaking' ? 'Speaking' : curState;

      // Subtle laptop screen glow modulation as the interviewer speaks on the call
      screenBounceLight.intensity = 0.26 + effectiveLipVol * 0.14;

      // Smooth Camera Preset Damping (moves camera only when preset switches)
      if (curPreset !== prevCamPreset) {
        prevCamPreset = curPreset;
        camPresetAnimating = true;
      }
      const presetCoords = getPresetCoords(curPreset);
      _targetCamPos.set(presetCoords.pos[0], presetCoords.pos[1], presetCoords.pos[2]);
      _targetLookAt.set(presetCoords.look[0], presetCoords.look[1], presetCoords.look[2]);
      const dampAlpha = 1 - Math.exp(-3.5 * delta);
      if (camPresetAnimating) {
        camera.position.lerp(_targetCamPos, dampAlpha);
        if (camera.position.distanceToSquared(_targetCamPos) < 0.0001) {
          camera.position.copy(_targetCamPos);
          camPresetAnimating = false;
        }
      }
      _currentLookAt.lerp(_targetLookAt, dampAlpha);
      controls.target.copy(_currentLookAt);
      controls.update();

      // Update VRM Avatar strictly in order: mixer -> procedural -> vrm.lookAt -> vrm.update(delta)
      // Runs complete procedural lip-sync (dominant vowel competition), emotion blends, saccades, blink, breathing & states
      const vrm = vrmRef.current;
      if (vrm) {
        const frameTelemetry = motionControllerRef.current.stepFrame({
          vrm,
          mixer: mixerRef.current,
          camera,
          delta,
          elapsed,
          config: debugConfigRef.current,
          interviewerState: effectiveInterviewerState,
          moodTag: curMood,
          gestureTag: curGesture,
          lipSyncVolume: effectiveLipVol,
          lipSyncFreqData: effectiveFreqData,
          sampleRate: effectiveSampleRate,
        });
        lastTelemetry = frameTelemetry;

        if (debugOpenRef.current && elapsed - lastTelemetryPushTime >= 0.1) {
          lastTelemetryPushTime = elapsed;
          setTelemetry(frameTelemetry);
        }
      }

      renderer.render(scene, camera);
      if (isSoftwareGl) {
        afterDraw(tick);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    }

    tick();

    return () => {
      unmounted = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      if (!compact) {
        delete (window as any).__VRM_DEBUG__;
      }
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      controls.removeEventListener('start', onControlsStart);
      window.removeEventListener('resize', onResize);
      resizeObserver.disconnect();
      if (vrmRef.current) {
        scene.remove(vrmRef.current.scene);
        try {
          VRMUtils.deepDispose(vrmRef.current.scene);
        } catch {
          /* ignore dispose warnings */
        }
        vrmRef.current = null;
      }
      controls.dispose();
      renderer.dispose();
    };
  }, []);

  // Load User's VRM Avatar Exclusively (Supports both VRM 0.x / 1.0 & Meshopt-compressed models)
  useEffect(() => {
    const vrmUrl = customVrmUrl || '/models/interviewer.vrm';
    const scene = sceneRef.current;
    if (!scene) return;

    let cancelled = false;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    loader.register((parser) => new VRMLoaderPlugin(parser));
    onModelStatusChangeRef.current?.('Loading VRM avatar into Executive Room...');

    const attachVrmModel = (gltf: { scene: THREE.Group; userData: Record<string, any> }): boolean => {
      const vrm = gltf.userData.vrm as VRM | undefined;
      if (!vrm) return false;

      try {
        VRMUtils.removeUnnecessaryVertices(gltf.scene);
      } catch {
        // Interleaved buffers in meshopt-compressed VRMs cannot be pruned; safe to skip
      }
      try {
        VRMUtils.removeUnnecessaryJoints(gltf.scene);
      } catch {
        /* safe to skip */
      }
      VRMUtils.rotateVRM0(vrm);

      // Remove old VRM and mixer if present
      if (mixerRef.current) {
        mixerRef.current.stopAllAction();
        mixerRef.current = null;
      }
      if (vrmRef.current) {
        scene.remove(vrmRef.current.scene);
        try {
          VRMUtils.deepDispose(vrmRef.current.scene);
        } catch {
          /* ignore */
        }
      }

      // Upgrade unlit hair materials (MeshBasicMaterial) so uploaded Waguri VRMs receive soft shading
      vrm.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh && mesh.material) {
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          mats.forEach((mat: any, idx) => {
            if (
              mat?.name &&
              mat.name.toLowerCase().includes('hair') &&
              (mat.isMeshBasicMaterial || !mat.isMeshStandardMaterial) &&
              !mat.isShaderMaterial
            ) {
              if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
              const standardMat = new THREE.MeshStandardMaterial({
                map: mat.map,
                color: mat.color,
                roughness: 0.65,
                metalness: 0.05,
                alphaTest: mat.alphaTest || 0.5,
                transparent: mat.transparent,
                side: mat.side,
              });
              standardMat.needsUpdate = true;
              if (Array.isArray(mesh.material)) {
                mesh.material[idx] = standardMat;
              } else {
                mesh.material = standardMat;
              }
            }
          });
        }
      });

      // Normalize custom uploaded VRMs (e.g. from waguri folder) to canonical seated height & grounding
      const isBundledInterviewer =
        vrmUrl.endsWith('/interviewer.vrm') || vrmUrl === '/models/interviewer.vrm';
      if (!isBundledInterviewer) {
        try {
          const box = new THREE.Box3().setFromObject(vrm.scene);
          const height = box.max.y - box.min.y;
          if (height > 0.1 && Number.isFinite(height)) {
            vrm.scene.scale.setScalar(1.60 / height);
          }
          const grounded = new THREE.Box3().setFromObject(vrm.scene);
          vrm.scene.position.y -= grounded.min.y;
        } catch {
          /* leave authored transform */
        }
      }

      // Seated arm rest pose + clean bone-owned AnimationMixer for arms only
      try {
        applySeatedArmRestPose(vrm);
        const mixer = new THREE.AnimationMixer(vrm.scene);
        const idleClip = createSeatedIdleClip(vrm);
        if (idleClip) {
          mixer.clipAction(idleClip).play();
        }
        mixerRef.current = mixer;
      } catch {
        /* best effort */
      }

      // Configure vrm.lookAt: explicit manual step before vrm.update(delta), target = camera
      if (vrm.lookAt) {
        vrm.lookAt.autoUpdate = false;
        vrm.lookAt.target = cameraRef.current;
      }
      motionControllerRef.current.resetHeadAndGaze(vrm);
      motionControllerRef.current.initVrmExpressions(vrm);

      // Place VRM seated in the executive chair behind the desk
      vrm.scene.position.set(0, vrm.scene.position.y, -0.12);
      scene.add(vrm.scene);
      vrmRef.current = vrm;
      onModelStatusChangeRef.current?.('Waguri VRM Model Active in Executive Room');
      return true;
    };

    loader.load(
      vrmUrl,
      (gltf) => {
        if (cancelled) return;
        if (!attachVrmModel(gltf)) {
          onModelStatusChangeRef.current?.('Could not parse VRM model');
        }
      },
      undefined,
      (err) => {
        if (cancelled) return;
        console.warn('VRM load error from', vrmUrl, err);
        if (vrmUrl !== '/interviewer.vrm') {
          loader.load(
            '/interviewer.vrm',
            (gltf) => {
              if (!cancelled) {
                attachVrmModel(gltf);
              }
            },
            undefined,
            () => {
              if (!cancelled) {
                onModelStatusChangeRef.current?.(
                  'Upload your .vrm model anytime using the VRM uploader'
                );
              }
            }
          );
        } else {
          onModelStatusChangeRef.current?.('Upload your .vrm model anytime using the VRM uploader');
        }
      }
    );

    return () => {
      cancelled = true;
    };
  }, [customVrmUrl]);

  // Load Custom Room GLB if user uploads an additional room asset
  useEffect(() => {
    if (!customRoomGlbUrl || !roomGroupRef.current) return;
    const loader = new GLTFLoader();
    loader.load(
      customRoomGlbUrl,
      (gltf) => {
        if (!roomGroupRef.current) return;
        roomGroupRef.current.add(gltf.scene);
        onModelStatusChangeRef.current?.('Custom Interview Room GLB Combined');
      },
      undefined,
      () => {
        onModelStatusChangeRef.current?.('Room GLB load failed — Studio Room Active');
      }
    );
  }, [customRoomGlbUrl]);

  return (
    <div className="w-full h-full relative overflow-hidden bg-[#070b16]">
      <div
        ref={canvasMountRef}
        data-testid="interviewer-3d-canvas"
        className="w-full h-full"
        aria-label="3D AI Interviewer Viewport"
      />
      {!compact && (
        <VrmDebugPanel
          open={debugOpen}
          onToggleOpen={() => setDebugOpen((v) => !v)}
          config={debugConfig}
          onChangeConfig={setDebugConfig}
          telemetry={telemetry}
          onTriggerGesture={handleTriggerDebugGesture}
          onResetPose={handleResetPose}
        />
      )}
    </div>
  );
};
