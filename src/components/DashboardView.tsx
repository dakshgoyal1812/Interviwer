import React, { useMemo, useState } from 'react';
import {
  TrendingUp,
  TrendingDown,
  ChevronLeft,
  ChevronRight,
  ArrowUpRight,
  ChevronDown,
  Sparkles,
  Clock,
  Activity,
  Code2,
  Bot,
  Sliders,
  Play,
  CheckCircle2,
  Flame,
  LayoutDashboard,
  FileText,
  Briefcase,
  Target,
} from 'lucide-react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  AreaChart,
  Area,
} from 'recharts';
import {
  INITIAL_REPORTS,
  INTERVIEWER_PERSONAS,
  InterviewReportRecord,
  InterviewerPersona,
} from '../data/seedData';
import { DifficultyLevel, InterviewMode } from '../utils/interviewRules';

interface PresetRoundCard {
  id: string;
  title: string;
  mode: InterviewMode;
  topic: string;
  difficulty: DifficultyLevel;
  personaId: string;
  interviewerName: string;
  interviewerRole: string;
  estMinutes: string;
  accentColor: string;
}

const RECOMMENDED_ROUNDS_PAGE_1: PresetRoundCard[] = [
  {
    id: 'round-dbms',
    title: 'DBMS Indexing & Concurrency',
    mode: 'Technical',
    topic: 'DBMS',
    difficulty: 'Medium',
    personaId: 'persona-kenji-tech',
    interviewerName: 'Kenji Sato',
    interviewerRole: 'Principal Systems Architect',
    estMinutes: '20 min · Adaptive',
    accentColor: '#4079DA',
  },
  {
    id: 'round-dsa-dp',
    title: 'Sliding Window & Graph Ladder',
    mode: 'DSA',
    topic: 'Trees & Graphs',
    difficulty: 'Medium',
    personaId: 'persona-kenji-tech',
    interviewerName: 'Kenji Sato',
    interviewerRole: 'Principal Systems Architect',
    estMinutes: '25 min · Live IDE',
    accentColor: '#10B981',
  },
  {
    id: 'round-hr-star',
    title: 'Behavioral & STAR Leadership',
    mode: 'HR',
    topic: 'Conflict Resolution',
    difficulty: 'Medium',
    personaId: 'persona-waguri-hr',
    interviewerName: 'Waguri Aoi',
    interviewerRole: 'Lead Talent & People Partner',
    estMinutes: '15 min · Voice',
    accentColor: '#8B5CF6',
  },
];

const RECOMMENDED_ROUNDS_PAGE_2: PresetRoundCard[] = [
  {
    id: 'round-se-design',
    title: 'Idempotent Distributed Systems',
    mode: 'Technical',
    topic: 'SE & System Design',
    difficulty: 'Hard',
    personaId: 'persona-elena-corp',
    interviewerName: 'Elena Vance',
    interviewerRole: 'VP of Engineering & Delivery',
    estMinutes: '25 min · Executive',
    accentColor: '#6366F1',
  },
  {
    id: 'round-os-kernel',
    title: 'OS Context Switch & Paging',
    mode: 'Technical',
    topic: 'OS',
    difficulty: 'Hard',
    personaId: 'persona-kenji-tech',
    interviewerName: 'Kenji Sato',
    interviewerRole: 'Principal Systems Architect',
    estMinutes: '20 min · Deep Dive',
    accentColor: '#0EA5E9',
  },
  {
    id: 'round-hr-postmortem',
    title: 'Production Incident Postmortem',
    mode: 'HR',
    topic: 'Production Incident & Postmortem',
    difficulty: 'Hard',
    personaId: 'persona-elena-corp',
    interviewerName: 'Elena Vance',
    interviewerRole: 'VP of Engineering & Delivery',
    estMinutes: '18 min · Executive',
    accentColor: '#F59E0B',
  },
];

interface DashboardViewProps {
  go?: (next: any) => void;
  candidateName?: string;
  totalInterviewsCount?: number;
  avgOverallScore?: number;
  avgTechScore?: number;
  avgCommScore?: number;
  reports?: InterviewReportRecord[];
  personas?: InterviewerPersona[];
  onLaunchLive?: () => void;
  onLaunchPresetRound?: (
    mode: InterviewMode,
    topic: string,
    difficulty: DifficultyLevel,
    personaId?: string
  ) => void;
}

export function DashboardView({
  go,
  candidateName = 'Candidate',
  totalInterviewsCount,
  avgOverallScore,
  avgTechScore,
  avgCommScore,
  reports = INITIAL_REPORTS,
  personas = INTERVIEWER_PERSONAS,
  onLaunchLive,
  onLaunchPresetRound,
}: DashboardViewProps) {
  const [chartView, setChartView] = useState<'Sessions' | 'By Track' | 'Timeline'>('Sessions');
  const [sessionPage, setSessionPage] = useState<number>(0);

  const effectiveReports = reports.length > 0 ? reports : INITIAL_REPORTS;

  const computedTotal = totalInterviewsCount ?? effectiveReports.length;
  const computedOverall =
    avgOverallScore ??
    Math.round(
      effectiveReports.reduce((acc, r) => acc + r.overallScore, 0) / effectiveReports.length
    );
  const computedTech =
    avgTechScore ??
    Math.round(
      effectiveReports.reduce((acc, r) => acc + r.categoryScores.technicalCorrectness, 0) /
        effectiveReports.length
    );
  const computedComm =
    avgCommScore ??
    Math.round(
      effectiveReports.reduce((acc, r) => acc + r.categoryScores.communication, 0) /
        effectiveReports.length
    );

  const avgPresentation = Math.round(
    effectiveReports.reduce((acc, r) => acc + r.categoryScores.presentation, 0) /
      effectiveReports.length
  );

  const totalQuestionsAnswered = useMemo(
    () => effectiveReports.reduce((acc, r) => acc + (r.qaBreakdown?.length || 1), 0),
    [effectiveReports]
  );

  // Score delta between most recent report and prior baseline
  const scoreDelta = useMemo(() => {
    if (effectiveReports.length < 2) return 4;
    return effectiveReports[0].overallScore - effectiveReports[1].overallScore;
  }, [effectiveReports]);

  // Sparkline points derived from actual chronological reports
  const sparklineData = useMemo(() => {
    const chrono = [...effectiveReports].reverse().slice(-8);
    if (chrono.length === 1) {
      return [
        { val: Math.max(40, chrono[0].overallScore - 6) },
        { val: Math.max(40, chrono[0].overallScore - 2) },
        { val: chrono[0].overallScore },
      ];
    }
    return chrono.map((r) => ({ val: r.overallScore }));
  }, [effectiveReports]);

  // Main stacked/grouped bar chart data from reports
  const sessionsChartData = useMemo(() => {
    const chrono = [...effectiveReports].reverse();
    return chrono.map((r, idx) => {
      const shortTopic = r.subTopic.split('&')[0].trim().slice(0, 11);
      return {
        label: `#${idx + 1} ${shortTopic}`,
        technical: r.categoryScores.technicalCorrectness,
        communication: r.categoryScores.communication,
        overall: r.overallScore,
        gapToHundred: Math.max(0, 100 - r.overallScore),
        mode: r.mode,
      };
    });
  }, [effectiveReports]);

  const byTrackChartData = useMemo(() => {
    const modes: InterviewMode[] = ['Technical', 'DSA', 'HR'];
    return modes.map((mode) => {
      const matching = effectiveReports.filter((r) => r.mode === mode);
      if (matching.length === 0) {
        return {
          label: mode,
          technical: 0,
          communication: 0,
          overall: 0,
          gapToHundred: 100,
          mode,
        };
      }
      const overall = Math.round(
        matching.reduce((s, r) => s + r.overallScore, 0) / matching.length
      );
      const technical = Math.round(
        matching.reduce((s, r) => s + r.categoryScores.technicalCorrectness, 0) / matching.length
      );
      const communication = Math.round(
        matching.reduce((s, r) => s + r.categoryScores.communication, 0) / matching.length
      );
      return {
        label: `${mode} (${matching.length})`,
        technical,
        communication,
        overall,
        gapToHundred: Math.max(0, 100 - overall),
        mode,
      };
    });
  }, [effectiveReports]);

  const timelineChartData = useMemo(() => {
    const chrono = [...effectiveReports].reverse();
    return chrono.map((r) => ({
      label: new Date(r.createdAt).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      }),
      technical: r.categoryScores.technicalCorrectness,
      communication: r.categoryScores.communication,
      overall: r.overallScore,
      gapToHundred: Math.max(0, 100 - r.overallScore),
      mode: r.mode,
    }));
  }, [effectiveReports]);

  const activeBarData =
    chartView === 'By Track'
      ? byTrackChartData
      : chartView === 'Timeline'
      ? timelineChartData
      : sessionsChartData;

  // Dynamic Track Distribution Donut
  const trackDistribution = useMemo(() => {
    const counts = {
      Technical: 0,
      DSA: 0,
      HR: 0,
      Coding: 0,
    };
    for (const r of effectiveReports) {
      counts[r.mode] = (counts[r.mode] || 0) + 1;
      if (r.codingSubmission) counts.Coding += 1;
    }
    const total = Math.max(1, counts.Technical + counts.DSA + counts.HR + counts.Coding);
    const items = [
      {
        name: 'Technical Core & Systems',
        count: counts.Technical,
        value: Math.round((counts.Technical / total) * 100),
        color: '#4079DA',
      },
      {
        name: 'DSA & Algorithms',
        count: counts.DSA,
        value: Math.round((counts.DSA / total) * 100),
        color: '#10B981',
      },
      {
        name: 'Coding Sandbox Rounds',
        count: counts.Coding,
        value: Math.round((counts.Coding / total) * 100),
        color: '#6366F1',
      },
      {
        name: 'Behavioral & HR STAR',
        count: counts.HR,
        value: Math.round((counts.HR / total) * 100),
        color: '#F59E0B',
      },
    ].filter((item) => item.value > 0);
    return items.length > 0
      ? items
      : [{ name: 'Technical Core', count: 1, value: 100, color: '#4079DA' }];
  }, [effectiveReports]);

  const weakestTrackTip = useMemo(() => {
    const sorted = [...effectiveReports].sort((a, b) => a.overallScore - b.overallScore);
    const lowest = sorted[0];
    if (!lowest) return 'Start a live 3D round to establish your skill baseline.';
    return `Focus area: ${lowest.subTopic} (${lowest.overallScore}/100) — review its post-interview action items.`;
  }, [effectiveReports]);

  // Semi-circle SVG arc length calculation for Communication gauge (radius 40 -> pi*40 ≈ 125.66)
  const commArcTotal = Math.PI * 40;
  const commArcFill = commArcTotal * (Math.max(0, Math.min(100, computedComm)) / 100);

  const displayedRounds =
    sessionPage === 0 ? RECOMMENDED_ROUNDS_PAGE_1 : RECOMMENDED_ROUNDS_PAGE_2;

  const handleRoundClick = (round: PresetRoundCard) => {
    if (onLaunchPresetRound) {
      onLaunchPresetRound(round.mode, round.topic, round.difficulty, round.personaId);
    } else if (onLaunchLive) {
      onLaunchLive();
    } else if (go) {
      go('live-room');
    }
  };

  return (
    <div className="w-full flex gap-5 sm:gap-6 items-start font-sans antialiased text-slate-800">
      {/* Left Floating Icon Rail */}
      <aside className="hidden lg:flex flex-col items-center gap-3.5 bg-white py-5 px-2.5 rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.04)] shrink-0 sticky top-24">
        <button
          type="button"
          onClick={() => go && go('dashboard')}
          title="Dashboard"
          className="w-10 h-10 rounded-2xl bg-[#4079DA] text-white flex items-center justify-center shadow-md shadow-blue-500/20 transition-transform hover:scale-105"
        >
          <LayoutDashboard className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => go && go('reports')}
          title="Reports & History"
          className="w-10 h-10 rounded-2xl text-slate-400 hover:text-slate-800 hover:bg-slate-100/70 flex items-center justify-center transition-colors"
        >
          <FileText className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => go && go('coding')}
          title="DSA Coding IDE"
          className="w-10 h-10 rounded-2xl text-slate-400 hover:text-slate-800 hover:bg-slate-100/70 flex items-center justify-center transition-colors"
        >
          <Code2 className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => (onLaunchLive ? onLaunchLive() : go && go('live-room'))}
          title="Live 3D AI Interview"
          className="w-10 h-10 rounded-2xl text-slate-400 hover:text-slate-800 hover:bg-slate-100/70 flex items-center justify-center transition-colors"
        >
          <Bot className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => go && go('ai-coach')}
          title="AI Coach & Prep Lab"
          className="w-10 h-10 rounded-2xl text-slate-400 hover:text-slate-800 hover:bg-slate-100/70 flex items-center justify-center transition-colors"
        >
          <Sparkles className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => go && go('profile')}
          title="Account & Practice Streak"
          className="w-10 h-10 rounded-2xl text-slate-400 hover:text-amber-500 hover:bg-amber-50 flex items-center justify-center transition-colors"
        >
          <Flame className="w-5 h-5" />
        </button>

        <div className="w-6 h-px bg-slate-200/80 my-1" />

        <button
          type="button"
          onClick={() => go && go('setup')}
          title="Configure Interview"
          className="w-10 h-10 rounded-2xl text-slate-400 hover:text-slate-800 hover:bg-slate-100/70 flex items-center justify-center transition-colors"
        >
          <Sliders className="w-5 h-5" />
        </button>
      </aside>

      {/* Main Right Canvas */}
      <div className="flex-1 min-w-0 bg-[#F8FAFC] text-[#363636] rounded-2xl sm:rounded-3xl p-3.5 sm:p-6 lg:p-8 border border-slate-200/90 shadow-sm space-y-5 sm:space-y-6">
        {/* Top Header Bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 sm:gap-4 pb-1 sm:pb-2">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="w-8 sm:w-9 h-8 sm:h-9 rounded-xl bg-gradient-to-tr from-[#4079DA] to-[#5E93E6] flex items-center justify-center shadow-md shadow-blue-500/15 shrink-0">
              <Activity className="w-4 sm:w-5 h-4 sm:h-5 text-white" />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#152A4C]">
                Interview Readiness Dashboard
              </h1>
              <p className="text-xs text-slate-500">
                Real-time summary across {computedTotal} completed sessions &amp; {totalQuestionsAnswered} evaluated questions
              </p>
            </div>
          </div>

          {/* Quick Launch & Profile Actions */}
          <div className="flex items-center gap-2 sm:gap-3">
            {go && (
              <div className="flex items-center gap-1.5 sm:gap-2">
                <button
                  type="button"
                  onClick={() => (onLaunchLive ? onLaunchLive() : go('live-room'))}
                  className="px-2.5 sm:px-4 py-1.5 sm:py-2 rounded-full bg-[#4079DA] text-white text-xs font-semibold hover:bg-[#3164BC] transition-colors shadow-xs flex items-center gap-1 sm:gap-1.5 shrink-0"
                  title="Launch Live 3D Interviewer Room"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span className="hidden sm:inline">Launch Live 3D</span>
                  <span className="sm:hidden text-[11px]">Live 3D</span>
                </button>
                <button
                  type="button"
                  onClick={() => go('coding')}
                  className="px-2.5 sm:px-3.5 py-1.5 sm:py-2 rounded-full bg-white border border-slate-200 text-[#152A4C] text-xs font-semibold hover:bg-slate-50 transition-colors flex items-center gap-1 sm:gap-1.5 shrink-0"
                  title="DSA Sandbox"
                >
                  <Code2 className="w-3.5 h-3.5 text-[#4079DA]" />
                  <span className="hidden md:inline">DSA Sandbox</span>
                  <span className="md:hidden text-[11px]">DSA</span>
                </button>
                <button
                  type="button"
                  onClick={() => go('profile')}
                  className="px-2.5 sm:px-3.5 py-1.5 sm:py-2 rounded-full bg-[#EBF1FD] border border-blue-200 text-[#152A4C] text-xs font-semibold hover:bg-blue-100 transition-colors flex items-center gap-1 sm:gap-1.5 shadow-2xs shrink-0"
                  title="Account & Practice Streak"
                >
                  <Flame className="w-3.5 h-3.5 text-amber-500 fill-current" />
                  <span className="hidden md:inline">Practice Streak</span>
                  <span className="md:hidden text-[11px]">Streak</span>
                </button>
              </div>
            )}

            <div
              onClick={() => go && go('profile')}
              className="flex items-center gap-2 bg-white pl-1.5 pr-2.5 sm:pr-4 py-1 sm:py-1.5 rounded-full border border-slate-200/80 shadow-2xs cursor-pointer hover:border-[#4079DA]/40 transition-all shrink-0"
              title="Open Account & Practice Streak"
            >
              <div className="w-7 sm:w-8 h-7 sm:h-8 rounded-full bg-[#152A4C] flex items-center justify-center text-white text-xs font-bold tracking-tight shadow-sm shrink-0">
                {(candidateName || 'iX').slice(0, 2).toUpperCase()}
              </div>
              <div className="flex items-center gap-1">
                <span className="text-xs sm:text-sm font-semibold text-[#152A4C] max-w-[90px] sm:max-w-none truncate">
                  {candidateName || 'Candidate'}
                </span>
                <ChevronDown className="w-3.5 sm:w-4 h-3.5 sm:h-4 text-slate-400" />
              </div>
            </div>
          </div>
        </header>

        {/* Row 1: 4 Real Interview KPI Cards */}
        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 sm:gap-4 lg:gap-5">
          {/* Card 1: Completed Interviews */}
          <div className="bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-5 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100 flex flex-col justify-between hover:shadow-md transition-shadow">
            <div className="flex items-center justify-between mb-3 sm:mb-4">
              <span className="text-xs sm:text-[13px] font-medium text-slate-600">
                Interviews Completed
              </span>
              <div className="w-6 h-6 rounded-full border border-slate-200 flex items-center justify-center text-[#4079DA]">
                <CheckCircle2 className="w-3.5 h-3.5" />
              </div>
            </div>

            <div className="flex items-end justify-between">
              <div>
                <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 font-mono tabular-nums">
                  {computedTotal}
                </div>
                <div className="flex items-center gap-1 text-xs font-medium text-[#16a34a] mt-1.5">
                  <TrendingUp className="w-3.5 h-3.5" />
                  <span>{totalQuestionsAnswered} questions evaluated</span>
                </div>
              </div>

              <div className="flex items-end gap-1.5 h-10 sm:h-11 pb-1 shrink-0">
                {effectiveReports.slice(0, 6).reverse().map((r, i) => (
                  <span
                    key={r.id || i}
                    className="w-1.5 bg-[#98d89e] rounded-full"
                    style={{ height: `${Math.max(25, Math.min(100, r.overallScore))}%` }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Card 2: Avg. Overall Score */}
          <div className="bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-5 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100 flex flex-col justify-between hover:shadow-md transition-shadow">
            <div className="flex items-center justify-between mb-3 sm:mb-4">
              <span className="text-xs sm:text-[13px] font-medium text-slate-600">
                Avg. Overall Score
              </span>
              <div className="w-6 h-6 rounded-full border border-slate-200 flex items-center justify-center text-indigo-500">
                <Target className="w-3.5 h-3.5" />
              </div>
            </div>

            <div className="flex items-end justify-between">
              <div>
                <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 font-mono tabular-nums">
                  {computedOverall}
                  <span className="text-sm font-normal text-slate-400">/100</span>
                </div>
                <div
                  className={`flex items-center gap-1 text-xs font-medium mt-1.5 ${
                    scoreDelta >= 0 ? 'text-[#16a34a]' : 'text-amber-600'
                  }`}
                >
                  {scoreDelta >= 0 ? (
                    <TrendingUp className="w-3.5 h-3.5" />
                  ) : (
                    <TrendingDown className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {scoreDelta >= 0 ? `+${scoreDelta}` : scoreDelta} pts latest turn
                  </span>
                </div>
              </div>

              <div className="w-20 sm:w-24 h-10 sm:h-11 shrink-0">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={sparklineData}>
                    <defs>
                      <linearGradient id="scoreTrendGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#4079DA" stopOpacity={0.35} />
                        <stop offset="100%" stopColor="#4079DA" stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <Area
                      type="monotone"
                      dataKey="val"
                      stroke="#4079DA"
                      strokeWidth={2}
                      fill="url(#scoreTrendGrad)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Card 3: Technical Correctness */}
          <div className="bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-5 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100 flex flex-col justify-between hover:shadow-md transition-shadow">
            <div className="flex items-center justify-between mb-3 sm:mb-4">
              <span className="text-xs sm:text-[13px] font-medium text-slate-600">
                Technical Accuracy
              </span>
              <div className="w-6 h-6 rounded-full border border-slate-200 flex items-center justify-center text-violet-500">
                <Code2 className="w-3.5 h-3.5" />
              </div>
            </div>

            <div className="flex items-end justify-between">
              <div>
                <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 font-mono tabular-nums">
                  {computedTech}%
                </div>
                <div className="flex items-center gap-1 text-xs font-medium text-[#4079DA] mt-1.5">
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{personas.length} active AI personas</span>
                </div>
              </div>

              <div className="flex items-end gap-1 h-10 sm:h-11 pb-1 shrink-0">
                {effectiveReports.slice(0, 7).reverse().map((r, i) => (
                  <span
                    key={r.id || i}
                    className="w-1.5 bg-violet-400 rounded-full"
                    style={{
                      height: `${Math.max(25, Math.min(100, r.categoryScores.technicalCorrectness))}%`,
                    }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Card 4: Communication & Presentation */}
          <div className="bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-5 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100 flex flex-col justify-between hover:shadow-md transition-shadow">
            <div className="flex items-center justify-between mb-3 sm:mb-4">
              <span className="text-xs sm:text-[13px] font-medium text-slate-600">
                Communication &amp; Pacing
              </span>
              <div className="w-6 h-6 rounded-full border border-slate-200 flex items-center justify-center text-slate-500">
                <Clock className="w-3.5 h-3.5" />
              </div>
            </div>

            <div className="flex items-end justify-between">
              <div>
                <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 font-mono tabular-nums">
                  {computedComm}%
                </div>
                <div className="flex items-center gap-1 text-xs font-medium text-emerald-600 mt-1.5">
                  <span>Framing avg {avgPresentation}%</span>
                </div>
              </div>

              <div className="relative w-18 sm:w-20 h-10 sm:h-11 flex items-end justify-center overflow-hidden shrink-0">
                <svg viewBox="0 0 100 50" className="w-18 sm:w-20 h-9 sm:h-10">
                  <path
                    d="M 10 50 A 40 40 0 0 1 90 50"
                    fill="none"
                    stroke="#eef2f6"
                    strokeWidth="8"
                    strokeLinecap="round"
                  />
                  <path
                    d="M 10 50 A 40 40 0 0 1 90 50"
                    fill="none"
                    stroke="#4079DA"
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeDasharray={`${commArcFill} ${commArcTotal}`}
                  />
                </svg>
                <div className="absolute bottom-0 w-5 sm:w-6 h-5 sm:h-6 rounded-full bg-white shadow-xs border border-slate-100 flex items-center justify-center text-[#4079DA]">
                  <Clock className="w-3 sm:w-3.5 h-3 sm:h-3.5" />
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Row 2: Performance Score Trend (Left 8 cols) & Track Breakdown Donut (Right 4 cols) */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-6">
          <div className="lg:col-span-8 bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-6 lg:p-7 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100 flex flex-col justify-between">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 sm:mb-6">
              <div>
                <h2 className="text-base sm:text-lg font-bold text-[#152A4C] tracking-tight">
                  Performance Score &amp; Category Breakdown
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Technical accuracy vs. communication pacing across your evaluated sessions
                </p>
              </div>

              <div className="bg-[#f1f3f7] p-1 rounded-full flex items-center gap-1">
                {(['Sessions', 'By Track', 'Timeline'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setChartView(tab)}
                    className={`px-3.5 py-1 text-xs rounded-full font-medium transition-all ${
                      chartView === tab
                        ? 'bg-white text-[#152A4C] font-semibold shadow-xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>

            <div className="h-[220px] sm:h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={activeBarData}
                  margin={{ top: 10, right: 8, left: -20, bottom: 0 }}
                  barSize={20}
                >
                  <XAxis
                    dataKey="label"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: '#64748b', fontSize: 11, fontWeight: 500 }}
                    dy={6}
                  />
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: '#94a3b8', fontSize: 11 }}
                    domain={[0, 100]}
                    ticks={[0, 25, 50, 75, 100]}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(241, 245, 249, 0.7)' }}
                    content={({ active, payload }) => {
                      if (active && payload && payload.length) {
                        const data = payload[0].payload;
                        return (
                          <div className="bg-[#152A4C] text-white px-3.5 py-2.5 rounded-2xl shadow-xl text-xs space-y-1">
                            <p className="font-semibold text-slate-100">
                              {data.label} ({data.mode})
                            </p>
                            <div className="flex items-center gap-2">
                              <span className="w-2 h-2 rounded-full bg-[#4079DA]" />
                              <span>Technical: {data.technical}/100</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="w-2 h-2 rounded-full bg-[#98d89e]" />
                              <span>Communication: {data.communication}/100</span>
                            </div>
                            <div className="pt-1 border-t border-slate-700/60 font-semibold text-sky-300">
                              Overall: {data.overall}/100
                            </div>
                          </div>
                        );
                      }
                      return null;
                    }}
                  />
                  <Bar
                    dataKey="technical"
                    name="Technical"
                    fill="#4079DA"
                    radius={[6, 6, 0, 0]}
                  />
                  <Bar
                    dataKey="communication"
                    name="Communication"
                    fill="#98d89e"
                    radius={[6, 6, 0, 0]}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Track Distribution Donut Card */}
          <div className="lg:col-span-4 bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-6 lg:p-7 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100 flex flex-col justify-between">
            <div>
              <h2 className="text-base sm:text-lg font-bold text-[#152A4C] tracking-tight mb-1">
                Interview Track Breakdown
              </h2>
              <p className="text-xs text-slate-400">
                Distribution across completed evaluation rounds
              </p>
            </div>

            <div className="relative w-full h-[170px] sm:h-[180px] flex items-center justify-center my-1 sm:my-2">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={trackDistribution}
                    cx="50%"
                    cy="50%"
                    innerRadius={54}
                    outerRadius={78}
                    paddingAngle={4}
                    cornerRadius={6}
                    dataKey="value"
                  >
                    {trackDistribution.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} stroke="none" />
                    ))}
                  </Pie>
                </PieChart>
              </ResponsiveContainer>

              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className="w-10 sm:w-11 h-10 sm:h-11 rounded-full bg-white shadow-2xs border border-slate-100 flex items-center justify-center text-[#4079DA]">
                  <Briefcase className="w-4 sm:w-5 h-4 sm:h-5" />
                </div>
              </div>
            </div>

            <div className="space-y-2 mt-1">
              {trackDistribution.map((item) => (
                <div
                  key={item.name}
                  className="flex items-center justify-between text-xs font-medium"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="text-slate-600 truncate max-w-[160px] sm:max-w-[190px]">
                      {item.name}
                    </span>
                  </div>
                  <span className="font-semibold text-[#152A4C] shrink-0 ml-2 font-mono">
                    {item.value}%
                  </span>
                </div>
              ))}
            </div>

            <div className="mt-4 bg-[#EBF1FD] border border-blue-200 rounded-2xl p-3 flex items-center gap-2.5">
              <div className="w-6 h-6 rounded-full bg-white flex items-center justify-center text-[#4079DA] shadow-2xs shrink-0">
                <Sparkles className="w-3.5 h-3.5" />
              </div>
              <p className="text-xs font-medium text-[#152A4C] leading-tight">
                {weakestTrackTip}
              </p>
            </div>
          </div>
        </section>

        {/* Row 3: Recommended Mock Interview Rounds (Clickable Launchers) */}
        <section className="bg-white rounded-2xl sm:rounded-3xl p-4 sm:p-6 lg:p-7 shadow-[0_4px_20px_-4px_rgba(15,23,42,0.03)] border border-slate-100">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4 sm:mb-5">
            <div>
              <h2 className="text-base sm:text-lg font-bold text-[#152A4C] tracking-tight">
                Recommended Interview Rounds
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Click any round below to launch directly into the 3D AI Interviewer Room
              </p>
            </div>

            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Previous round presets"
                  onClick={() => setSessionPage(0)}
                  disabled={sessionPage === 0}
                  className={`w-7 h-7 rounded-full border border-slate-200 flex items-center justify-center transition-colors ${
                    sessionPage === 0
                      ? 'text-slate-300 border-slate-100 cursor-not-allowed'
                      : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label="Next round presets"
                  onClick={() => setSessionPage(1)}
                  disabled={sessionPage === 1}
                  className={`w-7 h-7 rounded-full border border-slate-200 flex items-center justify-center transition-colors ${
                    sessionPage === 1
                      ? 'text-slate-300 border-slate-100 cursor-not-allowed'
                      : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>

              <button
                type="button"
                onClick={() => go && go('reports')}
                className="flex items-center gap-1 text-xs font-semibold text-[#152A4C] hover:text-[#4079DA] transition-colors ml-1"
              >
                <span>View reports</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5 sm:gap-4">
            {displayedRounds.map((round) => (
              <button
                key={round.id}
                type="button"
                onClick={() => handleRoundClick(round)}
                className="text-left border border-slate-200/80 rounded-2xl p-4 bg-[#fbfcfd] hover:bg-white hover:shadow-[0_6px_20px_-4px_rgba(64,121,218,0.16)] hover:border-[#4079DA]/50 transition-all flex flex-col justify-between group"
              >
                <div className="flex items-start justify-between gap-3 mb-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className="w-10 h-10 rounded-xl flex items-center justify-center text-white font-bold text-xs shadow-2xs shrink-0"
                      style={{ backgroundColor: round.accentColor }}
                    >
                      {round.mode}
                    </div>
                    <div className="min-w-0">
                      <h3 className="font-bold text-[#152A4C] text-sm leading-tight truncate group-hover:text-[#4079DA] transition-colors">
                        {round.title}
                      </h3>
                      <p className="text-xs text-slate-500 font-normal mt-0.5 truncate">
                        {round.topic} · {round.difficulty}
                      </p>
                    </div>
                  </div>
                  <Play className="w-4 h-4 text-slate-400 group-hover:text-[#4079DA] shrink-0 mt-1 transition-colors" />
                </div>

                <div className="space-y-1.5 pt-3 border-t border-slate-100 w-full">
                  <div className="flex items-center justify-between text-xs text-slate-600 font-medium">
                    <span className="truncate">{round.interviewerName}</span>
                    <span className="font-mono text-[11px] text-[#4079DA]">{round.estMinutes}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">{round.interviewerRole}</div>
                </div>
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
