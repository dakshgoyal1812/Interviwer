import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  PhoneOff,
  Captions,
  Eye,
  EyeOff,
  Volume2,
  VolumeX,
  Play,
  Square,
  Code2,
  Sliders,
  Upload,
  CheckCircle2,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Sparkles,
  UserCheck,
  Database,
  RefreshCw,
  LogOut,
  Loader2,
} from 'lucide-react';
import {
  InterviewMode,
  DifficultyLevel,
  InterviewerState,
  MoodTag,
  GestureTag,
  PerformanceWeights,
  DEFAULT_WEIGHTS,
  CategoryScores,
  analyzeVoiceTranscript,
  calculatePerformanceScore,
  detectConversationalMood,
  ObservablePresentationResult,
  SpokenSentenceTag,
} from './utils/interviewRules';
import type { TouchReactionType } from './utils/vrmMotionController';
import {
  StreamingTextChunker,
  SpeechChunk,
  detectChunkLanguage,
  extractTagsAndSanitizeForTts,
} from './utils/speechChunker';
import {
  StreamingTtsPlayer,
  StreamingTtsTelemetry,
  consumeSseTurnStream,
} from './utils/streamingTtsPlayer';
import { audioLipSyncBridge } from './utils/audioLipSyncBridge';
import {
  INTERVIEWER_PERSONAS,
  SEED_QUESTION_BANK,
  SEED_CODING_PROBLEMS,
  INITIAL_REPORTS,
  InterviewerPersona,
  QuestionBankItem,
  CodingProblem,
  InterviewReportRecord,
  QABreakdownItem,
  SupportedCodeLanguage,
} from './data/seedData';
import { Interviewer3DScene } from './components/Interviewer3DScene';
import { UltraGridStudio3DScene } from './components/UltraGridStudio3DScene';
import { WebcamPresentationPanel } from './components/WebcamPresentationPanel';
import { CodingEnvironmentView } from './components/CodingEnvironmentView';
import { ReportAndHistoryView } from './components/ReportAndHistoryView';
import { AiCoachAndPrepView } from './components/AiCoachAndPrepView';
import { DashboardView } from './components/DashboardView';
import { LeetCodeProfileView } from './components/LeetCodeProfileView';
import { useAuth } from './auth/AuthContext';
import { apiFetch, apiUrl } from './lib/api';
import { Landing } from './pages/Landing';
import { AuthPage } from './pages/AuthPage';
import { Onboarding } from './pages/Onboarding';

type AppPage =
  | 'dashboard'
  | 'setup'
  | 'live-room'
  | 'coding'
  | 'reports'
  | 'ai-coach'
  | 'profile'
  | 'settings';

const VALID_SECTIONS: AppPage[] = [
  'dashboard',
  'setup',
  'live-room',
  'coding',
  'reports',
  'ai-coach',
  'profile',
  'settings',
];

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, profile, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center text-[#152A4C]">
        <Loader2 className="w-6 h-6 animate-spin text-[#4079DA]" />
      </div>
    );
  }
  if (!user && !profile?.onboarded) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<AuthPage />} />
      <Route path="/signup" element={<Navigate to="/login?mode=signup" replace />} />
      <Route
        path="/onboarding"
        element={
          <ProtectedRoute>
            <Onboarding />
          </ProtectedRoute>
        }
      />
      <Route
        path="/app/:section?"
        element={
          <ProtectedRoute>
            <InterviewWorkspace />
          </ProtectedRoute>
        }
      />
      <Route
        path="/app"
        element={
          <ProtectedRoute>
            <InterviewWorkspace />
          </ProtectedRoute>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

const SUBTOPICS_BY_MODE: Record<InterviewMode, string[]> = {
  Technical: ['DBMS', 'OS', 'CN', 'OOP', 'SE & System Design', 'Projects'],
  DSA: [
    'Arrays & Hashing',
    'Strings & Sliding Window',
    'Trees & Graphs',
    'Dynamic Programming',
    'Sorting & Greedy',
    'Stacks & Queues',
  ],
  HR: ['Ownership & Trade-offs', 'Conflict Resolution', 'Production Incident & Postmortem'],
};

function InterviewWorkspace() {
  const { section } = useParams<{ section?: string }>();
  const navigate = useNavigate();
  const { profile, session, isGuest, signOut, updateProfile } = useAuth();

  const activePage: AppPage = VALID_SECTIONS.includes((section || 'dashboard') as AppPage)
    ? ((section || 'dashboard') as AppPage)
    : 'dashboard';
  const go = useCallback(
    (next: AppPage) => {
      navigate(next === 'dashboard' ? '/app' : `/app/${next}`);
    },
    [navigate]
  );

  const [candidateProfile, setCandidateProfile] = useState({
    name: 'Candidate',
    email: 'guest@local',
    targetRole: 'Full-Stack & AI Engineer',
    experienceLevel: 'Mid-Level (2-4 yrs)',
    authenticatedVia: 'Local Session',
  });

  // Hydrate candidate profile from auth context
  useEffect(() => {
    if (!profile) return;
    setCandidateProfile({
      name: profile.fullName,
      email: profile.email,
      targetRole: profile.targetRole,
      experienceLevel: profile.experienceLevel,
      authenticatedVia: isGuest
        ? 'Guest Session (local only)'
        : 'Supabase Session Active',
    });
  }, [profile, isGuest]);

  // Personas, Questions, Problems & Reports State (hydrated from localStorage + backend API/Supabase)
  const [personas, setPersonas] = useState<InterviewerPersona[]>(INTERVIEWER_PERSONAS);
  const [questionBank, setQuestionBank] = useState<QuestionBankItem[]>(SEED_QUESTION_BANK);
  const [codingProblems, setCodingProblems] = useState<CodingProblem[]>(SEED_CODING_PROBLEMS);
  const [selectedProblem, setSelectedProblem] = useState<CodingProblem>(SEED_CODING_PROBLEMS[0]);
  const [reports, setReports] = useState<InterviewReportRecord[]>(() => {
    try {
      const saved = window.localStorage.getItem('interviewx_reports_v1');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      /* ignore storage errors */
    }
    return INITIAL_REPORTS;
  });
  const [selectedReport, setSelectedReport] = useState<InterviewReportRecord>(() => reports[0] || INITIAL_REPORTS[0]);

  useEffect(() => {
    try {
      window.localStorage.setItem('interviewx_reports_v1', JSON.stringify(reports.slice(0, 40)));
    } catch {
      /* ignore storage errors */
    }
  }, [reports]);

  // Interview Setup Config
  const [selectedMode, setSelectedMode] = useState<InterviewMode>('Technical');
  const [selectedSubTopic, setSelectedSubTopic] = useState<string>('DBMS');
  const [selectedDifficulty, setSelectedDifficulty] = useState<DifficultyLevel>('Medium');
  const [selectedPersona, setSelectedPersona] = useState<InterviewerPersona>(
    INTERVIEWER_PERSONAS[1] // Kenji Sato (Strict Technical) default for Technical
  );

  // Custom VRM & Room GLB URLs (Loads interviewer.vrm directly into the room)
  const [customVrmUrl, setCustomVrmUrl] = useState<string | null>('/interviewer.vrm');
  const [customRoomGlbUrl, setCustomRoomGlbUrl] = useState<string | null>(null);
  const [modelStatusText, setModelStatusText] = useState<string>(
    'Waguri VRM Pipeline — interviewer.vrm active'
  );
  const [cameraPreset, setCameraPreset] = useState<'call' | 'desk' | 'closeup' | 'wide'>('call');
  const [zenHudCollapsed, setZenHudCollapsed] = useState(false);
  const [active3dRoomMode, setActive3dRoomMode] = useState<'ultragrid' | 'vrm-studio'>('vrm-studio');
  const [showVrmPip, setShowVrmPip] = useState<boolean>(true);
  const [showSelfViewPip, setShowSelfViewPip] = useState<boolean>(true);
  const [showCallCaptions, setShowCallCaptions] = useState<boolean>(true);
  const [selfCameraStream, setSelfCameraStream] = useState<MediaStream | null>(null);
  const [selfCameraError, setSelfCameraError] = useState<string | null>(null);
  const selfPipVideoRef = useRef<HTMLVideoElement | null>(null);
  const [callDurationSec, setCallDurationSec] = useState<number>(0);

  useEffect(() => {
    if (activePage !== 'live-room') return;
    const id = window.setInterval(() => {
      setCallDurationSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [activePage]);

  useEffect(() => {
    const vid = selfPipVideoRef.current;
    if (!vid) return;
    vid.srcObject = selfCameraStream;
    if (selfCameraStream) {
      vid.play().catch(() => {});
    }
  }, [selfCameraStream, showSelfViewPip, activePage]);

  const formatCallTime = (totalSec: number) => {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  // Configurable Performance Meter Weights (Default 40 / 25 / 20 / 15)
  const [weights, setWeights] = useState<PerformanceWeights>(() => {
    try {
      const saved = window.localStorage.getItem('interviewx_weights_v1');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (
          typeof parsed?.answerQuality === 'number' &&
          typeof parsed?.communication === 'number' &&
          typeof parsed?.technicalCorrectness === 'number' &&
          typeof parsed?.presentation === 'number'
        ) {
          return parsed;
        }
      }
    } catch {
      /* ignore */
    }
    return DEFAULT_WEIGHTS;
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('interviewx_weights_v1', JSON.stringify(weights));
    } catch {
      /* ignore */
    }
  }, [weights]);

  // Live Interview Session State
  const [sessionActive, setSessionActive] = useState<boolean>(true);
  const [interviewerState, setInterviewerState] = useState<InterviewerState>('Idle');
  const [moodTag, setMoodTag] = useState<MoodTag>('encouraging');
  const [gestureTag, setGestureTag] = useState<GestureTag>('none');
  const [gestureEventSeq, setGestureEventSeq] = useState<number>(0);

  const triggerInterviewerGesture = useCallback((gesture: GestureTag) => {
    setGestureTag(gesture);
    if (gesture !== 'none') {
      setGestureEventSeq((seq) => seq + 1);
      window.setTimeout(() => {
        setGestureTag((prev) => (prev === gesture ? 'none' : prev));
      }, 1500);
    }
  }, []);

  const handleVrmTouchReaction = useCallback(
    (reaction: TouchReactionType) => {
      if (reaction === 'headPat') {
        setMoodTag('relaxed');
        window.setTimeout(() => {
          setMoodTag((prev) => (prev === 'relaxed' ? selectedPersona.defaultMood : prev));
        }, 2400);
      } else if (reaction === 'shoulderTap') {
        setMoodTag('surprised');
        window.setTimeout(() => {
          setMoodTag((prev) => (prev === 'surprised' ? selectedPersona.defaultMood : prev));
        }, 1500);
      }
    },
    [selectedPersona.defaultMood]
  );
  const [currentQuestion, setCurrentQuestion] = useState<string>(
    SEED_QUESTION_BANK.find((q) => q.mode === 'Technical' && q.topic === 'DBMS')?.questionText ||
      SEED_QUESTION_BANK[0].questionText
  );
  const [interviewerSpokenBanner, setInterviewerSpokenBanner] = useState<string>(
    'Welcome to InterviewX AI. Let’s start with a database performance scenario: Suppose a PostgreSQL query filtering on status and created_at degrades from 8ms to 1.4 seconds at 20 million rows. How do you diagnose this and order a composite B-Tree index?'
  );
  const [candidateAnswerInput, setCandidateAnswerInput] = useState<string>('');
  const [answerStartTime, setAnswerStartTime] = useState<number>(() => Date.now());
  const [pauseTimestampsMs, setPauseTimestampsMs] = useState<number[]>([]);
  const lastKeystrokeRef = useRef<number>(Date.now());

  const [askedQuestions, setAskedQuestions] = useState<string[]>([currentQuestion]);
  const [sessionTurns, setSessionTurns] = useState<QABreakdownItem[]>([]);
  const [isSubmittingTurn, setIsSubmittingTurn] = useState<boolean>(false);

  // Live STT & Web Audio Lip-Sync State
  const [micListening, setMicListening] = useState<boolean>(false);
  const [lipSyncVolume, setLipSyncVolume] = useState<number>(0);
  const [lipSyncFreqData, setLipSyncFreqData] = useState<Uint8Array | undefined>(undefined);
  const speechRecRef = useRef<any>(null);
  const lastUiLipSyncUpdateRef = useRef<number>(0);

  // Gapless streaming Web Audio TTS player + barge-in controller
  const streamingPlayerRef = useRef<StreamingTtsPlayer | null>(null);
  const moodTagRef = useRef<MoodTag>(moodTag);
  moodTagRef.current = moodTag;

  // Waguri Idle Organic Emotion Cycling + Post-Speech Mood Settle-Back:
  // Moods act as genuine conversational reactions rather than frozen masks.
  useEffect(() => {
    if (interviewerState === 'Speaking' || interviewerState === 'Thinking' || isSubmittingTurn) {
      return;
    }

    const pool: MoodTag[] =
      selectedPersona.id === 'persona-waguri-hr'
        ? ['relaxed', 'happy', 'encouraging', 'curious', 'neutral']
        : selectedPersona.id === 'persona-kenji-tech'
        ? ['relaxed', 'encouraging', 'curious', 'neutral']
        : ['neutral', 'relaxed', 'encouraging', 'curious'];

    const settleTimer = window.setTimeout(() => {
      setMoodTag((prev) => {
        if (['surprised', 'excited', 'angry', 'sad', 'concerned'].includes(prev)) {
          return selectedPersona.defaultMood === 'serious' ? 'neutral' : 'relaxed';
        }
        return prev;
      });
    }, 8500);

    const cycleTimer = window.setInterval(() => {
      setMoodTag((prev) => {
        const candidates = pool.filter((m) => m !== prev);
        return candidates[Math.floor(Math.random() * candidates.length)] || 'relaxed';
      });
    }, 13500);

    return () => {
      window.clearTimeout(settleTimer);
      window.clearInterval(cycleTimer);
    };
  }, [interviewerState, isSubmittingTurn, selectedPersona.id, selectedPersona.defaultMood]);

  const browserFallbackSpeak = useCallback((chunk: SpeechChunk): Promise<void> => {
    return new Promise((resolve) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        resolve();
        return;
      }
      let settled = false;
      let timer = 0;
      let safetyTimer = 0;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) window.clearInterval(timer);
        if (safetyTimer) window.clearTimeout(safetyTimer);
        audioLipSyncBridge.reset();
        setLipSyncVolume(0);
        resolve();
      };

      try {
        const synth = window.speechSynthesis;
        synth.resume?.();
        const utter = new SpeechSynthesisUtterance(chunk.text);
        const targetLang = chunk.lang === 'hi' ? 'hi-IN' : 'en-IN';
        utter.lang = targetLang;
        const voices = synth.getVoices();
        const matched =
          voices.find((v) => v.lang.toLowerCase() === targetLang.toLowerCase()) ||
          voices.find((v) => v.lang.toLowerCase().startsWith(chunk.lang));
        if (matched) utter.voice = matched;

        // Subtle prosody modulation from Waguri mood engine
        const activeMood = moodTagRef.current;
        utter.rate =
          activeMood === 'excited'
            ? 1.12
            : activeMood === 'relaxed' || activeMood === 'sad' || activeMood === 'concerned'
            ? 0.94
            : 1.02;
        utter.pitch =
          activeMood === 'excited' || activeMood === 'surprised'
            ? 1.1
            : activeMood === 'sad' || activeMood === 'concerned' || activeMood === 'serious'
            ? 0.94
            : 1.02;

        // Single-vowel F1/F2 formant pairs in 256-bin space (fftSize=512, sampleRate=44100 -> 86.13 Hz/bin)
        const vowelPairs: ReadonlyArray<[number, number]> = [
          [9, 14],  // aa: ~800, 1200 Hz
          [6, 23],  // ee: ~500, 2000 Hz
          [6, 10],  // oh: ~500, 850 Hz
          [4, 27],  // ih: ~320, 2300 Hz
          [4, 10],  // ou: ~320, 900 Hz
        ];

        let syllableIndex = 0;
        let lastSyllableStep = -1;
        const t0 = Date.now();
        const mockFreq = new Uint8Array(256);

        const startMouthCadence = () => {
          if (timer) return;
          audioLipSyncBridge.setSpeaking(true);
          timer = window.setInterval(() => {
            const elapsed = Date.now() - t0;
            const step = Math.floor(elapsed / 210);
            if (step !== lastSyllableStep) {
              lastSyllableStep = step;
              syllableIndex = (syllableIndex + 1 + (step % 2)) % vowelPairs.length;
            }
            const syllablePhase = (elapsed % 210) / 210;
            const envelope = Math.sin(syllablePhase * Math.PI);
            const wordPause = Math.sin(elapsed * 0.0035) > 0.78 ? 0.08 : 1.0;
            const vol = Math.max(
              0,
              Math.min(0.88, envelope * wordPause * 0.72 + Math.random() * 0.05)
            );

            mockFreq.fill(0);
            const [f1Bin, f2Bin] = vowelPairs[syllableIndex];
            for (let b = -1; b <= 1; b++) {
              const idx1 = f1Bin + b;
              const idx2 = f2Bin + b;
              const falloff = b === 0 ? 1 : 0.65;
              if (idx1 > 0 && idx1 < mockFreq.length) {
                mockFreq[idx1] = Math.floor(vol * 235 * falloff);
              }
              if (idx2 > 0 && idx2 < mockFreq.length) {
                mockFreq[idx2] = Math.floor(vol * 195 * falloff);
              }
            }

            audioLipSyncBridge.setFrame(vol, mockFreq, true, 44100);
            const now = Date.now();
            if (now - lastUiLipSyncUpdateRef.current >= 80) {
              lastUiLipSyncUpdateRef.current = now;
              setLipSyncVolume(vol);
            }
          }, 32);
        };

        utter.onstart = startMouthCadence;
        utter.onend = finish;
        utter.onerror = finish;
        // Start mouth cadence immediately in case browser speechSynthesis delays onstart
        startMouthCadence();
        safetyTimer = window.setTimeout(
          finish,
          Math.max(4500, Math.min(25000, chunk.text.length * 140))
        );
        synth.speak(utter);
      } catch {
        finish();
      }
    });
  }, []);

  const getStreamingPlayer = useCallback((): StreamingTtsPlayer => {
    if (!streamingPlayerRef.current) {
      streamingPlayerRef.current = new StreamingTtsPlayer({
        prefetchAhead: 2,
        naturalPauseMs: 95,
        commaPauseMs: 70,
        bargeInFadeOutMs: 100,
        fillerDelayMs: 280,
        fillerCooldownMs: 28_000,
        fillerProbability: 0.3,
        fetchImpl: (input, init) =>
          typeof input === 'string' ? apiFetch(input, init) : fetch(input, init),
        onLipSyncVolume: (vol) => {
          const now = Date.now();
          if (vol === 0 || now - lastUiLipSyncUpdateRef.current >= 80) {
            lastUiLipSyncUpdateRef.current = now;
            setLipSyncVolume(vol);
          }
        },
        onLipSyncFreqData: (freqData, vol) => {
          const now = Date.now();
          if (vol === 0 || now - lastUiLipSyncUpdateRef.current >= 80) {
            lastUiLipSyncUpdateRef.current = now;
            setLipSyncVolume(vol);
            setLipSyncFreqData(freqData);
          }
        },
        onSpeakingStateChange: (speaking) => {
          setInterviewerState(speaking ? 'Speaking' : 'Listening');
          audioLipSyncBridge.setSpeaking(speaking);
          if (!speaking) {
            audioLipSyncBridge.reset();
          }
          const provider = streamingPlayerRef.current?.getTelemetry().lastProvider;
          if (provider) setTtsLastProviderUsed(provider);
        },
        onBrowserFallbackChunk: (chunk) => browserFallbackSpeak(chunk),
      });
    }
    return streamingPlayerRef.current;
  }, [browserFallbackSpeak]);

  const triggerBargeIn = useCallback(() => {
    audioLipSyncBridge.setSpeaking(false);
    audioLipSyncBridge.reset();
    const player = streamingPlayerRef.current;
    if (player) {
      player.bargeIn();
    } else if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setLipSyncVolume(0);
    setIsSubmittingTurn(false);
    setInterviewerState('Listening');
  }, []);

  // Webcam Consent (opt-in, persisted once granted) & Observable Presentation Metrics
  const [consentGranted, setConsentGranted] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('interviewx_cam_consent') === 'true';
    } catch {
      return false;
    }
  });
  const [cameraEnabled, setCameraEnabled] = useState<boolean>(true);
  const [profileSavedNotice, setProfileSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem('interviewx_cam_consent', String(consentGranted));
    } catch {
      /* ignore */
    }
  }, [consentGranted]);
  const [presentationMetrics, setPresentationMetrics] = useState<ObservablePresentationResult>({
    score: 88,
    faceStatus: 'Visible',
    gazeStatus: 'Aligned with Frame',
    headPositionStatus: 'Stable',
    shoulderStatus: 'Level',
    postureStatus: 'Grounded',
    gentleTips: ['Framing, eye-line alignment, and upper-body posture are steady and well-centered.'],
    disclaimer:
      'Observable presentation indicators only (framing, gaze direction, and posture alignment).',
  });

  // Live Performance Meter State (0-100 + Delta after each answer)
  const [categoryScores, setCategoryScores] = useState<CategoryScores>({
    answerQuality: 84,
    communication: 82,
    technicalCorrectness: 85,
    presentation: 88,
  });
  const [lastScoreDelta, setLastScoreDelta] = useState<number>(+4);
  const [latestCodingSubmission, setLatestCodingSubmission] =
    useState<InterviewReportRecord['codingSubmission']>(undefined);

  // Backend Status Telemetry (for Settings page only)
  const [backendStatus, setBackendStatus] = useState<any>(null);

  // Voice Picker (Bilingual EN + HI TTS presets; backend keys never leave server)
  interface TtsVoicePresetOption {
    id: string;
    label: string;
    gender: 'male' | 'female';
    description: string;
    previewVoices: { en: string; hi: string };
  }
  const [ttsVoicePresets, setTtsVoicePresets] = useState<TtsVoicePresetOption[]>([
    {
      id: 'arjun-in-male',
      label: 'Arjun — Male (Indian English + Hindi)',
      gender: 'male',
      description: 'Calm, articulate Indian male interviewer voice',
      previewVoices: {
        en: 'en-IN-Neural2-B / en-IN-PrabhatNeural',
        hi: 'hi-IN-Neural2-B / hi-IN-MadhurNeural',
      },
    },
  ]);
  const [selectedTtsVoicePreset, setSelectedTtsVoicePreset] = useState<string>(() => {
    try {
      return window.localStorage.getItem('interviewx_tts_voice_preset') || 'arjun-in-male';
    } catch {
      return 'arjun-in-male';
    }
  });
  const [ttsProviderOrder, setTtsProviderOrder] = useState<string[]>([
    'openrouter',
    'fishaudio',
    'google',
    'edge',
  ]);
  const [ttsLastProviderUsed, setTtsLastProviderUsed] = useState<string | null>(null);
  const [enableRareFillers, setEnableRareFillers] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('interviewx_tts_rare_fillers');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('interviewx_tts_rare_fillers', String(enableRareFillers));
    } catch {
      /* ignore storage errors */
    }
  }, [enableRareFillers]);

  useEffect(() => {
    (
      window as unknown as {
        __STREAMING_TTS_DEBUG__?: {
          getTelemetry: () => StreamingTtsTelemetry;
          bargeIn: () => void;
          isPlayingOrQueued: () => boolean;
        };
      }
    ).__STREAMING_TTS_DEBUG__ = {
      getTelemetry: () => getStreamingPlayer().getTelemetry(),
      bargeIn: () => triggerBargeIn(),
      isPlayingOrQueued: () => getStreamingPlayer().isPlayingOrQueued(),
    };
    return () => {
      streamingPlayerRef.current?.bargeIn();
    };
  }, [getStreamingPlayer, triggerBargeIn]);

  useEffect(() => {
    try {
      window.localStorage.setItem('interviewx_tts_voice_preset', selectedTtsVoicePreset);
    } catch {
      /* ignore storage errors */
    }
  }, [selectedTtsVoicePreset]);

  useEffect(() => {
    apiFetch('/api/personas')
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) setPersonas(data);
      })
      .catch(() => {});

    apiFetch('/api/questions')
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data?.questions) && data.questions.length > 0) {
          setQuestionBank(data.questions);
        }
        if (Array.isArray(data?.codingProblems) && data.codingProblems.length > 0) {
          setCodingProblems(data.codingProblems);
          setSelectedProblem((prev) =>
            data.codingProblems.find((p: CodingProblem) => p.id === prev.id) || data.codingProblems[0]
          );
        }
      })
      .catch(() => {});

    apiFetch('/api/status')
      .then((r) => r.json())
      .then((data) => setBackendStatus(data))
      .catch(() => {});

    apiFetch('/api/tts/voices')
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data?.presets) && data.presets.length > 0) {
          setTtsVoicePresets(data.presets);
        }
        if (Array.isArray(data?.providerOrder) && data.providerOrder.length > 0) {
          setTtsProviderOrder(data.providerOrder);
        }
      })
      .catch(() => {});
  }, []);

  // Hydrate persisted reports from backend/Supabase whenever auth session changes
  useEffect(() => {
    const headers: Record<string, string> = {};
    if (session?.access_token) {
      headers.Authorization = `Bearer ${session.access_token}`;
    }
    apiFetch('/api/reports', { headers })
      .then((r) => r.json())
      .then((remoteReports) => {
        if (!Array.isArray(remoteReports) || remoteReports.length === 0) return;
        setReports((local) => {
          const merged = [...remoteReports];
          for (const lr of local) {
            if (!merged.some((rr) => rr.id === lr.id)) {
              merged.push(lr);
            }
          }
          merged.sort(
            (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
          return merged;
        });
      })
      .catch(() => {});
  }, [session?.access_token]);

  // Live voice analytics computed from current candidate answer draft
  const elapsedAnswerSeconds = Math.max(
    4,
    Math.round((Date.now() - answerStartTime) / 1000)
  );
  const liveVoiceStats = analyzeVoiceTranscript(
    candidateAnswerInput,
    elapsedAnswerSeconds,
    pauseTimestampsMs
  );

  const performanceMeter = calculatePerformanceScore(
    {
      answerQuality: categoryScores.answerQuality,
      communication:
        candidateAnswerInput.trim().length > 15
          ? liveVoiceStats.communicationScore
          : categoryScores.communication,
      technicalCorrectness: categoryScores.technicalCorrectness,
      presentation: presentationMetrics.score,
    },
    weights
  );

  // Speak text: chunked, sanitized, bounded-prefetch gapless Web Audio playback
  // (also reused by replay/intro/Settings Voice Picker test).
  const speakInterviewerText = useCallback(
    async (
      textToSpeak: string,
      _personaToUse: InterviewerPersona,
      ttsOptions?: {
        sentences?: SpokenSentenceTag[];
        instructions?: string;
        voicePresetId?: string;
      }
    ) => {
      if (!textToSpeak.trim()) return;
      const player = getStreamingPlayer();
      player.beginTurnSession({
        voicePresetId: ttsOptions?.voicePresetId || selectedTtsVoicePreset,
        instructions: ttsOptions?.instructions,
        enableRareFillers: false,
      });
      player.markFirstTokenReceived(Date.now());

      if (ttsOptions?.sentences && ttsOptions.sentences.length > 0) {
        let idx = 0;
        for (const s of ttsOptions.sentences) {
          const { cleanText, moodHint, gestureHint } = extractTagsAndSanitizeForTts(s.text);
          if (!cleanText) continue;
          player.enqueueChunk(
            {
              index: idx++,
              text: cleanText,
              lang: s.lang || detectChunkLanguage(cleanText),
              endedWithComma: false,
              ...(moodHint ? { moodHint } : {}),
              ...(gestureHint ? { gestureHint } : {}),
            },
            s.instructions || ttsOptions?.instructions
          );
        }
      } else {
        const chunker = new StreamingTextChunker();
        const ready = [
          ...chunker.push(textToSpeak),
          ...chunker.flush(),
        ];
        for (const chunk of ready) {
          player.enqueueChunk(chunk, ttsOptions?.instructions);
        }
      }

      player.markStreamComplete();
    },
    [getStreamingPlayer, selectedTtsVoicePreset]
  );

  // Start / Launch a configured interview session
  const handleStartConfiguredInterview = (
    modeOverride?: InterviewMode,
    topicOverride?: string,
    difficultyOverride?: DifficultyLevel,
    questionOverride?: string,
    personaIdOverride?: string
  ) => {
    const modeToUse = modeOverride || selectedMode;
    const topicToUse = topicOverride || selectedSubTopic;
    const diffToUse = difficultyOverride || selectedDifficulty;
    const personaToUse =
      (personaIdOverride && personas.find((p) => p.id === personaIdOverride)) || selectedPersona;

    setSelectedMode(modeToUse);
    setSelectedSubTopic(topicToUse);
    setSelectedDifficulty(diffToUse);
    if (personaToUse.id !== selectedPersona.id) {
      setSelectedPersona(personaToUse);
    }

    const matchingQuestionText =
      questionOverride ||
      questionBank.find(
        (q) =>
          q.mode === modeToUse &&
          q.difficulty === diffToUse &&
          q.topic.toLowerCase().includes(topicToUse.toLowerCase())
      )?.questionText ||
      questionBank.find(
        (q) =>
          q.mode === modeToUse &&
          q.topic.toLowerCase().includes(topicToUse.toLowerCase())
      )?.questionText ||
      questionBank.find((q) => q.mode === modeToUse)?.questionText ||
      questionBank[0]?.questionText ||
      SEED_QUESTION_BANK[0].questionText;

    triggerBargeIn();
    setCurrentQuestion(matchingQuestionText);
    const intro = `Hello ${candidateProfile.name.split(' ')[0]}, I'm ${personaToUse.name} (${personaToUse.roleTitle}). Let's begin your ${diffToUse} ${modeToUse} interview on ${topicToUse}. ${matchingQuestionText}`;
    setInterviewerSpokenBanner(intro);
    setAskedQuestions([matchingQuestionText]);
    setSessionTurns([]);
    setCandidateAnswerInput('');
    setPauseTimestampsMs([]);
    setAnswerStartTime(Date.now());
    lastKeystrokeRef.current = Date.now();
    setCallDurationSec(0);
    setSessionActive(true);
    setMoodTag(personaToUse.defaultMood);
    go('live-room');
    speakInterviewerText(intro, personaToUse);
  };

  // Toggle Browser SpeechRecognition STT (supports barge-in when speaking)
  const handleToggleMicSTT = () => {
    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (micListening) {
      speechRecRef.current?.stop();
      setMicListening(false);
      return;
    }

    // Immediate barge-in when the user clicks to speak during interviewer output
    triggerBargeIn();

    if (!SpeechRec) {
      // Populate a realistic spoken technical response sample if browser lacks SpeechRecognition
      if (!candidateAnswerInput.trim()) {
        setCandidateAnswerInput(
          'First I run EXPLAIN (ANALYZE, BUFFERS) to inspect whether PostgreSQL is performing a sequential scan or reading excessive heap pages. For the composite B-Tree index, I put the equality column status first and the range column created_at second so the index range scan remains contiguous in O(log N) time.'
        );
      }
      return;
    }

    try {
      const rec = new SpeechRec();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      speechRecRef.current = rec;
      setMicListening(true);
      setInterviewerState('Listening');

      rec.onspeechstart = () => {
        if (getStreamingPlayer().isPlayingOrQueued()) {
          triggerBargeIn();
        }
      };

      rec.onresult = (evt: any) => {
        let finalChunk = '';
        let hasAnySpeech = false;
        for (let i = evt.resultIndex; i < evt.results.length; i++) {
          const transcript = evt.results[i]?.[0]?.transcript || '';
          if (transcript.trim()) hasAnySpeech = true;
          if (evt.results[i].isFinal) {
            finalChunk += transcript + ' ';
          }
        }
        if (hasAnySpeech && getStreamingPlayer().isPlayingOrQueued()) {
          triggerBargeIn();
        }
        if (finalChunk) {
          const now = Date.now();
          const gap = now - lastKeystrokeRef.current;
          if (gap >= 2500) {
            setPauseTimestampsMs((prev) => [...prev, gap]);
          }
          lastKeystrokeRef.current = now;
          setCandidateAnswerInput((prev) => `${prev} ${finalChunk}`.trim());
        }
      };

      rec.onend = () => setMicListening(false);
      rec.onerror = () => setMicListening(false);
      rec.start();
    } catch {
      setMicListening(false);
    }
  };

  // Submit Candidate Answer -> stream LLM tokens -> chunk & prefetch TTS -> gapless playback
  const handleSubmitCandidateAnswer = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = candidateAnswerInput.trim();
    if (!trimmed || isSubmittingTurn) return;

    setIsSubmittingTurn(true);
    setInterviewerState('Thinking');
    const immediateUserMood = detectConversationalMood({
      userText: trimmed,
      defaultMood: 'thinking',
    });
    setMoodTag(
      ['concerned', 'excited', 'surprised', 'curious', 'playful'].includes(immediateUserMood)
        ? immediateUserMood
        : 'thinking'
    );

    const durationSec = Math.max(8, Math.round((Date.now() - answerStartTime) / 1000));
    const voiceStats = analyzeVoiceTranscript(trimmed, durationSec, pauseTimestampsMs);
    const player = getStreamingPlayer();
    const abortController = player.beginTurnSession({
      voicePresetId: selectedTtsVoicePreset,
      enableRareFillers,
      langHint: detectChunkLanguage(trimmed),
    });

    try {
      const weakTopics = reports
        .filter((r) => r.overallScore < 80)
        .map((r) => r.subTopic);

      const payload = {
        mode: selectedMode,
        subTopic: selectedSubTopic,
        difficulty: selectedDifficulty,
        personaId: selectedPersona.id,
        currentQuestion,
        candidateAnswer: trimmed,
        askedQuestions,
        weakTopics,
      };

      let turnData: any = null;
      let streamedRawText = '';
      let enqueuedChunksCount = 0;
      const chunker = new StreamingTextChunker({
        minFirstChunkWordsForComma: 4,
        maxFirstChunkWordsWithoutPunctuation: 14,
      });
      let appliedHintMood = false;
      let appliedHintGesture = false;

      const resp = await apiFetch('/api/interview/turn/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: abortController.signal,
      });

      if (resp.ok && resp.body) {
        await consumeSseTurnStream(
          resp.body,
          {
            onToken: (delta) => {
              player.markFirstTokenReceived(Date.now());
              streamedRawText += delta;

              const liveSanitized = extractTagsAndSanitizeForTts(streamedRawText);
              if (liveSanitized.cleanText) {
                setInterviewerSpokenBanner(liveSanitized.cleanText);
              }
              if (!appliedHintMood && liveSanitized.moodHint) {
                appliedHintMood = true;
                setMoodTag(liveSanitized.moodHint);
              }
              if (!appliedHintGesture && liveSanitized.gestureHint) {
                appliedHintGesture = true;
                triggerInterviewerGesture(liveSanitized.gestureHint);
              }

              const readyChunks = chunker.push(delta);
              for (const chunk of readyChunks) {
                if (chunk.moodHint) setMoodTag(chunk.moodHint);
                if (chunk.gestureHint) triggerInterviewerGesture(chunk.gestureHint);
                player.enqueueChunk(chunk);
                enqueuedChunksCount++;
              }
            },
            onMeta: (meta) => {
              turnData = meta;
            },
          },
          abortController.signal
        );

        const trailingChunks = chunker.flush();
        for (const chunk of trailingChunks) {
          player.enqueueChunk(chunk);
          enqueuedChunksCount++;
        }
        // Guarantee interviewer speaks even if stream terminated with fallback meta only
        if (enqueuedChunksCount === 0 && turnData?.spoken_reply) {
          const fallbackChunker = new StreamingTextChunker();
          for (const c of [...fallbackChunker.push(turnData.spoken_reply), ...fallbackChunker.flush()]) {
            player.enqueueChunk(c);
          }
        }
        player.markStreamComplete();
      } else {
        // Fallback if SSE unavailable
        const jsonResp = await apiFetch('/api/interview/turn', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: abortController.signal,
        });
        turnData = await jsonResp.json();
        player.markFirstTokenReceived(Date.now());
        for (const chunk of [...chunker.push(turnData.spoken_reply || ''), ...chunker.flush()]) {
          player.enqueueChunk(chunk);
        }
        player.markStreamComplete();
      }

      if (abortController.signal.aborted) return;

      if (!turnData) {
        const cleanFallback = extractTagsAndSanitizeForTts(streamedRawText).cleanText || currentQuestion;
        turnData = {
          spoken_reply: cleanFallback,
          follow_up_question: currentQuestion,
          mood_tag: 'encouraging',
          gesture_tag: 'nod',
          score_for_answer: 76,
          technical_score: 76,
          difficulty_next: selectedDifficulty,
          topic: selectedSubTopic,
          strengths: ['Clear communication flow'],
          improvements: ['Include concrete quantitative trade-offs'],
        };
      }

      const prevTotal = calculatePerformanceScore(categoryScores, weights).totalScore;
      const updatedCategories: CategoryScores = {
        answerQuality: Math.round(
          categoryScores.answerQuality * 0.4 + turnData.score_for_answer * 0.6
        ),
        communication: Math.round(
          categoryScores.communication * 0.4 + voiceStats.communicationScore * 0.6
        ),
        technicalCorrectness: Math.round(
          categoryScores.technicalCorrectness * 0.4 + turnData.technical_score * 0.6
        ),
        presentation: presentationMetrics.score,
      };
      const newTotal = calculatePerformanceScore(updatedCategories, weights).totalScore;
      setCategoryScores(updatedCategories);
      setLastScoreDelta(newTotal - prevTotal);

      const newTurnRecord: QABreakdownItem = {
        id: `qa-${Date.now()}`,
        questionNumber: sessionTurns.length + 1,
        topic: turnData.topic || selectedSubTopic,
        difficulty: selectedDifficulty,
        questionText: currentQuestion,
        candidateAnswer: trimmed,
        interviewerFeedback: turnData.spoken_reply,
        score: turnData.score_for_answer,
        technicalScore: turnData.technical_score,
        wpm: voiceStats.wpm,
        fillerCount: voiceStats.fillerCount,
        fillerBreakdown: voiceStats.fillerWordsFound,
        longPauses: voiceStats.longPausesCount,
        durationSeconds: durationSec,
        moodTag: turnData.mood_tag,
        gestureTag: turnData.gesture_tag,
        strengths: turnData.strengths || ['Structured technical explanation'],
        improvements: turnData.improvements || ['Quantify edge-case complexity bounds'],
      };

      setSessionTurns((prev) => [...prev, newTurnRecord]);
      setSelectedDifficulty(turnData.difficulty_next || selectedDifficulty);
      setMoodTag(turnData.mood_tag || 'encouraging');
      triggerInterviewerGesture(turnData.gesture_tag || 'nod');
      setCurrentQuestion(turnData.follow_up_question);
      setInterviewerSpokenBanner(turnData.spoken_reply);
      setAskedQuestions((prev) => [...prev, turnData.follow_up_question]);
      setCandidateAnswerInput('');
      setPauseTimestampsMs([]);
      setAnswerStartTime(Date.now());
      lastKeystrokeRef.current = Date.now();
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.error('Turn submission error:', err);
        setInterviewerState('Listening');
      }
    } finally {
      setIsSubmittingTurn(false);
    }
  };

  // End Interview & Generate Full Report
  const handleFinishAndGenerateReport = async () => {
    try {
      speechRecRef.current?.stop();
    } catch {
      /* ignore */
    }
    setMicListening(false);
    triggerBargeIn();

    const turnsToInclude: QABreakdownItem[] =
      sessionTurns.length > 0
        ? sessionTurns
        : [
            {
              id: `qa-${Date.now()}`,
              questionNumber: 1,
              topic: selectedSubTopic,
              difficulty: selectedDifficulty,
              questionText: currentQuestion,
              candidateAnswer:
                candidateAnswerInput.trim() ||
                'Explained composite B-Tree index column selectivity (equality before range predicate) and inspected buffer hits with EXPLAIN ANALYZE.',
              interviewerFeedback:
                'Solid grasp of B-Tree index prefix selectivity and query plan diagnostics.',
              score: categoryScores.answerQuality,
              technicalScore: categoryScores.technicalCorrectness,
              wpm: liveVoiceStats.wpm || 134,
              fillerCount: liveVoiceStats.fillerCount,
              fillerBreakdown: liveVoiceStats.fillerWordsFound,
              longPauses: liveVoiceStats.longPausesCount,
              durationSeconds: liveVoiceStats.durationSeconds || 75,
              moodTag: 'encouraging',
              gestureTag: 'nod',
              strengths: ['Clear diagnostic workflow', 'Accurate complexity trade-offs'],
              improvements: ['Expand on concurrent write amplification under high index count'],
            },
          ];

    const avgWpm = Math.round(
      turnsToInclude.reduce((acc, t) => acc + t.wpm, 0) / turnsToInclude.length
    );
    const totalFillers = turnsToInclude.reduce((acc, t) => acc + t.fillerCount, 0);
    const totalDuration = turnsToInclude.reduce((acc, t) => acc + t.durationSeconds, 0);
    const aggregatedFillers: Record<string, number> = {};
    let totalLongPauses = 0;
    for (const t of turnsToInclude) {
      if (t.fillerBreakdown) {
        for (const [word, count] of Object.entries(t.fillerBreakdown)) {
          aggregatedFillers[word] = (aggregatedFillers[word] || 0) + count;
        }
      }
      totalLongPauses += t.longPauses || 0;
    }

    const sortedByScore = [...turnsToInclude].sort((a, b) => b.score - a.score);
    const strongest = sortedByScore[0];
    const weakest = sortedByScore[sortedByScore.length - 1];

    const overall = calculatePerformanceScore(categoryScores, weights).totalScore;

    const newReport: InterviewReportRecord = {
      id: `rep-${Date.now()}`,
      sessionId: `sess-${Date.now()}`,
      createdAt: new Date().toISOString(),
      mode: selectedMode,
      subTopic: selectedSubTopic,
      difficulty: selectedDifficulty,
      personaId: selectedPersona.id,
      personaName: selectedPersona.name,
      overallScore: overall,
      categoryScores: { ...categoryScores },
      voiceSummary: {
        avgWpm: avgWpm || 132,
        totalFillers,
        fillerBreakdown:
          Object.keys(aggregatedFillers).length > 0
            ? aggregatedFillers
            : liveVoiceStats.fillerWordsFound,
        longPauses:
          totalLongPauses || pauseTimestampsMs.filter((p) => p >= 2500).length,
        totalDurationSeconds: totalDuration,
        speakingConsistency: liveVoiceStats.speakingConsistency || 88,
      },
      presentationSummary: {
        faceVisibilityPct: presentationMetrics.faceStatus === 'Visible' ? 98 : 50,
        gazeAlignmentPct: presentationMetrics.gazeStatus === 'Aligned with Frame' ? 88 : 68,
        postureStabilityPct: presentationMetrics.postureStatus === 'Grounded' ? 90 : 70,
        shoulderAlignmentPct: presentationMetrics.shoulderStatus === 'Level' ? 91 : 72,
        gentleObservations: presentationMetrics.gentleTips,
      },
      codingSubmission: latestCodingSubmission,
      strongestAnswerSummary: `${strongest.topic} (${strongest.score}/100): ${strongest.strengths.join(', ')}.`,
      weakestAnswerSummary: `${weakest.topic} (${weakest.score}/100): ${weakest.improvements.join(', ')}.`,
      actionableImprovements: Array.from(
        new Set(turnsToInclude.flatMap((t) => t.improvements))
      ).slice(0, 4),
      qaBreakdown: turnsToInclude,
    };

    try {
      await apiFetch('/api/reports', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify({
          ...newReport,
          userId: profile?.id || null,
          userEmail: candidateProfile.email,
          userName: candidateProfile.name,
        }),
      });
    } catch {
      // ignore offline error, local state updates immediately
    }

    setReports((prev) => [newReport, ...prev]);
    setSelectedReport(newReport);
    setSessionActive(false);
    go('reports');
  };

  // Custom VRM / GLB local file upload handlers (revoking old blob URLs cleanly)
  const handleVrmFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (customVrmUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(customVrmUrl);
    }
    const objectUrl = URL.createObjectURL(file);
    setCustomVrmUrl(objectUrl);
  };

  const handleRoomGlbUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (customRoomGlbUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(customRoomGlbUrl);
    }
    const objectUrl = URL.createObjectURL(file);
    setCustomRoomGlbUrl(objectUrl);
  };

  const handleResetVrmAssets = () => {
    if (customVrmUrl?.startsWith('blob:')) URL.revokeObjectURL(customVrmUrl);
    if (customRoomGlbUrl?.startsWith('blob:')) URL.revokeObjectURL(customRoomGlbUrl);
    setCustomVrmUrl('/interviewer.vrm');
    setCustomRoomGlbUrl(null);
    setModelStatusText('Waguri VRM Pipeline — interviewer.vrm active');
  };

  // Aggregate Dashboard Metrics
  const totalInterviewsCount = reports.length;
  const avgOverallScore = Math.round(
    reports.reduce((acc, r) => acc + r.overallScore, 0) / Math.max(1, reports.length)
  );
  const avgTechScore = Math.round(
    reports.reduce((acc, r) => acc + r.categoryScores.technicalCorrectness, 0) /
      Math.max(1, reports.length)
  );
  const avgCommScore = Math.round(
    reports.reduce((acc, r) => acc + r.categoryScores.communication, 0) /
      Math.max(1, reports.length)
  );

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#363636] flex flex-col font-sans selection:bg-[#4079DA]/20 selection:text-[#152A4C]">
      {/* Light Clean Top Header (CodeChef White & Blue System) */}
      <header className="sticky top-0 z-40 flex items-center justify-between gap-4 sm:gap-6 px-4 sm:px-8 py-3 bg-white/95 backdrop-blur-md border-b border-slate-200/80 shadow-[0_2px_12px_-2px_rgba(0,0,0,0.03)] no-print">
        {/* Zone 1: Brand Title Wordmark with CodeChef Blue Badge */}
        <div className="flex items-center gap-3 shrink-0">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-[#4079DA] to-[#5E93E6] flex items-center justify-center text-white font-black text-xs shadow-md shadow-blue-500/20">
            iX
          </div>
          <a
            href="#dashboard"
            onClick={(e) => {
              e.preventDefault();
              go('dashboard');
            }}
            className="text-lg font-bold tracking-tight text-[#152A4C] whitespace-nowrap"
          >
            InterviewX AI
          </a>
        </div>

        {/* Zone 2: Navigation Links with Soft Segmented Capsule Design */}
        <nav
          aria-label="Primary Navigation"
          className="hidden md:flex items-center gap-1 text-xs font-medium text-slate-600 bg-slate-100/80 p-1 rounded-full border border-slate-200/60"
        >
          <a
            href="#dashboard"
            onClick={(e) => {
              e.preventDefault();
              go('dashboard');
            }}
            className={`px-3.5 py-1.5 rounded-full transition-all whitespace-nowrap ${
              activePage === 'dashboard'
                ? 'bg-[#4079DA] text-white shadow-xs font-bold'
                : 'hover:text-[#152A4C] hover:bg-slate-200/60'
            }`}
          >
            Dashboard
          </a>
          <a
            href="#setup"
            onClick={(e) => {
              e.preventDefault();
              go('setup');
            }}
            className={`px-3.5 py-1.5 rounded-full transition-all whitespace-nowrap ${
              activePage === 'setup'
                ? 'bg-[#4079DA] text-white shadow-xs font-bold'
                : 'hover:text-[#152A4C] hover:bg-slate-200/60'
            }`}
          >
            Interview Setup
          </a>
          <a
            href="#live-room"
            onClick={(e) => {
              e.preventDefault();
              go('live-room');
            }}
            className={`px-3.5 py-1.5 rounded-full transition-all whitespace-nowrap ${
              activePage === 'live-room'
                ? 'bg-[#4079DA] text-white shadow-xs font-bold'
                : 'hover:text-[#152A4C] hover:bg-slate-200/60'
            }`}
          >
            Live 3D Room
          </a>
          <a
            href="#coding"
            onClick={(e) => {
              e.preventDefault();
              go('coding');
            }}
            className={`px-3.5 py-1.5 rounded-full transition-all whitespace-nowrap ${
              activePage === 'coding'
                ? 'bg-[#4079DA] text-white shadow-xs font-bold'
                : 'hover:text-[#152A4C] hover:bg-slate-200/60'
            }`}
          >
            Coding IDE
          </a>
          <a
            href="#reports"
            onClick={(e) => {
              e.preventDefault();
              go('reports');
            }}
            className={`px-3.5 py-1.5 rounded-full transition-all whitespace-nowrap ${
              activePage === 'reports'
                ? 'bg-[#4079DA] text-white shadow-xs font-bold'
                : 'hover:text-[#152A4C] hover:bg-slate-200/60'
            }`}
          >
            Reports &amp; History
          </a>
          <a
            href="#profile"
            onClick={(e) => {
              e.preventDefault();
              go('profile');
            }}
            className={`px-3.5 py-1.5 rounded-full transition-all whitespace-nowrap flex items-center gap-1.5 ${
              activePage === 'profile'
                ? 'bg-[#4079DA] text-white shadow-xs font-bold'
                : 'hover:text-[#152A4C] hover:bg-slate-200/60 text-slate-700'
            }`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
            <span>Account &amp; Streak</span>
          </a>
        </nav>

        {/* Zone 3: Primary Action + Auth Identity */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          {activePage === 'live-room' ? (
            <button
              type="button"
              onClick={handleFinishAndGenerateReport}
              className="px-3.5 sm:px-4 py-2 text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white rounded-full transition-colors whitespace-nowrap shadow-xs"
            >
              End &amp; Generate Report
            </button>
          ) : (
            <button
              type="button"
              onClick={() => go('live-room')}
              className="px-3 sm:px-4 py-2 text-xs font-semibold bg-[#4079DA] hover:bg-[#3164BC] text-white rounded-full transition-all shadow-xs flex items-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span className="hidden sm:inline">Enter Live 3D Interview</span>
              <span className="sm:hidden">Live 3D</span>
            </button>
          )}

          <div
            onClick={() => go('profile')}
            className="flex items-center gap-2 bg-slate-50 pl-1.5 pr-2.5 sm:pr-3.5 py-1.5 rounded-full border border-slate-200/80 cursor-pointer hover:border-[#4079DA]/40 hover:bg-slate-100/70 transition-all shadow-2xs"
            title="View Account &amp; Practice Streak"
          >
            <div className="w-7 h-7 rounded-full bg-[#152A4C] flex items-center justify-center text-white text-[11px] font-bold">
              {candidateProfile.name.slice(0, 2).toUpperCase()}
            </div>
            <div className="text-left leading-tight hidden lg:block">
              <div className="text-xs font-bold text-[#152A4C] max-w-[120px] truncate">
                {candidateProfile.name}
              </div>
              <div className="text-[10px] text-slate-500">
                {isGuest ? 'Guest' : 'Verified'}
              </div>
            </div>
            <button
              type="button"
              title="Sign out"
              onClick={async (e) => {
                e.stopPropagation();
                await signOut();
                navigate('/login');
              }}
              className="p-1 rounded-full text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors ml-0.5 sm:ml-1"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Mobile & Tablet Responsive Horizontal Navigation Pills */}
      <div className="md:hidden flex items-center gap-1.5 px-3 py-2 bg-white border-b border-slate-200/80 overflow-x-auto no-scrollbar scroll-smooth">
        {[
          { id: 'dashboard', label: 'Dashboard' },
          { id: 'setup', label: 'Setup' },
          { id: 'live-room', label: 'Live 3D Room' },
          { id: 'coding', label: 'Coding IDE' },
          { id: 'reports', label: 'Reports' },
          { id: 'profile', label: 'Account & Streak', hasBadge: true },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => go(item.id as AppPage)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all shrink-0 flex items-center gap-1.5 ${
              activePage === item.id
                ? 'bg-[#4079DA] text-white shadow-xs'
                : 'bg-slate-100 text-[#152A4C] hover:bg-slate-200'
            }`}
          >
            {item.hasBadge && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
            )}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {/* Secondary Workspace Bar */}
      <div className="bg-[#EBF1FD]/70 border-b border-blue-200/70 px-4 sm:px-8 py-2 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-4 text-xs text-slate-600 no-print">
        <div className="flex items-center gap-2 sm:gap-3 overflow-x-auto text-[11px] sm:text-xs">
          <span>Candidate: <strong className="text-[#152A4C]">{candidateProfile.name}</strong></span>
          <span aria-hidden="true" className="text-slate-300">&bull;</span>
          <span>Active Persona: <strong className="text-[#4079DA]">{selectedPersona.name} ({selectedPersona.personalityType})</strong></span>
          <span aria-hidden="true" className="text-slate-300 hidden sm:inline">&bull;</span>
          <span className="hidden sm:inline">Track: <strong className="text-[#152A4C]">{selectedMode} / {selectedSubTopic} ({selectedDifficulty})</strong></span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => go('ai-coach')}
            className={`px-3 py-1 rounded-full text-xs font-semibold transition-all ${
              activePage === 'ai-coach'
                ? 'bg-[#4079DA] text-white shadow-xs'
                : 'bg-white text-[#152A4C] border border-slate-200 hover:bg-slate-50'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5 inline mr-1 text-amber-500" />
            AI Prep Lab
          </button>
          <button
            type="button"
            onClick={() => go('settings')}
            className={`px-3 py-1 rounded-full text-xs font-semibold transition-all ${
              activePage === 'settings'
                ? 'bg-[#4079DA] text-white shadow-xs'
                : 'bg-white text-[#152A4C] border border-slate-200 hover:bg-slate-50'
            }`}
          >
            <Sliders className="w-3.5 h-3.5 inline mr-1 text-[#4079DA]" />
            Config &amp; VRM
          </button>
        </div>
      </div>

      {/* MAIN VIEWPORT CONTENT */}
      <main className="flex-1 w-full max-w-[1480px] mx-auto px-3 sm:px-6 py-4 sm:py-6">
        {/* =================================================================
            PAGE 1: DASHBOARD (Hero + KPIs + Trend Chart + Weak Topics + History)
        ================================================================= */}
        {activePage === 'dashboard' && (
          <DashboardView
            go={go}
            candidateName={candidateProfile.name}
            totalInterviewsCount={totalInterviewsCount}
            avgOverallScore={avgOverallScore}
            avgTechScore={avgTechScore}
            avgCommScore={avgCommScore}
            reports={reports}
            personas={personas}
            onLaunchLive={() => {
              if (!sessionActive) {
                handleStartConfiguredInterview();
              } else {
                go('live-room');
              }
            }}
            onLaunchPresetRound={(mode, topic, difficulty, personaId) =>
              handleStartConfiguredInterview(mode, topic, difficulty, undefined, personaId)
            }
          />
        )}

        {/* =================================================================
            PAGE 2: INTERVIEW SETUP (Mode, Topic, Difficulty, Persona, VRM)
        ================================================================= */}
        {activePage === 'setup' && (
          <div className="max-w-5xl mx-auto space-y-6">
            <div className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-3xl p-6 sm:p-8 space-y-6 text-slate-800">
              <div className="border-b border-slate-100 pb-4">
                <h1 className="text-xl font-bold text-[#152A4C] tracking-tight">
                  Configure Your 3D AI Interview Session
                </h1>
                <p className="text-xs text-slate-500 mt-1">
                  Select your interview mode, sub-topic, starting difficulty, and 3D interviewer
                  persona. Difficulty adapts dynamically after every answer.
                </p>
              </div>

              {/* 1. Mode Selection */}
              <div className="space-y-2.5">
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  01. Select Interview Track
                </h2>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                  {(
                    [
                      {
                        mode: 'Technical' as InterviewMode,
                        title: 'Technical Core & Systems',
                        desc: 'OOP, DBMS, OS, Computer Networks, Software Engineering & Project Deep-Dives.',
                      },
                      {
                        mode: 'DSA' as InterviewMode,
                        title: 'DSA & Live Coding Round',
                        desc: 'Arrays, Strings, Linked Lists, Stacks/Queues, Trees, Graphs, Sorting & DP.',
                      },
                      {
                        mode: 'HR' as InterviewMode,
                        title: 'Behavioral & Executive HR',
                        desc: 'STAR framework leadership, conflict resolution, ownership & incident postmortems.',
                      },
                    ] as const
                  ).map((item) => {
                    const active = selectedMode === item.mode;
                    return (
                      <button
                        key={item.mode}
                        type="button"
                        onClick={() => {
                          setSelectedMode(item.mode);
                          setSelectedSubTopic(SUBTOPICS_BY_MODE[item.mode][0]);
                        }}
                        className={`text-left p-4.5 rounded-2xl border transition-all ${
                          active
                            ? 'bg-[#EBF1FD] border-[#4079DA] text-[#152A4C] shadow-xs ring-1 ring-[#4079DA]/30'
                            : 'bg-slate-50 border-slate-200/80 text-slate-700 hover:border-slate-300 hover:bg-slate-100/50'
                        }`}
                      >
                        <div className="text-sm font-bold text-[#152A4C]">{item.title}</div>
                        <p className="text-xs text-slate-600 mt-1 leading-relaxed">{item.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Sub-Topic & Starting Difficulty */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div className="space-y-2">
                  <label
                    htmlFor="setup-subtopic"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-500"
                  >
                    02. Primary Focus Topic
                  </label>
                  <select
                    id="setup-subtopic"
                    value={selectedSubTopic}
                    onChange={(e) => setSelectedSubTopic(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200/90 rounded-xl px-3.5 py-2.5 text-sm text-[#152A4C] focus:outline-none focus:border-[#4079DA]"
                  >
                    {SUBTOPICS_BY_MODE[selectedMode].map((topic) => (
                      <option key={topic} value={topic}>
                        {topic}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-bold uppercase tracking-wider text-slate-500">
                    03. Initial Difficulty Level (Adapts per Turn)
                  </span>
                  <div className="grid grid-cols-3 gap-2.5">
                    {(['Easy', 'Medium', 'Hard'] as DifficultyLevel[]).map((diff) => (
                      <button
                        key={diff}
                        type="button"
                        onClick={() => setSelectedDifficulty(diff)}
                        className={`py-2.5 text-xs font-bold rounded-xl border transition-all ${
                          selectedDifficulty === diff
                            ? 'bg-[#4079DA] border-[#4079DA] text-white shadow-xs'
                            : 'bg-slate-50 border-slate-200/90 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {diff}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* 3. Interviewer Persona Selector */}
              <div className="space-y-2.5">
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  04. Select 3D Interviewer Persona (Changes System Prompt, Voice &amp; VRM Mood)
                </h2>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                  {personas.map((p) => {
                    const active = selectedPersona.id === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setSelectedPersona(p)}
                        className={`text-left p-4.5 rounded-2xl border transition-all space-y-2 ${
                          active
                            ? 'bg-[#EBF1FD] border-[#4079DA] text-[#152A4C] shadow-xs ring-1 ring-[#4079DA]/30'
                            : 'bg-slate-50 border-slate-200/80 text-slate-700 hover:border-slate-300 hover:bg-slate-100/50'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-bold text-[#152A4C]">{p.name}</span>
                          <span className="text-[11px] font-semibold text-[#4079DA] bg-white px-2 py-0.5 rounded-full border border-blue-200">
                            {p.personalityType}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500 font-medium">{p.roleTitle}</div>
                        <p className="text-xs text-slate-600 leading-relaxed">{p.description}</p>
                        <div className="text-[11px] font-mono text-slate-400 pt-1">
                          Voice: {p.edgeTtsVoice} / {p.voiceName}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 4. 3D Interview Studio Environment Selection */}
              <div>
                <label className="block text-xs font-bold text-[#152A4C] uppercase tracking-wider mb-2.5">
                  3D Interview Studio Environment
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setActive3dRoomMode('vrm-studio')}
                    className={`p-3.5 rounded-2xl border text-left transition-all ${
                      active3dRoomMode === 'vrm-studio'
                        ? 'border-[#4079DA] bg-blue-50/50 shadow-sm ring-2 ring-blue-400/20'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
                        <span className="text-xs font-bold text-[#152A4C]">
                          1-on-1 Video Call Studio (VRM)
                        </span>
                      </div>
                      <span className="text-[10px] font-bold text-blue-600 bg-blue-100 px-2 py-0.5 rounded-md">
                        Live Call View
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 leading-normal">
                      Face-to-face home-office video call framing with eye contact, live audio visualizer, captions, and your self-view PiP tile.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setActive3dRoomMode('ultragrid')}
                    className={`p-3.5 rounded-2xl border text-left transition-all ${
                      active3dRoomMode === 'ultragrid'
                        ? 'border-orange-500 bg-orange-50/50 shadow-sm ring-2 ring-orange-400/20'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full bg-orange-500" />
                        <span className="text-xs font-bold text-[#152A4C]">
                          ULTRAGRID Copenhagen Studio
                        </span>
                      </div>
                      <span className="text-[10px] font-bold text-orange-600 bg-orange-100 px-2 py-0.5 rounded-md">
                        3D Room
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 leading-normal">
                      Full isometric developer room with workstation, sound lounge, bookshelves, guitar, and floating avatar PiP.
                    </p>
                  </button>
                </div>
              </div>

              {/* 5. Custom VRM & Room GLB Upload */}
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-bold text-[#152A4C]">
                    Waguri VRM &amp; Interview Room GLB Pipeline
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">{modelStatusText}</div>
                </div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <label className="px-3.5 py-2 bg-white hover:bg-slate-100 text-[#152A4C] border border-slate-200/80 text-xs font-semibold rounded-xl cursor-pointer transition-colors shadow-2xs whitespace-nowrap shrink-0">
                    <Upload className="w-3.5 h-3.5 inline mr-1.5 text-[#4079DA]" />
                    Load Custom .VRM
                    <input
                      type="file"
                      accept=".vrm"
                      onChange={handleVrmFileUpload}
                      className="hidden"
                    />
                  </label>
                  <label className="px-3.5 py-2 bg-white hover:bg-slate-100 text-[#152A4C] border border-slate-200/80 text-xs font-semibold rounded-xl cursor-pointer transition-colors shadow-2xs whitespace-nowrap shrink-0">
                    <Upload className="w-3.5 h-3.5 inline mr-1.5 text-[#4079DA]" />
                    Load Room .GLB
                    <input
                      type="file"
                      accept=".glb,.gltf"
                      onChange={handleRoomGlbUpload}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => handleStartConfiguredInterview()}
                  className="px-6 py-2.5 text-sm font-bold bg-[#4079DA] hover:bg-[#3164BC] text-white rounded-full transition-all shadow-md shadow-blue-500/20 whitespace-nowrap shrink-0 flex items-center gap-2"
                >
                  <Play className="w-4 h-4 fill-current" />
                  <span>Start Live 3D Interview Session</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* =================================================================
            PAGE 3: LIVE 3D INTERVIEW ROOM
        ================================================================= */}
        {activePage === 'live-room' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Main 3D Interviewer Viewport + Question Banner + Answer Composer */}
            <div
              className={`${
                zenHudCollapsed ? 'lg:col-span-12' : 'lg:col-span-8'
              } space-y-4 transition-all`}
            >
              {/* 3D Video Call Viewport */}
              <div
                className={`relative h-[430px] sm:h-[500px] md:h-[540px] rounded-2xl overflow-hidden bg-[#0b1120] transition-all ${
                  interviewerState === 'Speaking' || lipSyncVolume > 0.05
                    ? 'border-2 border-emerald-400/75 ring-2 ring-emerald-400/25 shadow-[0_12px_36px_-10px_rgba(16,185,129,0.45)]'
                    : 'border border-slate-800 shadow-lg'
                }`}
              >
                {active3dRoomMode === 'ultragrid' ? (
                  <UltraGridStudio3DScene
                    persona={selectedPersona}
                    interviewerState={interviewerState}
                    moodTag={moodTag}
                    lipSyncVolume={lipSyncVolume}
                    onModelStatusChange={setModelStatusText}
                  />
                ) : (
                  <Interviewer3DScene
                    persona={selectedPersona}
                    interviewerState={interviewerState}
                    moodTag={moodTag}
                    gestureTag={gestureTag}
                    gestureEventSeq={gestureEventSeq}
                    lipSyncVolume={lipSyncVolume}
                    lipSyncFreqData={lipSyncFreqData}
                    customVrmUrl={customVrmUrl ?? apiUrl('/models/interviewer.vrm')}
                    customRoomGlbUrl={customRoomGlbUrl}
                    cameraPreset={cameraPreset}
                    onModelStatusChange={setModelStatusText}
                    onTouchReaction={handleVrmTouchReaction}
                  />
                )}

                {/* Floating Avatar PiP in UltraGrid Mode */}
                {active3dRoomMode === 'ultragrid' && showVrmPip && (
                  <div className="absolute top-14 right-3 z-20 w-36 sm:w-44 h-28 sm:h-32 rounded-xl overflow-hidden border-2 border-orange-500/60 shadow-2xl bg-[#070b16] animate-in fade-in zoom-in-95 duration-200">
                    <Interviewer3DScene
                      persona={selectedPersona}
                      interviewerState={interviewerState}
                      moodTag={moodTag}
                      gestureTag={gestureTag}
                      gestureEventSeq={gestureEventSeq}
                      lipSyncVolume={lipSyncVolume}
                      lipSyncFreqData={lipSyncFreqData}
                      customVrmUrl={customVrmUrl ?? apiUrl('/models/interviewer.vrm')}
                      cameraPreset="closeup"
                      compact
                      onModelStatusChange={setModelStatusText}
                      onTouchReaction={handleVrmTouchReaction}
                    />
                    <div className="absolute bottom-1 left-1.5 right-1.5 flex items-center justify-between text-[9px] text-white/90 font-bold bg-black/70 backdrop-blur-sm px-1.5 py-0.5 rounded">
                      <span className="truncate">{selectedPersona.name}</span>
                      <span className="text-orange-400 font-mono text-[8px] uppercase">{interviewerState}</span>
                    </div>
                  </div>
                )}

                {/* Top-Left Live Video Call Header Pill */}
                <div className="absolute top-3 left-3 flex items-center gap-2.5 bg-slate-950/75 backdrop-blur-md border border-white/10 text-white shadow-lg rounded-full px-3 py-1.5 text-[11px] sm:text-xs pointer-events-none max-w-[58%] sm:max-w-none z-10">
                  <span className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        interviewerState === 'Speaking' || lipSyncVolume > 0.05
                          ? 'bg-emerald-400 animate-pulse'
                          : micListening
                          ? 'bg-rose-400 animate-pulse'
                          : 'bg-sky-400'
                      }`}
                    />
                    <span className="font-mono text-[10px] text-slate-300 tabular-nums">
                      {formatCallTime(callDurationSec)}
                    </span>
                  </span>
                  <span className="h-3 w-px bg-white/15 shrink-0" />
                  <span className="font-semibold truncate">{selectedPersona.name}</span>
                  {/* Live speaking waveform equalizer bars */}
                  <span
                    className="flex items-end gap-0.5 h-3 shrink-0"
                    aria-hidden="true"
                  >
                    {[0.45, 0.95, 0.7, 0.5].map((scale, idx) => {
                      const active = interviewerState === 'Speaking' || lipSyncVolume > 0.05;
                      const barPct = active
                        ? Math.max(25, Math.min(100, Math.round((0.3 + lipSyncVolume * 0.9) * scale * 100)))
                        : 25;
                      return (
                        <span
                          key={idx}
                          className={`w-0.5 rounded-full transition-all duration-75 ${
                            active ? 'bg-emerald-400' : 'bg-slate-500/70'
                          }`}
                          style={{ height: `${barPct}%` }}
                        />
                      );
                    })}
                  </span>
                  <span
                    className={`text-[10px] font-medium shrink-0 hidden sm:inline ${
                      interviewerState === 'Speaking'
                        ? 'text-emerald-300'
                        : interviewerState === 'Thinking'
                        ? 'text-amber-300'
                        : 'text-sky-300'
                    }`}
                  >
                    {interviewerState === 'Speaking'
                      ? 'Speaking'
                      : interviewerState === 'Thinking'
                      ? 'Thinking'
                      : interviewerState === 'Listening'
                      ? 'Listening to you'
                      : 'On Call'}
                  </span>
                  <span className="text-[10px] text-slate-400 capitalize hidden md:inline">
                    · {moodTag}
                  </span>
                </div>

                {/* Top-Right Compact Call Camera & Mode Switcher */}
                <div className="absolute top-3 right-3 flex items-center gap-1 bg-slate-950/75 backdrop-blur-md border border-white/10 shadow-lg rounded-full p-1 z-10 text-white">
                  <div className="flex items-center bg-white/5 p-0.5 rounded-full mr-0.5">
                    <button
                      type="button"
                      onClick={() => setActive3dRoomMode('vrm-studio')}
                      className={`px-2.5 py-1 text-[10px] sm:text-[11px] font-semibold rounded-full transition-all ${
                        active3dRoomMode === 'vrm-studio'
                          ? 'bg-[#4079DA] text-white shadow-xs'
                          : 'text-slate-300 hover:text-white'
                      }`}
                      title="1-on-1 Video Call Studio"
                    >
                      <span>Video Call</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActive3dRoomMode('ultragrid')}
                      className={`px-2 py-1 text-[10px] sm:text-[11px] font-semibold rounded-full transition-all flex items-center gap-1 ${
                        active3dRoomMode === 'ultragrid'
                          ? 'bg-[#FF5C00] text-white shadow-xs'
                          : 'text-slate-300 hover:text-white'
                      }`}
                      title="ULTRAGRID Copenhagen Creative Developer Studio 3D"
                    >
                      <Sparkles className="w-3 h-3 text-yellow-300 fill-current" />
                      <span className="hidden sm:inline">ULTRAGRID</span>
                    </button>
                  </div>

                  {active3dRoomMode === 'ultragrid' && (
                    <button
                      type="button"
                      onClick={() => setShowVrmPip((v) => !v)}
                      className={`px-2 py-1 text-[10px] font-medium rounded-full transition-colors ${
                        showVrmPip ? 'bg-orange-500/20 text-orange-200' : 'text-slate-300 hover:bg-white/10'
                      }`}
                      title="Toggle Speaking Avatar Floating PiP"
                    >
                      {showVrmPip ? 'PiP: ON' : 'PiP: OFF'}
                    </button>
                  )}

                  {active3dRoomMode === 'vrm-studio' &&
                    (['call', 'closeup', 'desk', 'wide'] as const).map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setCameraPreset(preset)}
                        className={`px-2 py-1 text-[10px] sm:text-[11px] font-medium rounded-full transition-colors capitalize whitespace-nowrap shrink-0 ${
                          cameraPreset === preset
                            ? 'bg-white/20 text-white font-semibold'
                            : 'text-slate-300 hover:text-white hover:bg-white/10'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}

                  <button
                    type="button"
                    onClick={() => setZenHudCollapsed((v) => !v)}
                    className="px-2.5 py-1 text-[10px] sm:text-[11px] font-medium text-slate-200 hover:bg-white/10 rounded-full transition-colors whitespace-nowrap shrink-0"
                    title="Expand Video Call Widescreen (Zen View)"
                  >
                    {zenHudCollapsed ? (
                      <>
                        <ChevronUp className="w-3 h-3 inline mr-1" />
                        <span className="hidden sm:inline">Telemetry</span>
                        <span className="sm:hidden">HUD</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown className="w-3 h-3 inline mr-1" />
                        <span className="hidden sm:inline">Expand Call</span>
                        <span className="sm:hidden">Zen</span>
                      </>
                    )}
                  </button>
                </div>

                {/* Candidate Self-View PiP Video Tile ("You" on the Call) */}
                {showSelfViewPip && (
                  <div
                    className={`absolute bottom-16 right-3 z-20 w-32 sm:w-40 h-22 sm:h-28 rounded-xl overflow-hidden bg-slate-900 shadow-2xl border transition-all ${
                      micListening
                        ? 'border-emerald-400 ring-2 ring-emerald-400/30'
                        : 'border-white/20'
                    }`}
                  >
                    {consentGranted && cameraEnabled && selfCameraStream ? (
                      <video
                        ref={selfPipVideoRef}
                        muted
                        playsInline
                        autoPlay
                        className="w-full h-full object-cover -scale-x-100"
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-slate-800 to-slate-900 text-slate-300 px-2">
                        <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-[#4079DA]/30 border border-[#4079DA]/60 flex items-center justify-center text-xs font-bold text-white mb-1">
                          {(candidateProfile.name || 'You').slice(0, 2).toUpperCase()}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (!consentGranted) setConsentGranted(true);
                            setCameraEnabled(true);
                          }}
                          className="text-[9px] font-medium text-sky-300 hover:text-sky-200 underline underline-offset-2"
                        >
                          {consentGranted && cameraEnabled
                            ? selfCameraError
                              ? 'Cam Unavailable'
                              : 'Cam Starting...'
                            : 'Turn On Cam'}
                        </button>
                      </div>
                    )}
                    <div className="absolute top-1 right-1">
                      <button
                        type="button"
                        onClick={() => setShowSelfViewPip(false)}
                        title="Hide self view"
                        className="w-5 h-5 rounded-full bg-black/55 hover:bg-black/80 text-white/80 hover:text-white flex items-center justify-center transition-colors"
                      >
                        <EyeOff className="w-2.5 h-2.5" />
                      </button>
                    </div>
                    <div className="absolute bottom-1 left-1.5 right-1.5 flex items-center justify-between pointer-events-none">
                      <span className="px-1.5 py-0.5 rounded bg-black/65 backdrop-blur-xs text-[9px] font-semibold text-white flex items-center gap-1">
                        {micListening ? (
                          <Mic className="w-2.5 h-2.5 text-emerald-400" />
                        ) : (
                          <MicOff className="w-2.5 h-2.5 text-rose-300" />
                        )}
                        You
                      </span>
                    </div>
                  </div>
                )}

                {/* Live Closed Captions Overlay (Dark Frosted Glass, Keeps Face & Desk Clear) */}
                {showCallCaptions && (
                  <div
                    className={`absolute bottom-16 left-3 ${
                      showSelfViewPip ? 'right-36 sm:right-46' : 'right-3'
                    } bg-slate-950/70 backdrop-blur-md border border-white/10 shadow-xl rounded-xl px-3 py-2 text-white pointer-events-none z-10`}
                  >
                    <div className="flex items-center gap-2 text-[10px] text-sky-300 font-semibold mb-0.5">
                      <span>Turn #{sessionTurns.length + 1}</span>
                      <span className="text-slate-400">·</span>
                      <span className="text-slate-300">
                        {selectedSubTopic} ({selectedDifficulty})
                      </span>
                    </div>
                    <p className="text-[11px] sm:text-xs text-slate-100 leading-snug line-clamp-2">
                      {interviewerSpokenBanner}
                    </p>
                  </div>
                )}

                {/* Floating Video Call Bottom Action Bar (Zoom / Meet Style) */}
                <div className="absolute bottom-2.5 inset-x-0 flex justify-center px-3 z-20 pointer-events-none">
                  <div className="pointer-events-auto flex items-center gap-1.5 bg-slate-950/85 backdrop-blur-md border border-white/15 rounded-full px-2.5 py-1.5 shadow-2xl text-white">
                    <button
                      type="button"
                      onClick={handleToggleMicSTT}
                      title={micListening ? 'Mute microphone' : 'Unmute & speak answer'}
                      className={`p-2 sm:px-3 sm:py-1.5 rounded-full text-[11px] font-semibold flex items-center gap-1.5 transition-all ${
                        micListening
                          ? 'bg-emerald-500 text-white shadow-sm'
                          : 'bg-white/10 hover:bg-white/20 text-slate-100'
                      }`}
                    >
                      {micListening ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5 text-rose-300" />}
                      <span className="hidden sm:inline">{micListening ? 'Mic Live' : 'Mic Off'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        if (!consentGranted) {
                          setConsentGranted(true);
                          setCameraEnabled(true);
                        } else {
                          setCameraEnabled((v) => !v);
                        }
                      }}
                      title={consentGranted && cameraEnabled ? 'Turn off camera' : 'Turn on camera'}
                      className={`p-2 sm:px-2.5 sm:py-1.5 rounded-full text-[11px] font-medium flex items-center gap-1 transition-all ${
                        consentGranted && cameraEnabled
                          ? 'bg-white/10 hover:bg-white/20 text-white'
                          : 'bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-400/30'
                      }`}
                    >
                      {consentGranted && cameraEnabled ? (
                        <Video className="w-3.5 h-3.5" />
                      ) : (
                        <VideoOff className="w-3.5 h-3.5" />
                      )}
                      <span className="hidden md:inline">{consentGranted && cameraEnabled ? 'Cam' : 'Cam Off'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => speakInterviewerText(currentQuestion, selectedPersona)}
                      title="Repeat Question aloud"
                      className="px-2.5 py-1.5 rounded-full text-[11px] font-medium bg-white/10 hover:bg-white/20 text-white flex items-center gap-1 transition-colors"
                    >
                      <Volume2 className="w-3.5 h-3.5 text-sky-300" />
                      <span className="hidden sm:inline">Repeat Question</span>
                    </button>

                    {(interviewerState === 'Speaking' ||
                      interviewerState === 'Thinking' ||
                      isSubmittingTurn) && (
                      <button
                        type="button"
                        onClick={triggerBargeIn}
                        title="Interrupt interviewer speech"
                        className="px-2.5 py-1.5 rounded-full text-[11px] font-semibold bg-amber-500/90 hover:bg-amber-400 text-slate-950 flex items-center gap-1 transition-colors"
                      >
                        <VolumeX className="w-3.5 h-3.5" />
                        <span>Interrupt</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setShowCallCaptions((v) => !v)}
                      title="Toggle Live Captions"
                      className={`p-2 rounded-full transition-colors ${
                        showCallCaptions
                          ? 'bg-sky-500/25 text-sky-200 border border-sky-400/30'
                          : 'bg-white/10 hover:bg-white/20 text-slate-300'
                      }`}
                    >
                      <Captions className="w-3.5 h-3.5" />
                    </button>

                    {!showSelfViewPip && (
                      <button
                        type="button"
                        onClick={() => setShowSelfViewPip(true)}
                        title="Show Self-View PiP"
                        className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-slate-200 transition-colors"
                      >
                        <Eye className="w-3.5 h-3.5" />
                      </button>
                    )}

                    <span className="h-4 w-px bg-white/15 mx-0.5" />

                    <button
                      type="button"
                      onClick={handleFinishAndGenerateReport}
                      title="End Call & Generate Report"
                      className="px-3 py-1.5 rounded-full text-[11px] font-bold bg-rose-600 hover:bg-rose-500 text-white flex items-center gap-1 transition-colors shadow-sm"
                    >
                      <PhoneOff className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">End Call</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Unified Bottom Control & Candidate Voice/Text Answer Dock */}
              <form
                onSubmit={handleSubmitCandidateAnswer}
                className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-2xl p-3.5 sm:p-5 space-y-3 text-slate-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                    <button
                      type="button"
                      onClick={handleToggleMicSTT}
                      className={`px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl text-xs font-semibold transition-all whitespace-nowrap shrink-0 shadow-2xs ${
                        micListening
                          ? 'bg-rose-600 text-white'
                          : 'bg-slate-100 hover:bg-slate-200 text-[#152A4C] border border-slate-200'
                      }`}
                    >
                      {micListening ? (
                        <>
                          <MicOff className="w-3.5 h-3.5 inline mr-1" />
                          <span>Stop Mic (Listening...)</span>
                        </>
                      ) : (
                        <>
                          <Mic className="w-3.5 h-3.5 inline mr-1 text-[#4079DA]" />
                          <span>Speak Answer</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => speakInterviewerText(currentQuestion, selectedPersona)}
                      className="px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl text-xs font-medium bg-slate-100 hover:bg-slate-200 text-[#152A4C] transition-colors whitespace-nowrap shrink-0"
                    >
                      <Volume2 className="w-3.5 h-3.5 inline mr-1 text-[#4079DA]" />
                      <span>Replay</span>
                    </button>

                    {(interviewerState === 'Speaking' ||
                      interviewerState === 'Thinking' ||
                      isSubmittingTurn) && (
                      <button
                        type="button"
                        data-testid="barge-in-btn"
                        onClick={triggerBargeIn}
                        className="px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl text-xs font-semibold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-colors whitespace-nowrap shrink-0"
                      >
                        <VolumeX className="w-3.5 h-3.5 inline mr-1" />
                        <span>Interrupt</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => go('coding')}
                      className="px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl text-xs font-semibold bg-[#EBF1FD] hover:bg-blue-100 text-[#4079DA] border border-blue-200 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Code2 className="w-3.5 h-3.5 inline mr-1" />
                      <span className="hidden sm:inline">Coding Sandbox</span>
                      <span className="sm:hidden">Code</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5 sm:gap-2 ml-auto sm:ml-0">
                    <button
                      type="button"
                      onClick={handleFinishAndGenerateReport}
                      className="px-3 py-1.5 sm:py-2 rounded-xl text-xs font-medium bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Square className="w-3 h-3 inline mr-1" />
                      <span>End</span>
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmittingTurn || !candidateAnswerInput.trim()}
                      className="px-4 sm:px-5 py-1.5 sm:py-2 rounded-xl text-xs font-bold bg-[#4079DA] hover:bg-[#3164BC] disabled:opacity-50 text-white transition-all shadow-md shadow-blue-500/20 whitespace-nowrap shrink-0"
                    >
                      <Play className="w-3.5 h-3.5 inline mr-1 fill-current" />
                      <span>{isSubmittingTurn ? 'Evaluating...' : 'Submit'}</span>
                    </button>
                  </div>
                </div>

                <textarea
                  aria-label="Your Interview Response (Voice Transcript or Text)"
                  rows={3}
                  value={candidateAnswerInput}
                  onChange={(e) => {
                    const now = Date.now();
                    const gap = now - lastKeystrokeRef.current;
                    if (gap >= 2500 && candidateAnswerInput.trim().length > 0) {
                      setPauseTimestampsMs((prev) => [...prev, gap]);
                    }
                    lastKeystrokeRef.current = now;
                    setCandidateAnswerInput(e.target.value);
                  }}
                  placeholder="Speak using your microphone or type your structured response here... (Press Submit Answer when finished)"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-[#152A4C] focus:outline-none focus:border-[#4079DA] focus:ring-2 focus:ring-[#4079DA]/15 leading-relaxed"
                />
              </form>
            </div>

            {/* Right Telemetry Column: Performance Meter + Voice Stats + MediaPipe Webcam */}
            <div className={zenHudCollapsed ? 'hidden' : 'lg:col-span-4 space-y-4'}>
                {/* 1. Estimated Interview Performance Score Meter (0-100) */}
                <div className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-2xl p-4.5 space-y-3 text-slate-800">
                  <div className="flex items-center justify-between">
                    <div>
                      <h2 className="text-xs font-bold text-[#152A4C]">
                        Estimated Performance Score
                      </h2>
                      <p className="text-[11px] text-slate-500">
                        Composite score updated after every answer
                      </p>
                    </div>
                    <div className="text-right font-mono tabular-nums">
                      <span className="text-2xl font-black text-[#4079DA]">
                        {performanceMeter.totalScore}
                      </span>
                      <span className="text-xs text-slate-400">/100</span>
                      <div
                        className={`text-[11px] font-semibold ${
                          lastScoreDelta >= 0 ? 'text-emerald-600' : 'text-amber-600'
                        }`}
                      >
                        {lastScoreDelta >= 0 ? `+${lastScoreDelta}` : lastScoreDelta} last turn
                      </div>
                    </div>
                  </div>

                  {/* Category Breakdown Bars */}
                  <div className="space-y-2 text-xs pt-2 border-t border-slate-100">
                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-600 font-medium">
                          Answer Quality ({Math.round(performanceMeter.normalizedWeights.answerQuality)}%)
                        </span>
                        <span className="font-mono tabular-nums font-bold text-[#152A4C]">
                          {categoryScores.answerQuality}/100
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-[#4079DA]"
                          style={{ width: `${categoryScores.answerQuality}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-600 font-medium">
                          Communication ({Math.round(performanceMeter.normalizedWeights.communication)}%)
                        </span>
                        <span className="font-mono tabular-nums font-bold text-[#152A4C]">
                          {candidateAnswerInput.trim().length > 15
                            ? liveVoiceStats.communicationScore
                            : categoryScores.communication}
                          /100
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-indigo-500"
                          style={{
                            width: `${
                              candidateAnswerInput.trim().length > 15
                                ? liveVoiceStats.communicationScore
                                : categoryScores.communication
                            }%`,
                          }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-600 font-medium">
                          Tech / Coding ({Math.round(performanceMeter.normalizedWeights.technicalCorrectness)}%)
                        </span>
                        <span className="font-mono tabular-nums font-bold text-[#152A4C]">
                          {categoryScores.technicalCorrectness}/100
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-violet-500"
                          style={{ width: `${categoryScores.technicalCorrectness}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between mb-1">
                        <span className="text-slate-600 font-medium">
                          Observable Framing ({Math.round(performanceMeter.normalizedWeights.presentation)}%)
                        </span>
                        <span className="font-mono tabular-nums font-bold text-[#152A4C]">
                          {presentationMetrics.score}/100
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-emerald-500"
                          style={{ width: `${presentationMetrics.score}%` }}
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* 2. Live Voice & Delivery Analytics Panel */}
                <div className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-2xl p-4.5 space-y-2.5 text-slate-800">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold text-[#152A4C]">
                      Live Voice Telemetry
                    </h3>
                    <span className="text-[11px] font-mono text-slate-500">
                      {liveVoiceStats.wordCount} words
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200/80 rounded-xl p-2.5">
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">WPM</div>
                      <div className="font-bold text-[#4079DA]">
                        {liveVoiceStats.wpm || 132}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Fillers</div>
                      <div className="font-bold text-amber-600">
                        {liveVoiceStats.fillerCount}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Pauses</div>
                      <div className="font-bold text-[#152A4C]">
                        {liveVoiceStats.longPausesCount}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Steady</div>
                      <div className="font-bold text-emerald-600">
                        {liveVoiceStats.speakingConsistency || 90}%
                      </div>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    {liveVoiceStats.feedbackTip}
                  </p>
                </div>

                {/* 3. Webcam Observable Presentation Indicators (MediaPipe) */}
                <WebcamPresentationPanel
                  cameraEnabled={cameraEnabled}
                  consentGranted={consentGranted}
                  onGrantConsent={() => setConsentGranted(true)}
                  onToggleCamera={() => setCameraEnabled((v) => !v)}
                  onMetricsUpdate={setPresentationMetrics}
                  onStreamChange={setSelfCameraStream}
                  onCameraError={setSelfCameraError}
                />
              </div>
          </div>
        )}

        {/* =================================================================
            PAGE 4: CODING ENVIRONMENT (Monaco-style IDE + Sandbox + Verbal STT)
        ================================================================= */}
        {activePage === 'coding' && (
          <CodingEnvironmentView
            problems={codingProblems}
            selectedProblem={selectedProblem}
            onSelectProblem={setSelectedProblem}
            onProblemGenerated={(newProb) =>
              setCodingProblems((prev) => [newProb, ...prev])
            }
            preferredLanguage={
              (profile?.preferredLanguage as SupportedCodeLanguage | undefined) || 'python'
            }
            onCodingEvaluated={(summary) => {
              setLatestCodingSubmission(summary);
              setCategoryScores((prev) => ({
                ...prev,
                technicalCorrectness: Math.round(
                  prev.technicalCorrectness * 0.35 + summary.aiCodeScore * 0.65
                ),
              }));
            }}
          />
        )}

        {/* =================================================================
            PAGE 5: REPORTS & HISTORY
        ================================================================= */}
        {activePage === 'reports' && (
          <ReportAndHistoryView
            reports={reports}
            selectedReport={selectedReport}
            onSelectReport={setSelectedReport}
            onStartNewInterview={() => handleStartConfiguredInterview()}
          />
        )}

        {/* =================================================================
            PAGE 6: AI COACH, SEARCH GROUNDING, DIAGRAM CRITIQUE & LIVE API
        ================================================================= */}
        {activePage === 'ai-coach' && <AiCoachAndPrepView />}

        {/* =================================================================
            PAGE 7: PROFILE, CUSTOM VRM/GLB, WEIGHTS & SUPABASE/RENDER CONFIG
        ================================================================= */}
        {activePage === 'settings' && (
          <div className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Candidate Profile & Supabase Auth */}
            <div className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-3xl p-6 space-y-4 text-slate-800">
              <div className="flex items-center gap-2">
                <UserCheck className="w-5 h-5 text-[#4079DA]" />
                <h2 className="text-base font-bold text-[#152A4C]">
                  Candidate Profile &amp; Auth Session
                </h2>
              </div>
              <div className="space-y-3.5 text-xs">
                <div>
                  <label htmlFor="prof-name" className="block text-slate-600 font-medium mb-1.5">
                    Full Name
                  </label>
                  <input
                    id="prof-name"
                    type="text"
                    value={candidateProfile.name}
                    onChange={(e) =>
                      setCandidateProfile((p) => ({ ...p, name: e.target.value }))
                    }
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-[#152A4C] focus:outline-none focus:border-[#4079DA]"
                  />
                </div>
                <div>
                  <label htmlFor="prof-role" className="block text-slate-600 font-medium mb-1.5">
                    Target Engineering Role
                  </label>
                  <input
                    id="prof-role"
                    type="text"
                    value={candidateProfile.targetRole}
                    onChange={(e) =>
                      setCandidateProfile((p) => ({ ...p, targetRole: e.target.value }))
                    }
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-[#152A4C] focus:outline-none focus:border-[#4079DA]"
                  />
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-slate-500">
                    {profileSavedNotice || candidateProfile.authenticatedVia}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await updateProfile({
                        fullName: candidateProfile.name.trim() || 'Candidate',
                        targetRole: candidateProfile.targetRole.trim() || 'Full-Stack & AI Engineer',
                      });
                      setProfileSavedNotice('Profile saved');
                      window.setTimeout(() => setProfileSavedNotice(null), 3000);
                    }}
                    className="px-3.5 py-1.5 bg-[#4079DA] hover:bg-[#3164BC] text-white text-xs font-semibold rounded-xl transition-colors"
                  >
                    Save Profile
                  </button>
                </div>
              </div>

              {/* Custom VRM & GLB Uploaders */}
              <div className="pt-3 border-t border-slate-100 space-y-2.5">
                <h3 className="text-xs font-bold text-[#152A4C]">
                  Waguri 3D VRM Avatar &amp; Room GLB Assets
                </h3>
                <p className="text-xs text-slate-500">{modelStatusText}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="px-3.5 py-2 bg-[#4079DA] hover:bg-[#3164BC] text-white font-semibold text-xs rounded-xl cursor-pointer transition-colors shadow-xs">
                    Upload .VRM Character
                    <input
                      type="file"
                      accept=".vrm"
                      onChange={handleVrmFileUpload}
                      className="hidden"
                    />
                  </label>
                  <label className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-[#152A4C] font-medium text-xs rounded-xl cursor-pointer transition-colors border border-slate-200">
                    Upload Room .GLB
                    <input
                      type="file"
                      accept=".glb,.gltf"
                      onChange={handleRoomGlbUpload}
                      className="hidden"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={handleResetVrmAssets}
                    className="px-3 py-2 bg-white hover:bg-slate-100 text-slate-600 font-medium text-xs rounded-xl border border-slate-200 transition-colors"
                  >
                    Reset Default
                  </button>
                </div>
              </div>
            </div>

            {/* Bilingual Interviewer Voice Picker (Settings) */}
            <div
              data-testid="settings-voice-picker"
              className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-3xl p-6 space-y-4 text-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Volume2 className="w-5 h-5 text-[#4079DA]" />
                  <h2 className="text-base font-bold text-[#152A4C]">
                    Interviewer Voice Picker (English &amp; Hindi)
                  </h2>
                </div>
                <button
                  type="button"
                  data-testid="test-tts-voice-btn"
                  onClick={() => {
                    const sampleSentences: SpokenSentenceTag[] = [
                      {
                        text: 'Your system design breakdown was structured and clear.',
                        lang: 'en',
                        instructions: 'warm, encouraging, conversational tone',
                      },
                      {
                        text: 'अब बताइए कि इस architecture को दस गुना scale करने पर क्या bottleneck आएगा?',
                        lang: 'hi',
                        instructions: 'calm, clear technical interviewer tone',
                      },
                    ];
                    speakInterviewerText(
                      sampleSentences.map((s) => s.text).join(' '),
                      selectedPersona,
                      {
                        sentences: sampleSentences,
                        voicePresetId: selectedTtsVoicePreset,
                      }
                    );
                  }}
                  className="px-3.5 py-1.5 rounded-xl bg-[#4079DA] hover:bg-[#3166C2] text-white text-xs font-semibold flex items-center gap-1.5 transition-colors shadow-sm"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  Test Voice (EN + HI)
                </button>
              </div>

              <p className="text-xs text-slate-500">
                Select the interviewer voice preset used across OpenRouter TTS, Fish Audio, Google
                Cloud TTS, and Edge TTS. Sentences automatically switch voices between English and
                Devanagari Hindi.
              </p>

              <div className="grid gap-2.5 sm:grid-cols-2">
                {ttsVoicePresets.map((preset) => {
                  const isSelected = selectedTtsVoicePreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`voice-preset-${preset.id}`}
                      onClick={() => setSelectedTtsVoicePreset(preset.id)}
                      className={`text-left p-3.5 rounded-2xl border transition-all ${
                        isSelected
                          ? 'border-[#4079DA] bg-[#EFF5FF] ring-2 ring-[#4079DA]/20'
                          : 'border-slate-200 bg-slate-50/70 hover:bg-slate-100/80'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#152A4C]">{preset.label}</span>
                        <span
                          className={`text-[10px] uppercase tracking-wider font-semibold px-2 py-0.5 rounded-full ${
                            preset.gender === 'male'
                              ? 'bg-sky-100 text-sky-800'
                              : 'bg-rose-100 text-rose-800'
                          }`}
                        >
                          {preset.gender}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-600 mt-1">{preset.description}</p>
                      <p className="text-[10px] font-mono text-slate-400 mt-1.5 truncate">
                        EN: {preset.previewVoices.en} | HI: {preset.previewVoices.hi}
                      </p>
                    </button>
                  );
                })}
              </div>

              <div className="pt-2 border-t border-slate-100 space-y-2 text-[11px] text-slate-500">
                <label className="flex items-center justify-between gap-2 cursor-pointer select-none text-slate-700">
                  <span>
                    <span className="font-semibold">Rare thinking fillers</span>{' '}
                    <span className="text-slate-400">
                      (occasional cached &ldquo;Hmm, okay&rdquo; / &ldquo;अच्छा&rdquo; while thinking)
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    data-testid="toggle-rare-fillers"
                    checked={enableRareFillers}
                    onChange={(e) => setEnableRareFillers(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-[#4079DA] focus:ring-[#4079DA]"
                  />
                </label>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-slate-600">Fallback chain:</span>{' '}
                    <span className="font-mono">{ttsProviderOrder.join(' -> ')}</span>
                  </div>
                  {ttsLastProviderUsed && (
                    <div>
                      <span className="font-semibold text-slate-600">Last synthesized via:</span>{' '}
                      <span className="font-mono text-[#4079DA] font-semibold">
                        {ttsLastProviderUsed}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Configurable Performance Meter Weights (Default 40 / 25 / 20 / 15) */}
            <div className="bg-white border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] rounded-3xl p-6 space-y-4 text-slate-800">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sliders className="w-5 h-5 text-[#4079DA]" />
                  <h2 className="text-base font-bold text-[#152A4C]">
                    Performance Score Weights
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => setWeights(DEFAULT_WEIGHTS)}
                  className="text-xs text-[#4079DA] hover:underline flex items-center gap-1 font-semibold"
                >
                  <RefreshCw className="w-3 h-3" />
                  Reset 40/25/20/15
                </button>
              </div>
              <p className="text-xs text-slate-500">
                Customize how the &ldquo;Estimated Interview Performance Score&rdquo; (0–100)
                weights each evaluation dimension.
              </p>

              <div className="space-y-3 text-xs">
                {(
                  [
                    { key: 'answerQuality', label: 'Answer Quality & Depth (Default 40%)' },
                    { key: 'communication', label: 'Communication & Pacing (Default 25%)' },
                    {
                      key: 'technicalCorrectness',
                      label: 'Technical / Coding Correctness (Default 20%)',
                    },
                    {
                      key: 'presentation',
                      label: 'Observable Presentation Indicators (Default 15%)',
                    },
                  ] as const
                ).map((item) => (
                  <div key={item.key} className="space-y-1">
                    <div className="flex justify-between font-medium">
                      <label htmlFor={`weight-${item.key}`} className="text-slate-700">
                        {item.label}
                      </label>
                      <span className="font-mono tabular-nums text-[#4079DA] font-bold">
                        {weights[item.key]}%
                      </span>
                    </div>
                    <input
                      id={`weight-${item.key}`}
                      type="range"
                      min="5"
                      max="70"
                      value={weights[item.key]}
                      onChange={(e) =>
                        setWeights((prev) => ({
                          ...prev,
                          [item.key]: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-[#4079DA]"
                    />
                  </div>
                ))}
              </div>

              {/* Backend KeyPool & Supabase Environment Status */}
              <div className="pt-3 border-t border-slate-100 space-y-2 text-xs">
                <div className="flex items-center gap-1.5 font-bold text-[#152A4C]">
                  <Database className="w-3.5 h-3.5 text-emerald-600" />
                  Backend Environment &amp; KeyPool Status
                </div>
                <div className="grid grid-cols-2 gap-2 font-mono text-[11px] text-slate-600 bg-slate-50 p-3 rounded-xl border border-slate-200">
                  <div>
                    Gemini SDK: {backendStatus?.geminiConfigured ? 'Connected' : 'Ready (.env)'}
                  </div>
                  <div>
                    KeyPool Model: {backendStatus?.keyPool?.model?.split('/')[1] || 'Llama-3.3'}
                  </div>
                  <div>
                    Sandbox: {backendStatus?.sandboxProvider || 'piston'}
                  </div>
                  <div>
                    Supabase RLS: {backendStatus?.supabaseConfigured ? 'Connected' : 'Schema Ready'}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* =================================================================
            PAGE 8: LEETCODE ACCOUNT PROFILE & SUBMISSION STREAK
        ================================================================= */}
        {activePage === 'profile' && (
          <LeetCodeProfileView
            candidateName={candidateProfile.name}
            candidateEmail={candidateProfile.email}
            targetRole={candidateProfile.targetRole}
            onUpdateCandidateName={(newName) => {
              setCandidateProfile((p) => ({ ...p, name: newName }));
              void updateProfile({ fullName: newName });
            }}
            reports={reports}
            sessionTurns={sessionTurns}
            askedQuestions={askedQuestions}
            questionBank={questionBank}
            codingProblems={codingProblems}
            onStartConfiguredInterview={(mode, topic, difficulty, questionText) =>
              handleStartConfiguredInterview(mode, topic, difficulty, questionText)
            }
            go={go}
          />
        )}
      </main>

      {/* Light Elegant Footer */}
      <footer className="mt-auto border-t border-slate-200/80 bg-white px-6 sm:px-8 py-4 text-xs text-slate-500 flex flex-wrap items-center justify-between gap-4 no-print shadow-xs">
        <div className="font-medium text-slate-600">
          InterviewX AI — 3D AI Technical, Behavioral &amp; Coding Interview Simulator
        </div>
        <div className="flex items-center gap-4 text-slate-400">
          <span>Waguri VRM Pipeline</span>
          <span aria-hidden="true">&bull;</span>
          <span>MediaPipe In-Browser Framing</span>
          <span aria-hidden="true">&bull;</span>
          <span>Piston / Judge0 Sandbox Adapter</span>
        </div>
      </footer>
    </div>
  );
}
