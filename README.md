<div align="center">

# InterviewX AI

**A full-stack 3D AI Interview Simulator for Technical, Behavioral (HR), and DSA Coding Rounds — featuring a live VRM avatar interviewer, low-latency streaming voice & lip-sync, in-browser MediaPipe presentation analytics, isolated sandbox code execution, and Supabase persistence.**

Built with React 19, TypeScript, Express, Three.js (`@pixiv/three-vrm`), Spline (`@splinetool/runtime`), Monaco Editor, MediaPipe, KeyPool multi-provider LLM/TTS orchestration, and Supabase PostgreSQL + pgvector.

</div>

---

## Core Capabilities

| Subsystem | Implementation Highlights |
| --- | --- |
| **3D Interviewer Studio** | Dual 3D environments: **1-on-1 Video Call Studio** (`Interviewer3DScene.tsx` with `@pixiv/three-vrm`, auto-loading `/interviewer.vrm` & custom `.vrm`/`.glb` upload) and **ULTRAGRID Copenhagen Developer Studio** (`UltraGridStudio3DScene.tsx` via `@splinetool/runtime` with interactive hotspots and floating VRM PiP). |
| **Waguri Motion & Lip-Sync** | Deterministic `VrmMotionController` pipeline (`mixer -> procedural -> vrm.lookAt -> vrm.update`), single-owner-per-bone guarantees, blinking, camera gaze clamping, discrete gestures (`nod`, `head_tilt`, `bow`, `explain`), 13 conversational moods (`detectConversationalMood`), interactive touch reactions (`headPat`, `shoulderTap`), and zero-latency Web Audio `AnalyserNode` F1×F2 vowel-competition lip-sync (`audioLipSyncBridge.ts`). |
| **Adaptive Streaming Engine** | Hedged multi-provider streaming turn service (`streamingTurnService.ts`): OpenRouter/OpenAI-compatible KeyPool SSE (2s hedge) racing Gemini (`gemini-3-flash-preview` -> `gemini-2.5-flash`) with deterministic domain-aware fallback, `<<<META_JSON>>>` stream splitting, and dynamic Easy/Medium/Hard difficulty progression. |
| **Bilingual Streaming TTS** | 4-tier backend TTS orchestrator (`ttsProviders.ts`: OpenRouter Audio -> Fish Audio -> Google Cloud Neural2 -> keyless Microsoft Edge TTS) with `ApiKeyPool` cooldown rotation, sentence-level English/Devanagari Hindi voice switching, `StreamingTtsPlayer` (bounded prefetch <= 2 chunks ahead, 80–150ms natural pauses, cached thinking fillers, instant GainNode barge-in), and browser `SpeechSynthesis` fallback. |
| **Live Voice & Presentation** | Browser `SpeechRecognition` STT + text input, live WPM / filler words / >2.5s pause analytics (`analyzeVoiceTranscript`), and opt-in in-browser MediaPipe `FaceLandmarker` + `PoseLandmarker` (`WebcamPresentationPanel.tsx`, with luminance fallback) reporting strictly **observable presentation indicators** — frames never leave the device. |
| **Coding IDE & Sandboxes** | Monaco Editor across **Python, JavaScript, C++, Java, and C**, required verbal approach walkthrough (STT + text), AI problem generation (`POST /api/coding/generate-problem`), and isolated execution via **Piston -> Judge0 CE -> offline heuristic** (`sandboxAdapter.ts`) — candidate code never runs on the app server. |
| **Analytics, Coach & Reports** | Live Readiness Dashboard (`DashboardView.tsx`), Practice Streak & Question Bank (`LeetCodeProfileView.tsx`), Multi-turn AI Prep Lab with Search Grounding, High Thinking, Diagram Critique & Gemini Live `/live` WebSocket warmup (`AiCoachAndPrepView.tsx`), and full **jsPDF** + Print + JSON report export (`ReportAndHistoryView.tsx`). |
| **Auth & Persistence** | Supabase Auth (Google OAuth + email/password) + Guest mode (`AuthContext.tsx`), 9-table PostgreSQL schema with Row-Level Security & `pgvector` (`supabase/schema.sql`), plus `localStorage` continuity. |

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js 20+** and **npm**

### 1. Install & Configure
```bash
npm install
cp .env.example .env
```
Fill in whichever keys you have in `.env`. **No external keys are strictly required to run locally**:
- Without LLM keys: `streamingTurnService.ts` and `server.ts` fall back cleanly to deterministic domain-aware evaluation.
- Without TTS provider keys: keyless Edge TTS (`msedge-tts`) and browser `SpeechSynthesis` keep voice output working.
- Without Supabase keys: Guest mode + `localStorage` keep profiles, reports, weights, and streaks functional.

### 2. Optional: Initialize Supabase Database
1. Create a Supabase project and run [supabase/schema.sql](supabase/schema.sql) in the Supabase SQL Editor.
2. Put `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `VITE_SUPABASE_URL`, and `VITE_SUPABASE_ANON_KEY` into `.env`.
3. Seed personas, interview questions, and coding problems:
   ```bash
   npm run seed
   ```

### 3. Start Dev Server
```bash
npm run dev
```
Open `http://localhost:8080` (or the `PORT` configured in `.env`; defaults to `3000` if `PORT` is unset).

---

## Available Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Starts Express API + WebSocket `/live` + Vite middleware in development mode (`tsx server.ts`). |
| `npm run build` | Builds the production Vite frontend bundle into `dist/`. |
| `npm run start` | Runs `tsx server.ts` (set `NODE_ENV=production` to serve `dist/` statically). |
| `npm run lint` | Runs `tsc --noEmit` across frontend and backend TypeScript files. |
| `npm test` | Runs all 6 `node:test` suites via `tsx --test`. |
| `npm run seed` | Upserts personas, question bank, and coding problems into Supabase (`supabase/seed.ts`). |

---

## API Reference (`server.ts`)

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/status` | `GET` | Health check & configured KeyPool / Gemini / Supabase / Sandbox / TTS provider telemetry. |
| `/api/personas` | `GET` | Lists interviewer personas from Supabase (`interviewer_personas`) or seed store. |
| `/api/questions` | `GET` | Returns question bank & coding problems (`?mode=HR\|Technical\|DSA`). |
| `/api/coding/generate-problem` | `POST` | Generates an original DSA problem with `argTypes`, test cases, and 5-language `starterCode`. |
| `/api/interview/turn` | `POST` | Non-streaming adaptive turn evaluation (KeyPool -> Gemini -> deterministic fallback). |
| `/api/interview/turn/stream` | `POST` | Low-latency SSE stream (`token`, `meta`, `done`, `error`) splitting on `<<<META_JSON>>>`. |
| `/api/tts/voices` | `GET` | Lists public bilingual EN/HI voice presets & TTS provider fallback chain. |
| `/api/tts/chunk` | `POST` | Synthesizes a single sentence/clause chunk to raw audio bytes (`X-TTS-Provider` header). |
| `/api/tts/filler` | `GET` | Serves RAM-cached thinking fillers (`en-hmm`, `en-right`, `hi-achha`, `en-achha`). |
| `/api/tts` | `POST` | Batch sentence-tagged synthesis returning base64 MP3 chunks per sentence. |
| `/api/code/execute` | `POST` | Executes `solve(...)` test harness remotely via Piston -> Judge0 CE -> offline heuristic. |
| `/api/code/evaluate` | `POST` | Evaluates code correctness, Big-O complexity, and spoken approach transcript. |
| `/api/reports` | `GET` / `POST` | Reads or persists interview reports (Supabase RLS for authenticated users + in-memory store). |
| `/api/coach/chat` | `POST` | Multi-turn AI Prep Coach with optional Google Search Grounding & `ThinkingLevel.HIGH`. |
| `/api/coach/analyze-image` | `POST` | Multimodal critique for system architecture diagrams and resumes. |
| `/live` | `WS` | Real-time Gemini Live API bridge (`gemini-2.0-flash-live-001`) with local fallback mode. |

---

## Environment Variables (`.env.example`)

All secret credentials remain **server-side only**. Only public `VITE_*` variables are exposed to the browser:

- **Frontend (public)**: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_API_BASE`
- **Server Runtime**: `PORT`, `CORS_ORIGINS`
- **LLM Rotation**: `LLM_API_KEYS` (or `OPENROUTER_API_KEYS` / numbered `*_1..N`), `LLM_BASE_URL`, `LLM_MODEL`, `GEMINI_API_KEY` (or `GEMINI_API_KEYS` / `GEMINI_API_KEY_1..N`)
- **TTS Pipeline**: `TTS_PROVIDERS` (`openrouter,fishaudio,google,edge`), `TTS_TIMEOUT_MS`, `OPENROUTER_TTS_*`, `FISH_AUDIO_*`, `GOOGLE_CLOUD_TTS_*` / `GOOGLE_TTS_VOICE_*`, `EDGE_TTS_VOICE_*`
- **Code Sandbox**: `CODE_SANDBOX_PROVIDER` (`piston` | `judge0`), `PISTON_API_URL`, `JUDGE0_API_URL`, `JUDGE0_API_KEY`
- **Supabase (server)**: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`

---

## Architecture & Repository Layout

```text
├── server.ts                         # Express API, KeyPool rotation, SSE turn stream, WS /live, Supabase sync
├── streamingTurnService.ts           # Hedged OpenRouter/Gemini streaming, MetaDelimiterStreamSplitter, filler cache
├── ttsProviders.ts                   # 4-provider TTS orchestrator, ApiKeyPool, EN/HI voice presets & detection
├── sandboxAdapter.ts                 # Piston / Judge0 CE / offline heuristic + 5-language test harnesses
├── supabase/
│   ├── schema.sql                    # 9 tables + RLS policies + pgvector extension
│   └── seed.ts                       # Idempotent Supabase seeding script
├── src/
│   ├── App.tsx                       # Router, auth guard, live 3D room, state/localStorage/API hydration
│   ├── auth/AuthContext.tsx          # Supabase OAuth/Email auth + Guest mode + profile persistence
│   ├── lib/                          # api.ts (VITE_API_BASE wrapper), supabase.ts (browser client)
│   ├── data/seedData.ts              # Personas, HR/Technical/DSA question bank, coding problems, seed reports
│   ├── pages/                        # Landing.tsx, AuthPage.tsx, Onboarding.tsx
│   ├── components/
│   │   ├── DashboardView.tsx         # KPI cards, score breakdown bar chart, track donut, preset launcher
│   │   ├── Interviewer3DScene.tsx    # Three.js + VRM loader, studio lighting, OrbitControls, tap reactions
│   │   ├── UltraGridStudio3DScene.tsx# Spline 3D developer studio + interactive hotspots
│   │   ├── VrmDebugPanel.tsx         # Live bone/layer toggles, motion sliders, telemetry readout
│   │   ├── WebcamPresentationPanel.tsx# Opt-in MediaPipe Face+Pose landmarks + luminance fallback
│   │   ├── CodingEnvironmentView.tsx # Monaco IDE, 5 languages, verbal STT, sandbox runner, AI evaluator
│   │   ├── ReportAndHistoryView.tsx  # Filterable report history, jsPDF export, print & JSON download
│   │   ├── AiCoachAndPrepView.tsx    # AI Prep Coach, diagram critique, WS /live voice warmup
│   │   └── LeetCodeProfileView.tsx   # Practice streak heatmap, quick evaluation, question log
│   └── utils/
│       ├── interviewRules.ts         # Voice WPM/filler/pause analysis, presentation rubric, weighted scoring, mood engine
│       ├── speechChunker.ts          # Incremental clause/sentence chunker, tag sanitizer, Devanagari detector
│       ├── streamingTtsPlayer.ts     # Web Audio gapless player, prefetch <=2, barge-in, SSE stream parser
│       ├── audioLipSyncBridge.ts     # Shared AudioContext/AnalyserNode, 85Hz-4kHz RMS & F1xF2 vowel visemes
│       └── vrmMotionController.ts    # Single-owner bone pipeline, idle stability, blink, breathing, lip-sync
└── *.test.ts / src/utils/*.test.ts   # Automated unit test suites (node:test via tsx)
```

---

## Deployment (Render + Vercel)

1. **Backend (Render)** — configured via [render.yaml](render.yaml):
   - Build: `npm install && npm run build`
   - Start: `npm run start` (with `NODE_ENV=production`)
   - Set `CORS_ORIGINS` to your Vercel URL and configure your server `.env` secrets.
2. **Frontend (Vercel)** — configured via [vercel.json](vercel.json):
   - Build: `npm run build` (`dist/` output, SPA rewrite to `/index.html`)
   - Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_API_BASE` pointing to your Render backend.

---

## Honesty & Privacy Guarantees

- **Observable Presentation Indicators Only**: The webcam panel explicitly measures framing, approximate gaze alignment, head stability, and shoulder alignment — it never claims to detect confidence, emotion, honesty, or personality.
- **Zero Raw Media Recording**: Video and audio processing happens locally in the browser; raw webcam frames and audio streams are never recorded or persisted.
- **Transparent Sandbox & Scoring**: Execution badges identify the active provider (`piston`, `judge0`, or `offline-heuristic`), and the composite performance meter exposes configurable category weights (default `40 / 25 / 20 / 15`).
