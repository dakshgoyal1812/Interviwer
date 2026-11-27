# InterviewX AI — Engineering & Architecture Memory (`MEMORY.md`)

> Living technical memory covering architecture invariants, design decisions, API contracts, database schema, pipeline quirks, and completed system wiring for **InterviewX AI**.

---

## 1. System Identity & Core Architecture

- **Product**: InterviewX AI — desktop-first 3D AI mock interview platform supporting **Technical**, **DSA (with live coding)**, and **HR / Behavioral** tracks.
- **Single-Origin vs Split Deployment**:
  - **Local / Self-Hosted**: `tsx server.ts` runs Express API + `/live` WebSocket on `httpServer`, attaching Vite middleware in non-production or serving `dist/` statically when `NODE_ENV=production`.
  - **Production Split**: Frontend deploys to Vercel (`vercel.json`) with `VITE_API_BASE` pointing to the Render Node service (`render.yaml`). All WebSocket connections (`AiCoachAndPrepView.tsx`) derive `ws://` / `wss://` from `API_BASE` when configured rather than hardcoding `window.location.host`.
- **Security Boundary**:
  - Privileged API keys (`LLM_API_KEYS`, `GEMINI_API_KEY`, `OPENROUTER_*`, `FISH_AUDIO_*`, `GOOGLE_CLOUD_TTS_*`, `SUPABASE_SERVICE_ROLE_KEY`, `JUDGE0_API_KEY`) live strictly on the Express backend (`.env`).
  - Browser receives only public `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_API_BASE`.
  - Candidate code **never executes on the Node server** — `sandboxAdapter.ts` always delegates to external sandboxes (**Piston -> Judge0 CE -> offline deterministic heuristic**).

---

## 2. Backend Pipelines (`server.ts`, `streamingTurnService.ts`, `ttsProviders.ts`, `sandboxAdapter.ts`)

### 2.1 Hedged Streaming Interview Engine (`streamingTurnService.ts`)
- **Output Wire Protocol**: LLM streams natural spoken sentences first (optional `[mood:...]` / `[gesture:...]` tags, Hindi in Devanagari script with technical terms in English), followed by the exact marker `<<<META_JSON>>>`, followed by single-line evaluation JSON.
- **`MetaDelimiterStreamSplitter`**: Emits spoken tokens immediately and buffers at most `marker.length - 1` trailing characters only when the tail matches a prefix of `<<<META_JSON>>>`.
- **Hedged Dual-Provider Race**:
  1. Starts `tryOpenRouterStream` (up to 3 keys from `keyPool`, 3.5s TTFB abort, 8.5s total abort, `reasoning: { effort: 'low', exclude: true }` on OpenRouter).
  2. Launches `tryGeminiStream` (`gemini-3-flash-preview` -> `gemini-2.5-flash` with `thinkingBudget: 0` and 4.5s `raceWithAbort`) after 2000ms if OpenRouter has not emitted non-whitespace spoken text, or immediately if OpenRouter returns `null`.
  3. First provider to emit non-whitespace spoken tokens locks `winner` and aborts the slower provider cleanly (`awaitFirstNonNull` avoids hanging when the losing branch resolves `null`).
  4. If both providers are absent/exhausted, streams `deterministicTurnEvaluation` word-by-word so the UI remains responsive offline.
- **Note on `getGeminiClient(exclude)`**: `server.ts` attaches `__poolKey` onto each `GoogleGenAI` instance and passes `excludeKeys` into `geminiKeyPool.getNextKey(exclude)` so a single key is never retried twice back-to-back on failure.

### 2.2 Multi-Provider Bilingual TTS (`ttsProviders.ts`)
- **Provider Fallback Order**: Configurable via `TTS_PROVIDERS` (default: `openrouter -> fishaudio -> google -> edge`).
  1. `openrouter`: `POST /audio/speech` (`fish-audio/s2.1-pro` -> fallback models), reads raw MP3 bytes (never `.json()`), supports `instructions` and optional `input_references` voice cloning.
  2. `fishaudio`: `POST /v1/tts` (`s2-pro`), distinct EN/HI `reference_id`s, optional inline `[emotion]` instructions.
  3. `google`: Google Cloud TTS v1 (`Neural2` male/female voices), supports Service Account RS256 JWT OAuth2 tokens, Bearer access token pools, and API key pools.
  4. `edge`: Keyless `msedge-tts` (`en-IN-PrabhatNeural` / `hi-IN-MadhurNeural` / `en-IN-NeerjaExpressiveNeural` / `hi-IN-SwaraNeural`).
- **KeyPool & Cooldowns**: `loadApiKeysFromEnv` supports comma-separated `*_API_KEYS`, numerically sorted `*_API_KEY_1..N`, and single `*_API_KEY` while filtering template placeholders (`sk-or-v1-key*`, `my_*`, `your_*`, etc.). `ApiKeyPool` puts 401/402/403 keys on 5m cooldown, 429/quota on 60s cooldown, timeouts on 20s cooldown.
- **Bilingual Language Detection (`detectSentenceLanguage` / `detectChunkLanguage`)**: If Devanagari characters (`\u0900-\u097F`) make up `>= 15%` of alphabetic characters, the chunk is tagged `'hi'`; otherwise `'en'`. This lets mixed Hinglish technical sentences like `"अब बताइए HashMap कैसे काम करता है?"` speak cleanly with Hindi voices.
- **Caching**: `ttsOrchestrator` maintains a 64-entry LRU + in-flight deduplication map; `createFillerCache` caches short thinking fillers (`en-hmm`, `en-right`, `hi-achha`, `en-achha`) in RAM for `< 5ms` repeat access.

### 2.3 Code Execution Sandbox Adapter (`sandboxAdapter.ts`)
- **Test Input Convention**: Each `CodingTestCase.input` holds one JSON-ish argument per line; cases are joined by `\n---\n` so all test cases compile and execute in **one** Piston or Judge0 request.
- **Typed Harnesses**: `inferArgTypes` uses `problem.argTypes` or inspects line 0 literals (`int`, `long`, `double`, `string`, `int[]`, `int[][]`, `string[]`). C signatures expand `int[]` to `(const int* arr, int n)`.
- **AI Problem Generation & Evaluation (`server.ts`)**: `POST /api/coding/generate-problem` requests `starterCode` across all 5 languages inside the Gemini schema, backs up with `callKeyPoolChat`, and synthesizes `argTypes`-matched starter stubs via `buildStarterCodeFromArgTypes` if any language snippet is missing.

---

## 3. Frontend Audio, 3D VRM & Presentation Pipelines

### 3.1 Streaming TTS Player & Lip-Sync Bridge (`src/utils/streamingTtsPlayer.ts`, `speechChunker.ts`, `audioLipSyncBridge.ts`)
- **`StreamingTextChunker`**:
  - Flushes Chunk 0 early on a clause boundary (comma/semicolon/colon) once clean words reach threshold (`>= 4` words in `App.tsx`, `>= 6` default), avoiding premature splits on decimals (`3.14`), dotted library names (`Node.js`), abbreviations (`e.g.`), or mid-stream `[mood:...]` tags.
  - Emits Chunks `1..N` sentence-by-sentence.
  - `extractTagsAndSanitizeForTts` strips `[mood:...]` / `[gesture:...]` tags, markdown, links, and emojis while preserving `snake_case` identifiers and extracting `moodHint` / `gestureHint`.
- **`StreamingTtsPlayer`**:
  - Bounded prefetch window: strictly `<= 2` chunks ahead of `currentlyPlayingIndex`.
  - Inter-chunk scheduling gaps clamped to `[80, 150]ms` (`commaPauseMs=70->clamped 80`, `naturalPauseMs=95`).
  - Optional rare cached thinking fillers after `fillerDelayMs` if LLM hasn't emitted audio yet.
  - `bargeIn()`: increments `sessionId`, aborts SSE stream & in-flight chunk fetches, ramps `GainNode` down over ~100ms, stops active `BufferSourceNode`s, replaces `masterGain`, cancels `window.speechSynthesis`, and resets `audioLipSyncBridge`.
  - `App.tsx` tracks `enqueuedChunksCount` during SSE streaming so if `onMeta` finishes with 0 streamed tokens (silent fallback case), `turnData.spoken_reply` is still spoken aloud.
- **`audioLipSyncBridge`**:
  - Singleton shared `AudioContext` + `AnalyserNode` (`fftSize = 512`, `minDecibels = -78`, `maxDecibels = -14`) sampled inside the Three.js `requestAnimationFrame` loop at 60 FPS without triggering React state re-renders (`App.tsx` throttles HUD bar updates to ~12.5 Hz).
  - Computes speech-band RMS (`85 Hz–4 kHz`) and performs **dominant F1×F2 vowel competition** across `aa`, `ee`, `ih`, `oh`, `ou` with high-frequency pre-emphasis so bass never buries F2 formants.

### 3.2 VRM Motion Controller (`src/utils/vrmMotionController.ts`, `Interviewer3DScene.tsx`)
- **Strict Pipeline Order** (`EXPECTED_PIPELINE_ORDER`):
  1. `mixer` (arm rest clip only — `filterClipByBoneOwnership` strips non-arm tracks)
  2. `procedural` (breathing on `spine`, idle micro-motion `<= 1.5°` + discrete `nod`/`head_tilt`/`bow`/`explain` bell envelopes on `head`)
  3. `vrm.lookAt` (deadzone + `±15°` yaw / `±8°` pitch clamp targeting `camera`)
  4. `vrm.update(delta)`
- **Single-Owner Bone Contract (`BONE_OWNERSHIP`)**: No two layers ever mutate the same bone (`arms -> mixer`, `spine -> procedural:breathing`, `head -> procedural:head`, `eyes -> vrm:lookAt`).
- **Software WebGL Guard**: `Interviewer3DScene.tsx` checks `WEBGL_debug_renderer_info` for SwiftShader/llvmpipe/Software renderers and disables shadows/damping + paces frames cleanly when headless.
- **VRM 0.x vs 1.0**: Applies `VRMUtils.rotateVRM0(vrm)`, upgrades unlit hair `MeshBasicMaterial` to `MeshStandardMaterial`, normalizes custom uploaded VRM height to `1.60m` grounded at `y = 0`, and exposes `window.__VRM_DEBUG__` in non-compact mode.

### 3.3 In-Browser Observable Presentation (`WebcamPresentationPanel.tsx`)
- **Opt-In Privacy Consent**: `consentGranted` defaults to `false` (persisted in `localStorage` under `interviewx_cam_consent` once user opts in via the consent card, self-view PiP `"Turn On Cam"`, or call bar `"Cam Off"` toggle).
- **Landmark Detection**: Dynamically imports MediaPipe `@mediapipe/tasks-vision@0.10.14` (`FaceLandmarker` ~15fps + `PoseLandmarker` ~10fps) locally via WASM/GPU, falling back to a 64×48 canvas luminance-centroid heuristic if offline/blocked.

---

## 4. Database Schema & Persistence (`supabase/schema.sql`, `AuthContext.tsx`, `App.tsx`)

- **9 Supabase Tables** (all RLS-enabled):
  1. `profiles` (FK -> `auth.users`, stores `full_name`, `target_role`, `experience_level`, `preferred_language`, `performance_weights`)
  2. `interviewer_personas` (public read)
  3. `question_bank` (public read — holds HR/Technical/DSA oral questions AND coding problems with `test_cases`/`starter_code`/`arg_types`)
  4. `interview_sessions` (user-scoped `auth.uid() = user_id`)
  5. `questions` (per-turn questions with `mood_tag`/`gesture_tag`)
  6. `answers` (transcripts, WPM, fillers, pauses, presentation JSON, code JSON, `embedding vector(768)`)
  7. `scores` (4 category scores + composite score + delta)
  8. `reports` (full JSON summaries + `qa_breakdown`)
  9. `progress_history` (longitudinal tracking + `is_weak_topic` boolean)
- **Server Auth Verification**: `GET /api/reports` and `POST /api/reports` check `Authorization: Bearer <jwt>` via `supabase.auth.getUser(token)` when Supabase is configured, and `POST /api/reports` ensures the `profiles` row exists before inserting `interview_sessions` to prevent FK errors.
- **Local / Guest Continuity**: `App.tsx` persists `interviewx_reports_v1`, `interviewx_weights_v1`, `interviewx_cam_consent`, `interviewx_tts_voice_preset`, and `interviewx_tts_rare_fillers` in `localStorage`; `AuthContext.tsx` persists `interviewx.guest` and `interviewx.profile`; `LeetCodeProfileView.tsx` persists `interviewx_practice_history`.

---

## 5. Key Fixes Completed During Finalization

1. **Dashboard Completion (`DashboardView.tsx`)**: Removed leftover medical/clinic template strings (`Active patients`, `Revenue`, `Total appointments`, `Thyroid function follow-up`, `Dr. Daniel Ross`, etc.) and wired genuine InterviewX metrics, dynamic track distribution donut, score comparison charts, and one-click preset interview launchers.
2. **Profile & Streak Authenticity (`LeetCodeProfileView.tsx`)**: Replaced random fake `88-98` quick-submit scoring with real `POST /api/interview/turn` evaluation, fixed UTC vs local-date midnight drift (`formatLocalIsoDate`), calculated real `currentStreak`/`maxStreak`/`totalActiveDays` and solved counts by difficulty/language, and replaced hardcoded stranger avatar image with initials badge.
3. **Full Backend & State Hydration (`server.ts`, `App.tsx`, `CodingEnvironmentView.tsx`, `AiCoachAndPrepView.tsx`)**:
   - Wired `GET /api/questions` and `GET /api/reports` hydration in `App.tsx`, Settings `Save Profile` sync to `AuthContext.updateProfile`, and `ReportAndHistoryView` `"Start Follow-Up Session"` to actually reset & start a new session.
   - Aggregated `fillerBreakdown` and `longPauses` across all `sessionTurns` in `handleFinishAndGenerateReport` and stopped active mic/TTS when ending a session.
   - Fixed `CodingEnvironmentView.tsx` starter code initialization for non-Python `preferredLanguage`, added problem difficulty selector for AI generation, added `argTypes`-aware 5-language starter generation on `server.ts`, and stored `SpeechRecognition` ref so Stop Dictation stops recognition properly.
   - Added PCM16 audio playback, transcript display, `API_BASE` WS URL resolution, and interactive reply/mic composer to `AiCoachAndPrepView.tsx` `/live` warmup.
   - Fixed `streamingTurnService.ts` Gemini key rotation (`excludeKeys` + `__poolKey`) and whitespace winner-lock guard.

---

## 6. Verified Test Suites (`npm test`)

All 6 test suites run under Node's built-in `node:test` via `tsx --test`:
- `ttsProviders.test.ts`: `ApiKeyPool`, env key loading, OpenRouter/Fish/Google/Edge TTS providers, fallback orchestration, EN/HI detection.
- `streamingTurnService.test.ts`: `MetaDelimiterStreamSplitter`, `parseTrailingMetaJson`, deterministic streaming fallback, RAM filler caching.
- `sandboxAdapter.test.ts`: `inferArgTypes`, `executeInSandbox` offline fallback & empty-code rejection.
- `src/utils/interviewRules.test.ts`: Voice WPM/filler/pause analytics, presentation indicator scoring, weighted performance score, adaptive difficulty, VRM animation params, Waguri mood detection.
- `src/utils/streamingTtsPlayer.test.ts`: `StreamingTextChunker`, tag/markdown sanitization, SSE parsing, bounded prefetch, inter-chunk gaps (80–150ms), GainNode barge-in, rare filler caching.
- `src/utils/vrmMotionController.test.ts`: Pipeline ordering, single-owner bone filtering, 120s idle stability, LookAt clamps, discrete gestures, dominant vowel lip-sync, blink, breathing, touch reactions.
