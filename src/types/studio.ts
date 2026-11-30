export type SourceType = 'upload' | 'link';

export type OutputLanguage = 'en' | 'hi';

export type VoiceGender = 'male' | 'female';

export type AiEnginePreference =
  | 'auto'
  | 'gemini-3.8-flash'
  | 'nvidia/nemotron-3.5-super-vl-120b-a12b'
  | 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'
  | 'nvidia/cosmos3-nano-reasoner'
  | 'nvidia/riva-translate-4b-instruct-v2'
  | 'mistralai/mistral-large-4'
  | 'nvidia/nemotron-3.5-lightning-30b-a3b'
  | 'nvidia/nemotron-3.5-content-safety'
  | 'z-ai/glm-5-3-flash';

export type PipelineStepId =
  | 'stage_1_base_video'
  | 'stage_2_script_translate'
  | 'stage_3_voiceover_sfx'
  | 'stage_4_grade_captions'
  | 'stage_5_final_output';

export type OfflineModelId =
  | 'scene_logo_scanner'
  | 'caption_timing_aligner'
  | 'offline_translation_seo';

export interface OfflineModelStatus {
  id: OfflineModelId;
  label: string;
  engine: string;
  cached: boolean;
  ready: boolean;
  sizeKB: number;
}

export interface AlignedWordTiming {
  word: string;
  startSec: number;
  endSec: number;
  confidence: number;
  isEmphasis: boolean;
}

export type PacingBeatKind =
  | 'hook_impact'
  | 'clean_cut'
  | 'jump_trim_pause'
  | 'zoom_accent'
  | 'twist_transition'
  | 'payoff_reveal';

export interface PacingBeat {
  startSec: number;
  endSec: number;
  kind: PacingBeatKind;
  zoomFrom: number;
  zoomTo: number;
  panX: number;
  panY: number;
  transitionFlash: number;
  motionIntensity: number;
}

export interface LocalSceneScanResult {
  sceneCutTimestampsSec: number[];
  highActionWindows: {
    startSec: number;
    endSec: number;
    climaxSec: number;
    motionScore: number;
  }[];
  detectedWatermarkZones: WatermarkZone[];
  suggestedSafeCropInsets: SafeCropInsets;
  hasOutroBumper: boolean;
  visualSummary?: ClipVisualSummary;
  pacingBeats?: PacingBeat[];
  framesSampled: number;
}

export interface StudioControlsState {
  sourceType: SourceType;
  videoUrl: string;
  enableTranslate: boolean;
  enableVoiceover: boolean;
  language: OutputLanguage;
  voiceGender: VoiceGender;
  aiEngine: AiEnginePreference;
  customAngle: string;
}

export interface SourceMediaItem {
  sourceType: SourceType;
  blob: Blob;
  objectUrl: string;
  label: string;
  platform: string;
  width: number;
  height: number;
  durationSec: number;
  sizeBytes: number;
  mode: 'short' | 'long';
  trimSocialEndCard: boolean;
}

export type WatermarkAction =
  | 'safe_edge_crop'
  | 'gpu_delogo_patch'
  | 'trim_bumper';

export interface WatermarkZone {
  id: string;
  startSec: number;
  endSec: number;
  box: [number, number, number, number];
  action: WatermarkAction;
  label: string;
}

export interface SafeCropInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface TrimRange {
  startSec: number;
  endSec: number;
}

export interface ScriptBeat {
  startSec: number;
  endSec: number;
  text: string;
}

export interface ViralSegment {
  clipIndex: number;
  startSec: number;
  endSec: number;
  climaxSec: number;
  reason: string;
  trimRange: TrimRange;
  safeCropInsets: SafeCropInsets;
  watermarkZones: WatermarkZone[];
  visualSummary?: ClipVisualSummary;
  sceneCutTimestampsSec?: number[];
  pacingBeats?: PacingBeat[];
}

export interface AdaptiveGradeProfile {
  meanLuma: number;
  contrastStd: number;
  detailEnergy: number;
  shadowLift: number;
  exposureShift: number;
  contrastGain: number;
  saturationGain: number;
  sharpnessGain: number;
  denoiseStrength: number;
  vignetteStrength: number;
}

export interface SubjectFocusPoint {
  x: number;
  y: number;
  confidence: number;
  method: 'face_detector' | 'speaker_region' | 'center';
}

export interface PreparedVisualClip {
  clipIndex: number;
  totalClips: number;
  sourceStartSec: number;
  sourceEndSec: number;
  trimRange: TrimRange;
  usableIntervals: TrimRange[];
  lockedVisualDurationSec: number;
  climaxSec: number;
  reason: string;
  safeCropInsets: SafeCropInsets;
  watermarkZones: WatermarkZone[];
  bumperTrimmedSec: number;
  safeCropApplied: boolean;
  delogoZoneCount: number;
  stampedContactSheetJpeg: string;
  stampedTimestampsSec: number[];
  framesSampled: number;
  contactSheetBytes: number;
  inspectorModel: string;
  visualSummary?: ClipVisualSummary;
  sceneCutTimestampsSec?: number[];
  pacingBeats?: PacingBeat[];
  gradeProfile?: AdaptiveGradeProfile;
  subjectFocus?: SubjectFocusPoint;
}

export interface YouTubeTrendVideo {
  title: string;
  channel: string;
  publishedAt: string;
  viewCount: number;
  likeCount: number;
  tags: string[];
}

export interface TrendMetadata {
  voiceover: string;
  beats: ScriptBeat[];
  wordTimings?: AlignedWordTiming[];
  title: string;
  description: string;
  tags: string;
  hashtags: string;
  postingTime: string;
  scriptEngine: string;
  aiSourceMode?: 'live' | 'fallback';
  aiFallbackReason?: string;
  youtubeTrendsCount: number;
}

export type GeminiConnectionStatus =
  | 'Ready'
  | 'Connected'
  | 'Quota-Limit'
  | 'Key-Missing'
  | 'Fallback';
export type NvidiaConnectionStatus =
  | 'Ready'
  | 'Connected'
  | 'Static-Skip'
  | 'CORS-Blocked'
  | 'Key-Missing'
  | 'Quota-Limit'
  | 'Fallback';
export type YoutubeConnectionStatus =
  | 'Ready'
  | 'Connected'
  | 'Key-Missing'
  | 'Fallback';
export type VoiceConnectionStatus = 'Ready' | 'Gemini-TTS' | 'Studio-Audio';

export interface ConnectionStatusState {
  gemini: GeminiConnectionStatus;
  nvidia: NvidiaConnectionStatus;
  youtube: YoutubeConnectionStatus;
  voice: VoiceConnectionStatus;
  backendAvailable: boolean;
}

export interface ClipVisualSummary {
  orientation: 'vertical' | 'landscape' | 'square';
  pacing: 'fast-cut' | 'dynamic' | 'steady';
  sceneCutCount: number;
  lighting: 'bright' | 'high-contrast' | 'cinematic';
}

export interface RenderedClipOutput {
  clipIndex: number;
  totalClips: number;
  startSec: number;
  endSec: number;
  reason: string;
  videoUrl: string;
  mimeType: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  fileSizeBytes: number;
  language: OutputLanguage;
  voiceGender: VoiceGender;
  voiceEngine: string;
  voiceSource: VoiceConnectionStatus;
  renderEngine: string;
  watermarkBoxesRemoved: number;
  endCardTrimmedSec: number;
  safeCropApplied: boolean;
  climaxSecond: number;
  metadata: TrendMetadata;
}

export interface DiagnosticLogEntry {
  step: PipelineStepId;
  message: string;
  status: 'ok' | 'warn' | 'error';
  atSec: number;
}

export interface PipelineDiagnostics {
  sourceDurationSec: number | null;
  sourceResolution: string | null;
  sourceSizeBytes: number | null;
  step1FramesSampled: number;
  step2FramesRendered: number;
  contactSheetBytes: number;
  aiCallsMade: number;
  aiMode: 'pending' | 'live' | 'fallback';
  aiModel: string | null;
  aiNote: string | null;
  audioDurationSec: number | null;
  audioSampleRate: number | null;
  audioSource: string | null;
  outputBlobBytes: number | null;
  outputMimeType: string | null;
  outputDurationSec: number | null;
  renderEngine: string | null;
  stepLogs: DiagnosticLogEntry[];
}

export interface PipelineProgress {
  status: 'idle' | 'running' | 'completed' | 'error' | 'cancelled';
  activeStep: PipelineStepId | null;
  completedSteps: PipelineStepId[];
  percent: number;
  statusDetail: string;
  clipProgressLabel: string | null;
  runTag: string | null;
  startedAtMs: number | null;
  errorMessage: string | null;
  diagnostics: PipelineDiagnostics;
}

export interface SavedRenderRecord {
  runTag: string;
  completedAt: string;
  sourceLabel: string;
  sourceDurationSec: number;
  mode: 'short' | 'long';
  customAngle: string;
  clips: RenderedClipOutput[];
}
