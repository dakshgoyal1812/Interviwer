import React from 'react';
import { Sliders, RotateCcw, Sparkles, X } from 'lucide-react';
import {
  DEFAULT_VRM_MOTION_CONFIG,
  VrmLayerToggles,
  VrmMotionConfig,
  VrmMotionTelemetry,
} from '../utils/vrmMotionController';
import { GestureTag } from '../utils/interviewRules';

export interface VrmDebugPanelProps {
  open: boolean;
  onToggleOpen: () => void;
  config: VrmMotionConfig;
  onChangeConfig: React.Dispatch<React.SetStateAction<VrmMotionConfig>>;
  telemetry: VrmMotionTelemetry | null;
  onTriggerGesture: (gesture: GestureTag) => void;
  onResetPose: () => void;
}

const LAYER_LABELS: Array<{ key: keyof VrmLayerToggles; label: string; owner: string }> = [
  { key: 'mixer', label: 'Mixer Clip', owner: 'arms' },
  { key: 'breathing', label: 'Breathing', owner: 'spine' },
  { key: 'idleHead', label: 'Idle Head', owner: 'head (<=1.5°)' },
  { key: 'eventGestures', label: 'Event Nods/Tilts', owner: 'head (events)' },
  { key: 'lookAt', label: 'LookAt Camera', owner: 'eyes' },
];

export const VrmDebugPanel: React.FC<VrmDebugPanelProps> = ({
  open,
  onToggleOpen,
  config,
  onChangeConfig,
  telemetry,
  onTriggerGesture,
  onResetPose,
}) => {
  const toggleLayer = (key: keyof VrmLayerToggles) => {
    onChangeConfig((prev) => ({
      ...prev,
      layers: {
        ...prev.layers,
        [key]: !prev.layers[key],
      },
    }));
  };

  const setNumeric = (
    key: Exclude<keyof VrmMotionConfig, 'layers'>,
    value: number
  ) => {
    onChangeConfig((prev) => ({
      ...prev,
      [key]: value,
    }));
  };

  return (
    <div
      className="absolute top-12 sm:top-13 right-2.5 sm:right-3 z-20 flex flex-col items-end gap-1.5"
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      {!open ? (
        <button
          type="button"
          data-testid="vrm-debug-toggle"
          onClick={onToggleOpen}
          className="px-2.5 py-1.5 rounded-xl bg-slate-900/85 hover:bg-slate-900 text-slate-100 border border-slate-700/80 shadow-md backdrop-blur-md text-[11px] font-semibold flex items-center gap-1.5 transition-colors"
          title="Open VRM Rig & Motion Debug Controls"
        >
          <Sliders className="w-3.5 h-3.5 text-sky-400" />
          <span>Rig Debug</span>
        </button>
      ) : (
        <div
          data-testid="vrm-debug-panel"
          className="w-72 sm:w-80 max-h-[300px] sm:max-h-[350px] overflow-y-auto rounded-2xl bg-slate-950/92 text-slate-100 border border-slate-700/80 shadow-2xl backdrop-blur-md p-3 space-y-3 text-[11px]"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
            <div className="flex items-center gap-1.5 font-bold text-slate-100">
              <Sliders className="w-3.5 h-3.5 text-sky-400" />
              <span>VRM Motion Debug</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="vrm-debug-reset-defaults"
                onClick={() => {
                  onChangeConfig(DEFAULT_VRM_MOTION_CONFIG);
                  onResetPose();
                }}
                className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] flex items-center gap-1"
                title="Reset all sliders and pose to defaults"
              >
                <RotateCcw className="w-2.5 h-2.5" />
                <span>Reset</span>
              </button>
              <button
                type="button"
                data-testid="vrm-debug-close"
                onClick={onToggleOpen}
                className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white"
                aria-label="Close Rig Debug"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Per-Layer Toggles */}
          <div className="space-y-1.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
              Per-Layer Toggles (1 Owner / Bone)
            </div>
            <div className="grid grid-cols-1 gap-1">
              {LAYER_LABELS.map(({ key, label, owner }) => {
                const enabled = config.layers[key];
                return (
                  <label
                    key={key}
                    className="flex items-center justify-between px-2 py-1 rounded-lg bg-slate-900/90 border border-slate-800 cursor-pointer hover:border-slate-700"
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        data-testid={`layer-toggle-${key}`}
                        checked={enabled}
                        onChange={() => toggleLayer(key)}
                        className="accent-sky-400 rounded"
                      />
                      <span className="font-medium text-slate-200">{label}</span>
                    </div>
                    <span className="font-mono text-[10px] text-slate-400">{owner}</span>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Sliders */}
          <div className="space-y-2 border-t border-slate-800 pt-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
              Motion Parameters
            </div>

            <SliderRow
              id="idleHeadAmplitudeDeg"
              label="Idle Head Amp"
              value={config.idleHeadAmplitudeDeg}
              min={0}
              max={1.5}
              step={0.05}
              unit="°"
              onChange={(v) => setNumeric('idleHeadAmplitudeDeg', v)}
            />
            <SliderRow
              id="idleHeadFreqHz"
              label="Idle Head Freq"
              value={config.idleHeadFreqHz}
              min={0.1}
              max={0.3}
              step={0.01}
              unit=" Hz"
              onChange={(v) => setNumeric('idleHeadFreqHz', v)}
            />
            <SliderRow
              id="headSlerpSpeed"
              label="Head Slerp"
              value={config.headSlerpSpeed}
              min={1}
              max={15}
              step={0.5}
              unit=""
              onChange={(v) => setNumeric('headSlerpSpeed', v)}
            />
            <SliderRow
              id="lookAtDeadzoneDeg"
              label="LookAt Deadzone"
              value={config.lookAtDeadzoneDeg}
              min={0}
              max={6}
              step={0.25}
              unit="°"
              onChange={(v) => setNumeric('lookAtDeadzoneDeg', v)}
            />
            <SliderRow
              id="lookAtMaxYawDeg"
              label="LookAt Max Yaw"
              value={config.lookAtMaxYawDeg}
              min={0}
              max={15}
              step={0.5}
              unit="°"
              onChange={(v) => setNumeric('lookAtMaxYawDeg', v)}
            />
            <SliderRow
              id="lookAtMaxPitchDeg"
              label="LookAt Max Pitch"
              value={config.lookAtMaxPitchDeg}
              min={0}
              max={8}
              step={0.5}
              unit="°"
              onChange={(v) => setNumeric('lookAtMaxPitchDeg', v)}
            />
            <SliderRow
              id="lookAtSmoothing"
              label="LookAt Smooth"
              value={config.lookAtSmoothing}
              min={1}
              max={15}
              step={0.5}
              unit=""
              onChange={(v) => setNumeric('lookAtSmoothing', v)}
            />
            <SliderRow
              id="breathingAmplitudeDeg"
              label="Breathing Amp"
              value={config.breathingAmplitudeDeg}
              min={0}
              max={1.5}
              step={0.05}
              unit="°"
              onChange={(v) => setNumeric('breathingAmplitudeDeg', v)}
            />
          </div>

          {/* Event Gesture Triggers */}
          <div className="space-y-1.5 border-t border-slate-800 pt-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold flex items-center gap-1">
              <Sparkles className="w-3 h-3 text-sky-400" />
              <span>Event-Only Gesture Triggers</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(['nod', 'head_tilt', 'bow'] as const).map((g) => (
                <button
                  key={g}
                  type="button"
                  data-testid={`trigger-event-${g}`}
                  onClick={() => onTriggerGesture(g)}
                  className="px-2 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/35 text-sky-200 border border-sky-400/30 text-[10px] font-semibold capitalize transition-colors"
                >
                  {g.replace('_', ' ')}
                </button>
              ))}
            </div>
          </div>

          {/* Live Telemetry */}
          {telemetry && (
            <div
              data-testid="vrm-debug-telemetry"
              className="border-t border-slate-800 pt-2 font-mono text-[10px] text-slate-300 space-y-0.5 tabular-nums"
            >
              <div className="text-slate-400 truncate">
                Order: {telemetry.pipelineOrder.join(' → ')}
              </div>
              <div>
                Head Δ: {telemetry.headAngleFromRestDeg.toFixed(2)}° (P:
                {telemetry.headEulerDeg.pitch.toFixed(2)}° Y:
                {telemetry.headEulerDeg.yaw.toFixed(2)}° R:
                {telemetry.headEulerDeg.roll.toFixed(2)}°)
              </div>
              <div>
                LookAt: Y:{telemetry.lookAtDeg.yaw.toFixed(2)}° P:
                {telemetry.lookAtDeg.pitch.toFixed(2)}° · Event:{telemetry.activeEvent}
              </div>
              {telemetry.vowels && (
                <div>
                  Mouth: A:{telemetry.vowels.aa.toFixed(2)} I:{telemetry.vowels.ih.toFixed(2)} U:
                  {telemetry.vowels.ou.toFixed(2)} E:{telemetry.vowels.ee.toFixed(2)} O:
                  {telemetry.vowels.oh.toFixed(2)}
                </div>
              )}
              {telemetry.moodTag && (
                <div>
                  Mood: {telemetry.moodTag} · State: {telemetry.interviewerState || 'Idle'}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface SliderRowProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (value: number) => void;
}

const SliderRow: React.FC<SliderRowProps> = ({
  id,
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}) => (
  <div className="space-y-0.5">
    <div className="flex items-center justify-between text-[10px]">
      <label htmlFor={`vrm-slider-${id}`} className="text-slate-300 font-medium">
        {label}
      </label>
      <span className="font-mono tabular-nums text-sky-300">
        {value.toFixed(step < 0.1 ? 2 : 1)}
        {unit}
      </span>
    </div>
    <input
      id={`vrm-slider-${id}`}
      data-testid={`vrm-slider-${id}`}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="w-full accent-sky-400 h-1.5 cursor-pointer"
    />
  </div>
);
