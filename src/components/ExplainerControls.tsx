import {
  Cpu,
  Globe2,
  Languages,
  Loader2,
  Mic,
  Play,
  SlidersHorizontal,
  Square,
  Volume2,
  Wand2,
} from 'lucide-react';
import type {
  AiEnginePreference,
  OutputLanguage,
  VoiceGender,
} from '../types/studio';

interface ExplainerControlsProps {
  language: OutputLanguage;
  voiceGender: VoiceGender;
  aiEngine: AiEnginePreference;
  enableTranslate: boolean;
  enableVoiceover: boolean;
  customAngle: string;
  canRun: boolean;
  isRendering: boolean;
  onLanguageChange: (lang: OutputLanguage) => void;
  onVoiceGenderChange: (gender: VoiceGender) => void;
  onAiEngineChange: (engine: AiEnginePreference) => void;
  onEnableTranslateChange: (enabled: boolean) => void;
  onEnableVoiceoverChange: (enabled: boolean) => void;
  onCustomAngleChange: (value: string) => void;
  onGenerate: () => void;
  onCancel: () => void;
}

const LOCKED_ENGINE_OPTIONS: { id: AiEnginePreference; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'gemini-3.8-flash', label: 'Gemini' },
  { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', label: 'NVIDIA NIM' },
];

export function ExplainerControls({
  language,
  voiceGender,
  aiEngine,
  enableTranslate,
  enableVoiceover,
  customAngle,
  canRun,
  isRendering,
  onLanguageChange,
  onVoiceGenderChange,
  onAiEngineChange,
  onEnableTranslateChange,
  onEnableVoiceoverChange,
  onCustomAngleChange,
  onGenerate,
  onCancel,
}: ExplainerControlsProps) {
  const selectedEngineValue: AiEnginePreference =
    aiEngine === 'auto' || aiEngine === 'gemini-3.8-flash'
      ? aiEngine
      : 'nvidia/nemotron-3.5-super-vl-120b-a12b';

  return (
    <section
      aria-label="2. Translation & Voiceover"
      className="rounded-2xl border-2 border-[#E2E8F0] bg-white p-5 space-y-4"
    >
      <div className="flex items-center gap-2.5">
        <span className="w-8 h-8 rounded-lg bg-[#00BFA5] text-white flex items-center justify-center shrink-0">
          <SlidersHorizontal className="w-4 h-4" strokeWidth={2.5} />
        </span>
        <h2 className="text-base font-extrabold text-[#0F172A]">
          2. Translation &amp; Voiceover
        </h2>
      </div>

      {/* Separate Translate & Voiceover Toggles */}
      <div className="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          role="switch"
          aria-checked={enableTranslate}
          disabled={isRendering}
          onClick={() => onEnableTranslateChange(!enableTranslate)}
          className={`px-3 py-2.5 rounded-xl border-2 text-xs font-extrabold flex items-center justify-between gap-2 transition-colors cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed ${
            enableTranslate
              ? 'border-[#3D5AFE] bg-[#3D5AFE] text-white'
              : 'border-[#E2E8F0] bg-[#F4F6F9] text-[#334155] hover:border-[#3D5AFE]'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <Languages className="w-3.5 h-3.5 shrink-0" strokeWidth={2.5} />
            <span className="truncate">Translate</span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold shrink-0 ${
              enableTranslate
                ? 'bg-white/20 text-white'
                : 'bg-[#E2E8F0] text-[#475569]'
            }`}
          >
            {enableTranslate ? 'ON' : 'OFF'}
          </span>
        </button>

        <button
          type="button"
          role="switch"
          aria-checked={enableVoiceover}
          disabled={isRendering}
          onClick={() => onEnableVoiceoverChange(!enableVoiceover)}
          className={`px-3 py-2.5 rounded-xl border-2 text-xs font-extrabold flex items-center justify-between gap-2 transition-colors cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed ${
            enableVoiceover
              ? 'border-[#00BFA5] bg-[#00BFA5] text-white'
              : 'border-[#E2E8F0] bg-[#F4F6F9] text-[#334155] hover:border-[#00BFA5]'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <Volume2 className="w-3.5 h-3.5 shrink-0" strokeWidth={2.5} />
            <span className="truncate">Voiceover</span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold shrink-0 ${
              enableVoiceover
                ? 'bg-white/20 text-white'
                : 'bg-[#E2E8F0] text-[#475569]'
            }`}
          >
            {enableVoiceover ? 'ON' : 'OFF'}
          </span>
        </button>
      </div>

      {/* Custom Editing Instructions right below Translate & Voiceover */}
      <div className="space-y-1.5">
        <label
          htmlFor="custom-editing-instructions"
          className="text-xs font-extrabold text-[#334155] flex items-center gap-1.5"
        >
          <Wand2 className="w-3.5 h-3.5 text-[#3D5AFE]" strokeWidth={2.5} />
          <span>Custom Editing Instructions</span>
        </label>
        <textarea
          id="custom-editing-instructions"
          rows={2}
          disabled={isRendering}
          value={customAngle}
          onChange={(e) => onCustomAngleChange(e.target.value)}
          placeholder="Guide scene cuts, fast/slow pacing, hook angle, or script focus..."
          className="w-full rounded-xl border-2 border-[#E2E8F0] bg-[#F4F6F9] px-3 py-2 text-xs font-semibold text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#3D5AFE] focus:bg-white focus:outline-none disabled:opacity-55 disabled:cursor-not-allowed resize-none"
        />
      </div>

      {/* Output Language & Voice Gender Toggles */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
        <div className="space-y-2">
          <label className="text-xs font-extrabold text-[#334155] flex items-center gap-1.5">
            <Globe2 className="w-3.5 h-3.5 text-[#00BFA5]" strokeWidth={2.5} />
            <span>Language</span>
          </label>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: 'en', label: 'English (USA)' },
                { id: 'hi', label: 'Hindi' },
              ] as const
            ).map((opt) => {
              const active = language === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isRendering || !enableTranslate}
                  onClick={() => onLanguageChange(opt.id)}
                  className={`px-3 py-2.5 rounded-xl border-2 text-xs font-extrabold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap ${
                    active
                      ? 'border-[#00BFA5] bg-[#00BFA5] text-white'
                      : 'border-[#E2E8F0] bg-[#F4F6F9] text-[#334155] hover:border-[#00BFA5]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-xs font-extrabold text-[#334155] flex items-center gap-1.5">
            <Mic className="w-3.5 h-3.5 text-[#00BFA5]" strokeWidth={2.5} />
            <span>Voice</span>
          </label>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: 'male', label: 'Male' },
                { id: 'female', label: 'Female' },
              ] as const
            ).map((opt) => {
              const active = voiceGender === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isRendering || !enableVoiceover}
                  onClick={() => onVoiceGenderChange(opt.id)}
                  className={`px-3 py-2.5 rounded-xl border-2 text-xs font-extrabold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap ${
                    active
                      ? 'border-[#00BFA5] bg-[#00BFA5] text-white'
                      : 'border-[#E2E8F0] bg-[#F4F6F9] text-[#334155] hover:border-[#00BFA5]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Engine Selector */}
      <div className="space-y-1.5">
        <label
          htmlFor="ai-engine-select"
          className="text-xs font-extrabold text-[#334155] flex items-center gap-1.5"
        >
          <Cpu className="w-3.5 h-3.5 text-[#3D5AFE]" strokeWidth={2.5} />
          <span>Engine</span>
        </label>
        <select
          id="ai-engine-select"
          disabled={isRendering}
          value={selectedEngineValue}
          onChange={(e) => onAiEngineChange(e.target.value as AiEnginePreference)}
          className="w-full rounded-xl border-2 border-[#E2E8F0] bg-[#F4F6F9] px-3 py-2.5 text-xs font-bold text-[#0F172A] focus:border-[#3D5AFE] focus:bg-white focus:outline-none disabled:opacity-55 disabled:cursor-not-allowed cursor-pointer"
        >
          {LOCKED_ENGINE_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Primary Action CTA: Generate / Generating... */}
      {isRendering ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled
            aria-busy="true"
            className="flex-1 py-3.5 px-5 rounded-xl border-2 border-[#FF1744] bg-[#FF1744] text-white text-sm font-extrabold flex items-center justify-center gap-2 opacity-80 cursor-not-allowed"
          >
            <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2.5} />
            <span>Generating...</span>
          </button>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Stop generation"
            className="py-3.5 px-4 rounded-xl border-2 border-[#0F172A] bg-[#0F172A] hover:bg-[#1E293B] text-white text-sm font-extrabold flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
            <span>Stop</span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={!canRun}
          onClick={onGenerate}
          className="w-full py-3.5 px-5 rounded-xl border-2 border-[#FF1744] bg-[#FF1744] hover:bg-[#E0123A] text-white text-sm font-extrabold flex items-center justify-center gap-2 transition-colors disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
        >
          <Play className="w-4 h-4 fill-current" />
          <span>Generate</span>
        </button>
      )}
    </section>
  );
}
