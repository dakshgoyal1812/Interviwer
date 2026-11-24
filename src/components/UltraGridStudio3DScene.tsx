import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Application } from '@splinetool/runtime';
import {
  RotateCcw,
  Sparkles,
  Info,
  Layers,
  Volume2,
  Maximize2,
  Eye,
  EyeOff,
  CheckCircle2,
} from 'lucide-react';
import { InterviewerPersona } from '../data/seedData';
import { InterviewerState, MoodTag } from '../utils/interviewRules';
import { audioLipSyncBridge } from '../utils/audioLipSyncBridge';

export interface UltraGridStudio3DSceneProps {
  persona?: InterviewerPersona;
  interviewerState?: InterviewerState;
  moodTag?: MoodTag;
  lipSyncVolume?: number;
  onModelStatusChange?: (status: string) => void;
  className?: string;
}

interface PointOfInterest {
  id: string;
  name: string;
  title: string;
  category: string;
  description: string;
  badge: string;
}

const STUDIO_HOTSPOTS: PointOfInterest[] = [
  {
    id: 'desk',
    name: 'Workstation',
    title: 'Developer Production Desk',
    category: 'Hardware & Code',
    description: 'High-performance workspace equipped with wide color-calibrated display, mechanical keyboard, and active engineering terminal.',
    badge: 'Code Terminal',
  },
  {
    id: 'bookshelf',
    name: 'Archive & Docs',
    title: 'Creative Engineering Library',
    category: 'Reference & Architecture',
    description: 'System design binders, distributed systems literature, and creative technology case studies from Copenhagen.',
    badge: 'System Design',
  },
  {
    id: 'guitar',
    name: 'Sound Studio',
    title: 'Acoustic Guitar & Audio Lounge',
    category: 'Audio & Acoustics',
    description: 'Fender acoustic studio piece for acoustic tests, rhythm calibration, and mental reset between deep technical interviews.',
    badge: 'Audio Lab',
  },
  {
    id: 'lounge',
    name: 'Yellow Armchair',
    title: 'Candidate Reflection Lounge',
    category: 'Relaxation & Discussion',
    description: 'Warm mid-century velvet armchair positioned for casual culture-fit conversations and behavioral retrospectives.',
    badge: 'Culture Fit',
  },
  {
    id: 'mailbox',
    name: 'Dispatch Mailbox',
    title: 'Project Submission Portal',
    category: 'Submissions',
    description: 'Automated evaluation pipeline slot where completed technical take-homes and coding challenges are delivered.',
    badge: 'Code Dispatch',
  },
  {
    id: 'sports',
    name: 'Athletics Corner',
    title: 'Tennis & Endurance Gear',
    category: 'Focus & Stamina',
    description: 'Endurance gear reflecting long-haul problem solving, grit, and precision execution in high-stakes environments.',
    badge: 'Endurance',
  },
];

export const UltraGridStudio3DScene: React.FC<UltraGridStudio3DSceneProps> = ({
  persona,
  interviewerState = 'idle',
  moodTag = 'neutral',
  lipSyncVolume = 0,
  onModelStatusChange,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const appRef = useRef<Application | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [iconVis, setIconVis] = useState<boolean>(true);
  const [activeHotspot, setActiveHotspot] = useState<PointOfInterest | null>(null);
  const [liveVolume, setLiveVolume] = useState<number>(0);

  // Poll zero-latency audio bridge for visual reactivity
  useEffect(() => {
    let animId = 0;
    const updateAudioVol = () => {
      const frame = audioLipSyncBridge.getFrame();
      const vol = frame.active ? frame.volume : lipSyncVolume;
      setLiveVolume(vol);
      animId = requestAnimationFrame(updateAudioVol);
    };
    animId = requestAnimationFrame(updateAudioVol);
    return () => cancelAnimationFrame(animId);
  }, [lipSyncVolume]);

  // Initialize Spline Application
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let unmounted = false;
    const app = new Application(canvas);
    appRef.current = app;

    setIsLoading(true);
    setLoadError(null);
    onModelStatusChange?.('Loading ULTRAGRID Creative Studio 3D scene...');

    // Try local asset first, then remote CDN
    const primaryUrl = '/models/ultragrid-room.splinecode';
    const fallbackUrl = 'https://prod.spline.design/KulznjKEU9TVD98k/scene.splinecode';

    const loadScene = async () => {
      try {
        await app.load(primaryUrl);
        if (unmounted) return;
        setIsLoading(false);
        app.setVariable('IconVis', true);
        onModelStatusChange?.('ULTRAGRID Copenhagen Studio 3D Active');
      } catch (err) {
        console.warn('Local splinecode load failed, falling back to remote CDN:', err);
        try {
          await app.load(fallbackUrl);
          if (unmounted) return;
          setIsLoading(false);
          app.setVariable('IconVis', true);
          onModelStatusChange?.('ULTRAGRID Copenhagen Studio 3D Active (Cloud)');
        } catch (fallbackErr: any) {
          if (unmounted) return;
          console.error('Failed to load Spline 3D room:', fallbackErr);
          setLoadError(fallbackErr?.message || 'Failed to load 3D studio scene');
          setIsLoading(false);
          onModelStatusChange?.('3D Studio load error');
        }
      }
    };

    loadScene();

    // Spline mouse event listener for interactive 3D objects
    const handleSplineMouseDown = (e: any) => {
      const targetName = e?.target?.name?.toLowerCase() || '';
      const matched = STUDIO_HOTSPOTS.find(
        (h) => targetName.includes(h.id) || targetName.includes(h.name.toLowerCase())
      );
      if (matched) {
        setActiveHotspot(matched);
      }
    };

    app.addEventListener('mouseDown', handleSplineMouseDown);

    return () => {
      unmounted = true;
      try {
        app.removeEventListener('mouseDown', handleSplineMouseDown);
        app.dispose();
      } catch {
        /* ignore dispose error */
      }
      appRef.current = null;
    };
  }, [onModelStatusChange]);

  // Toggle Points of Interest visibility (matches ultragrid.studio button)
  const handleToggleIconVis = useCallback(() => {
    const next = !iconVis;
    setIconVis(next);
    if (appRef.current) {
      try {
        appRef.current.setVariable('IconVis', next);
      } catch (e) {
        console.warn('Could not set IconVis variable on Spline scene:', e);
      }
    }
  }, [iconVis]);

  const handleSelectHotspot = (hotspot: PointOfInterest) => {
    setActiveHotspot((prev) => (prev?.id === hotspot.id ? null : hotspot));
  };

  return (
    <div className={`relative w-full h-full overflow-hidden bg-[#18181b] select-none ${className}`}>
      {/* 3D Canvas element rendered by @splinetool/runtime */}
      <canvas
        id="canvas3d"
        ref={canvasRef}
        data-testid="ultragrid-3d-canvas"
        className="w-full h-full block cursor-grab active:cursor-grabbing outline-hidden"
      />

      {/* Loading Overlay */}
      {isLoading && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#111318]/90 backdrop-blur-sm text-white space-y-3">
          <div className="relative w-12 h-12">
            <div className="absolute inset-0 rounded-full border-2 border-orange-500/20 animate-ping" />
            <div className="w-12 h-12 rounded-full border-2 border-t-orange-500 border-r-transparent border-b-orange-500/40 border-l-transparent animate-spin" />
          </div>
          <div className="text-center space-y-1">
            <p className="text-sm font-semibold tracking-wide text-orange-400">
              Loading ULTRAGRID Creative Studio
            </p>
            <p className="text-xs text-slate-400">
              Copenhagen 3D Developer Room · Spline / Three.js
            </p>
          </div>
        </div>
      )}

      {/* Load Error Fallback */}
      {loadError && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-red-950/40 backdrop-blur-md p-6 text-center text-white space-y-3">
          <div className="p-3 bg-red-500/20 border border-red-500/30 rounded-2xl text-red-400">
            <Info className="w-6 h-6" />
          </div>
          <p className="text-sm font-bold text-red-200">Could not initialize 3D Studio model</p>
          <p className="text-xs text-red-300/80 max-w-md font-mono">{loadError}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-4 py-2 bg-red-600 hover:bg-red-500 text-xs font-semibold rounded-xl transition-all"
          >
            Retry Loading
          </button>
        </div>
      )}

      {/* Top Left Studio Branding Badge */}
      <div className="absolute top-3 left-3 z-10 flex items-center gap-2 bg-[#090a0f]/85 backdrop-blur-md border border-white/10 text-white rounded-xl px-3 py-1.5 shadow-lg">
        <div className="w-2 h-2 rounded-full bg-orange-500 animate-pulse" />
        <div className="flex flex-col">
          <span className="text-[11px] font-bold tracking-wider uppercase text-orange-400 flex items-center gap-1.5">
            ULTRAGRID Studio
            <span className="text-[9px] px-1.5 py-0.2 bg-orange-500/20 text-orange-300 rounded font-mono lowercase">
              3d model
            </span>
          </span>
          <span className="text-[10px] text-slate-400">
            Creative Developer Room · Copenhagen
          </span>
        </div>
      </div>

      {/* Top Right Live Audio / Speaking Indicator */}
      {liveVolume > 0.05 && (
        <div className="absolute top-3 right-3 z-10 flex items-center gap-2 bg-orange-500/90 text-white px-3 py-1.5 rounded-xl shadow-lg backdrop-blur-sm animate-pulse text-xs font-semibold">
          <Volume2 className="w-3.5 h-3.5" />
          <span>Interviewer Speaking ({Math.round(liveVolume * 100)}%)</span>
        </div>
      )}

      {/* Hotspots Quick Chips (Top Center / Under Badge) */}
      <div className="absolute top-14 left-3 right-3 z-10 flex items-center gap-1.5 overflow-x-auto no-scrollbar pointer-events-auto py-1">
        {STUDIO_HOTSPOTS.map((h) => {
          const isSelected = activeHotspot?.id === h.id;
          return (
            <button
              key={h.id}
              type="button"
              onClick={() => handleSelectHotspot(h)}
              className={`px-2.5 py-1 text-[10px] font-medium rounded-lg whitespace-nowrap transition-all border ${
                isSelected
                  ? 'bg-orange-500 text-white border-orange-400 shadow-md scale-105'
                  : 'bg-black/60 hover:bg-black/80 text-slate-200 border-white/10 backdrop-blur-md'
              }`}
            >
              {h.name}
            </button>
          );
        })}
      </div>

      {/* Selected Hotspot Detail Card Popover */}
      {activeHotspot && (
        <div className="absolute bottom-16 left-3 right-3 sm:right-auto sm:max-w-xs z-10 bg-black/85 backdrop-blur-md border border-orange-500/40 text-white rounded-2xl p-3.5 shadow-2xl animate-in fade-in slide-in-from-bottom-2 duration-200">
          <div className="flex items-start justify-between gap-2 mb-1">
            <div>
              <span className="text-[10px] font-mono text-orange-400 uppercase tracking-wider block">
                {activeHotspot.category}
              </span>
              <h4 className="text-sm font-bold text-white">{activeHotspot.title}</h4>
            </div>
            <button
              type="button"
              onClick={() => setActiveHotspot(null)}
              className="text-slate-400 hover:text-white text-xs px-1.5 py-0.5 rounded bg-white/10"
            >
              ✕
            </button>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed mb-2.5">
            {activeHotspot.description}
          </p>
          <div className="flex items-center justify-between text-[11px] text-orange-300 bg-orange-950/40 px-2.5 py-1 rounded-lg border border-orange-500/20">
            <span className="flex items-center gap-1 font-semibold">
              <CheckCircle2 className="w-3 h-3 text-orange-400" />
              {activeHotspot.badge}
            </span>
            <span className="text-[10px] text-slate-400">Interactive Hotspot</span>
          </div>
        </div>
      )}

      {/* Bottom Right: EXACT "Hide the points of interest" Toggle Button from ULTRAGRID */}
      <div className="absolute bottom-3 right-3 z-10 flex items-center gap-2">
        <button
          type="button"
          onClick={handleToggleIconVis}
          className="iconvis px-4 py-2 bg-[#FF5C00] hover:bg-[#e65200] active:scale-95 text-white text-xs font-bold rounded-lg shadow-lg shadow-orange-950/50 transition-all flex items-center gap-2 border border-orange-400/40 cursor-pointer"
          title="Toggle interactive 3D points of interest in the room"
        >
          {iconVis ? (
            <>
              <EyeOff className="w-3.5 h-3.5" />
              <span>Hide the points of interest</span>
            </>
          ) : (
            <>
              <Eye className="w-3.5 h-3.5" />
              <span>Show the points of interest</span>
            </>
          )}
        </button>
      </div>

      {/* Bottom Left Camera Instructions */}
      <div className="absolute bottom-3 left-3 z-10 hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 text-[10px] text-slate-400 pointer-events-none">
        <span>Click & drag to rotate</span>
        <span>•</span>
        <span>Scroll to zoom</span>
        <span>•</span>
        <span>Right-click to pan</span>
      </div>
    </div>
  );
};
