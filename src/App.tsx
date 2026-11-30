import { useCallback, useEffect, useRef, useState } from 'react';
import { TopBar, type ActiveTab } from './components/TopBar';
import { VideoSourceCard } from './components/VideoSourceCard';
import { SourcePreviewCard } from './components/SourcePreviewCard';
import { ExplainerControls } from './components/ExplainerControls';
import { CloudProgressBar } from './components/CloudProgressBar';
import { OutputDeckCard } from './components/OutputDeckCard';
import { RecentRendersView } from './components/RecentRendersView';
import { probeVideoBlobToSource } from './lib/videoProbe';
import { getBuildRuntimeEnv } from './lib/env';
import {
  buildYouTubeContextNotice,
  extractVideoUrl,
  fetchYouTubeOEmbedContext,
  YOUTUBE_DIRECT_FETCH_BLOCKED_MSG,
  type YouTubeOEmbedContext,
} from './lib/urlExtractor';
import {
  deleteRenderRecord,
  loadSavedRenders,
  saveRenderRecord,
} from './lib/storage';
import { resolveLinkToSourceMedia } from './engine/streamResolver';
import {
  cleanAndGradeClipsStep2,
  inspectAndSliceSegmentsStep1,
} from './engine/visualClipper';
import {
  extractSourceTranscriptStep2,
  translateClipAndBuildSeoStep3,
} from './engine/intelligenceEngine';
import {
  getRunQuotaStats,
  probeInitialConnectionStatus,
  resetRunQuotaGuard,
} from './engine/modelRouter';
import {
  createGuaranteedFallbackVoice,
  synthesizeCommandingVoiceover,
} from './engine/audioEngine';
import { renderProductionMp4Gpu } from './engine/gpuRenderer';
import { warmOfflineEngines } from './engine/offlineModels';
import type {
  ConnectionStatusState,
  DiagnosticLogEntry,
  PipelineDiagnostics,
  PipelineProgress,
  PipelineStepId,
  RenderedClipOutput,
  SavedRenderRecord,
  SourceMediaItem,
  StudioControlsState,
  TrendMetadata,
  YouTubeTrendVideo,
} from './types/studio';

function createEmptyDiagnostics(): PipelineDiagnostics {
  return {
    sourceDurationSec: null,
    sourceResolution: null,
    sourceSizeBytes: null,
    step1FramesSampled: 0,
    step2FramesRendered: 0,
    contactSheetBytes: 0,
    aiCallsMade: 0,
    aiMode: 'pending',
    aiModel: null,
    aiNote: null,
    audioDurationSec: null,
    audioSampleRate: null,
    audioSource: null,
    outputBlobBytes: null,
    outputMimeType: null,
    outputDurationSec: null,
    renderEngine: null,
    stepLogs: [],
  };
}

const INITIAL_PROGRESS: PipelineProgress = {
  status: 'idle',
  activeStep: null,
  completedSteps: [],
  percent: 0,
  statusDetail: '',
  clipProgressLabel: null,
  runTag: null,
  startedAtMs: null,
  errorMessage: null,
  diagnostics: createEmptyDiagnostics(),
};

const INITIAL_CONTROLS: StudioControlsState = {
  sourceType: 'link',
  videoUrl: '',
  language: 'en',
  voiceGender: 'male',
  aiEngine: 'auto',
  enableTranslate: true,
  enableVoiceover: true,
  customAngle: '',
};

function createInitialConnectionStatus(): ConnectionStatusState {
  const staticEnv = getBuildRuntimeEnv();
  return {
    gemini: staticEnv.geminiApiKey ? 'Ready' : 'Key-Missing',
    nvidia: staticEnv.nvidiaApiKey ? 'Standby' : 'Key-Missing',
    youtube: staticEnv.youtubeApiKey ? 'Ready' : 'Key-Missing',
    voice: staticEnv.geminiApiKey ? 'Ready' : 'Studio-Audio',
    backendAvailable: false,
  };
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('studio');
  const [controls, setControls] = useState<StudioControlsState>(INITIAL_CONTROLS);
  const [sourceMedia, setSourceMedia] = useState<SourceMediaItem | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [isFetchingLink, setIsFetchingLink] = useState(false);

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatusState>(
    createInitialConnectionStatus
  );
  const [progress, setProgress] = useState<PipelineProgress>(INITIAL_PROGRESS);
  const [renderedClips, setRenderedClips] = useState<RenderedClipOutput[]>([]);
  const [savedRenders, setSavedRenders] = useState<SavedRenderRecord[]>(() =>
    loadSavedRenders()
  );

  const youtubeLinkContextRef = useRef<YouTubeOEmbedContext | null>(null);
  const sourceMediaRef = useRef<SourceMediaItem | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const linkAbortRef = useRef<AbortController | null>(null);
  const oembedAbortRef = useRef<AbortController | null>(null);
  const sourceLoadSeqRef = useRef(0);
  const pipelineRunSeqRef = useRef(0);
  const sourceUrlRef = useRef<string | null>(null);
  const renderedUrlsRef = useRef<string[]>([]);

  const safeRevokeObjectUrl = useCallback((url: string | null | undefined) => {
    if (!url || !url.startsWith('blob:')) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore already-revoked object URLs
    }
  }, []);

  useEffect(() => {
    let active = true;
    warmOfflineEngines();
    void probeInitialConnectionStatus()
      .then((snapshot) => {
        if (active) setConnectionStatus(snapshot);
      })
      .catch(() => {
        // Keep safe default connection status if initial probe fails
      });
    return () => {
      active = false;
      abortRef.current?.abort();
      linkAbortRef.current?.abort();
      oembedAbortRef.current?.abort();
      safeRevokeObjectUrl(sourceUrlRef.current);
      renderedUrlsRef.current.forEach((u) => safeRevokeObjectUrl(u));
    };
  }, [safeRevokeObjectUrl]);

  const patchConnectionStatus = useCallback(
    (patch: Partial<ConnectionStatusState>) => {
      setConnectionStatus((prev) => ({ ...prev, ...patch }));
    },
    []
  );

  const replaceSourceMedia = useCallback(
    (next: SourceMediaItem | null) => {
      if (sourceUrlRef.current && sourceUrlRef.current !== next?.objectUrl) {
        safeRevokeObjectUrl(sourceUrlRef.current);
      }
      sourceUrlRef.current = next?.objectUrl ?? null;
      sourceMediaRef.current = next;
      setSourceMedia(next);
    },
    [safeRevokeObjectUrl]
  );

  const updateYoutubeLinkContext = useCallback(
    (next: YouTubeOEmbedContext | null) => {
      youtubeLinkContextRef.current = next;
    },
    []
  );

  const fetchYouTubeMetadataInBackground = useCallback(
    (rawUrl: string) => {
      oembedAbortRef.current?.abort();
      const extracted = extractVideoUrl(rawUrl);
      if (!extracted?.isYouTube || !extracted.youtubeVideoId) {
        updateYoutubeLinkContext(null);
        return;
      }

      const controller = new AbortController();
      oembedAbortRef.current = controller;
      updateYoutubeLinkContext(null);

      void fetchYouTubeOEmbedContext(extracted.cleanUrl, controller.signal).then(
        (ctx) => {
          if (controller.signal.aborted || !ctx) return;
          updateYoutubeLinkContext(ctx);
          if (!sourceMediaRef.current || sourceMediaRef.current.sourceType !== 'upload') {
            setSourceError(buildYouTubeContextNotice(ctx));
          } else {
            setProgress((prev) =>
              prev.status === 'idle'
                ? {
                    ...prev,
                    statusDetail: `Video ready + YouTube context "${ctx.title}". Click Generate.`,
                  }
                : prev
            );
          }
        }
      );
    },
    [updateYoutubeLinkContext]
  );

  const replaceRenderedClips = useCallback(
    (next: RenderedClipOutput[]) => {
      const nextUrls = new Set(next.map((c) => c.videoUrl));
      renderedUrlsRef.current.forEach((u) => {
        if (!nextUrls.has(u)) safeRevokeObjectUrl(u);
      });
      renderedUrlsRef.current = next.map((c) => c.videoUrl);
      setRenderedClips(next);
    },
    [safeRevokeObjectUrl]
  );

  const handleFileSelected = useCallback(
    async (file: File) => {
      linkAbortRef.current?.abort();
      const loadSeq = ++sourceLoadSeqRef.current;
      setSourceError(null);
      try {
        const probed = await probeVideoBlobToSource({
          blob: file,
          sourceType: 'upload',
          label: file.name,
          platform: 'Local Video',
        });
        if (loadSeq !== sourceLoadSeqRef.current) {
          safeRevokeObjectUrl(probed.objectUrl);
          return;
        }
        replaceSourceMedia(probed);
        replaceRenderedClips([]);
        const ytCtx = youtubeLinkContextRef.current;
        const ytSuffix = ytCtx?.title
          ? ` · Linked context: "${ytCtx.title}"`
          : '';
        setProgress({
          ...INITIAL_PROGRESS,
          statusDetail: `Video ready (${probed.durationSec.toFixed(1)}s · ${probed.width}×${probed.height}${ytSuffix}). Click Generate.`,
        });
      } catch (err) {
        if (loadSeq !== sourceLoadSeqRef.current) return;
        setSourceError(
          err instanceof Error
            ? err.message
            : 'Could not read video metadata from this file.'
        );
      }
    },
    [replaceRenderedClips, replaceSourceMedia, safeRevokeObjectUrl]
  );

  const handleFetchLinkPreview = useCallback(async () => {
    setSourceError(null);
    const extracted = extractVideoUrl(controls.videoUrl);
    if (!extracted) {
      setSourceError('Paste a valid http:// or https:// video link first.');
      return;
    }
    if (extracted.isYouTube) {
      replaceSourceMedia(null);
      setSourceError(buildYouTubeContextNotice(youtubeLinkContextRef.current));
      if (!youtubeLinkContextRef.current) {
        fetchYouTubeMetadataInBackground(controls.videoUrl);
      }
      return;
    }

    linkAbortRef.current?.abort();
    const controller = new AbortController();
    linkAbortRef.current = controller;
    const loadSeq = ++sourceLoadSeqRef.current;

    setIsFetchingLink(true);
    try {
      const resolved = await resolveLinkToSourceMedia({
        rawInput: controls.videoUrl,
        signal: controller.signal,
        onStatus: (msg) =>
          setProgress((prev) => ({
            ...prev,
            statusDetail: msg,
          })),
      });
      if (loadSeq !== sourceLoadSeqRef.current || controller.signal.aborted) {
        safeRevokeObjectUrl(resolved.objectUrl);
        return;
      }
      replaceSourceMedia(resolved);
      replaceRenderedClips([]);
      setProgress({
        ...INITIAL_PROGRESS,
        statusDetail: `Source link loaded (${resolved.durationSec.toFixed(1)}s, ${resolved.width}×${resolved.height}). Ready to run all 5 steps.`,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || loadSeq !== sourceLoadSeqRef.current) {
        return;
      }
      setSourceError(
        err instanceof Error
          ? err.message
          : 'Could not fetch video from this link. Please upload the local video file.'
      );
    } finally {
      if (loadSeq === sourceLoadSeqRef.current) {
        setIsFetchingLink(false);
      }
    }
  }, [
    controls.videoUrl,
    fetchYouTubeMetadataInBackground,
    replaceRenderedClips,
    replaceSourceMedia,
    safeRevokeObjectUrl,
  ]);

  const handleClearSource = useCallback(() => {
    replaceSourceMedia(null);
    setSourceError(null);
  }, [replaceSourceMedia]);

  const handleResetWorkspace = useCallback(() => {
    if (progress.status === 'running') return;
    oembedAbortRef.current?.abort();
    updateYoutubeLinkContext(null);
    replaceSourceMedia(null);
    replaceRenderedClips([]);
    setControls(INITIAL_CONTROLS);
    setSourceError(null);
    setProgress(INITIAL_PROGRESS);
    setActiveTab('studio');
  }, [
    progress.status,
    replaceRenderedClips,
    replaceSourceMedia,
    updateYoutubeLinkContext,
  ]);

  const handleCancelPipeline = useCallback(() => {
    abortRef.current?.abort();
    setProgress((prev) => ({
      ...prev,
      status: 'cancelled',
      statusDetail: 'Pipeline stopped by user.',
    }));
  }, []);

  const handleGenerate = useCallback(async () => {
    setSourceError(null);
    linkAbortRef.current?.abort();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;

    // Reset per-run API quota guard (enforces strict 1-call LLM budget and zero 429 retries)
    resetRunQuotaGuard();

    // Clear stale previous outputs atomically at run start so Output Deck always matches this run
    const runSeq = ++pipelineRunSeqRef.current;
    replaceRenderedClips([]);

    const runTag = `studio-${Date.now().toString(36)}`;
    const runStartedAtMs = Date.now();
    const completedSteps: PipelineStepId[] = [];
    const outputs: RenderedClipOutput[] = [];
    const diagnostics: PipelineDiagnostics = createEmptyDiagnostics();
    let currentStepId: PipelineStepId = 'stage_1_base_video';
    let currentStepLabel = 'Stage 1/5 (Base Video)';
    const stepLabels: Record<PipelineStepId, string> = {
      stage_1_base_video: 'Stage 1/5 (Base Video)',
      stage_2_script_translate: 'Stage 2/5 (Script & Translate)',
      stage_3_voiceover_sfx: 'Stage 3/5 (Voice & SFX)',
      stage_4_grade_captions: 'Stage 4/5 (Grade & Captions)',
      stage_5_final_output: 'Stage 5/5 (Final Output)',
    };
    const isActiveRun = () =>
      runSeq === pipelineRunSeqRef.current && !signal.aborted;
    const safePatchConnection = (patch: Partial<ConnectionStatusState>) => {
      if (isActiveRun()) patchConnectionStatus(patch);
    };
    const cloneDiagnostics = (): PipelineDiagnostics => ({
      ...diagnostics,
      stepLogs: [...diagnostics.stepLogs],
    });
    const pushDiagLog = (
      step: PipelineStepId,
      message: string,
      status: DiagnosticLogEntry['status'] = 'ok'
    ) => {
      const elapsedSec = Number(((Date.now() - runStartedAtMs) / 1000).toFixed(1));
      diagnostics.stepLogs.push({ step, message, status, atSec: elapsedSec });
    };
    const markStep = (
      activeStep: PipelineStepId,
      percent: number,
      statusDetail: string,
      clipProgressLabel: string | null = null
    ) => {
      if (!isActiveRun()) return;
      currentStepId = activeStep;
      currentStepLabel = stepLabels[activeStep];
      setProgress({
        status: 'running',
        activeStep,
        completedSteps: [...completedSteps],
        percent,
        statusDetail,
        clipProgressLabel,
        runTag,
        startedAtMs: runStartedAtMs,
        errorMessage: null,
        diagnostics: cloneDiagnostics(),
      });
    };

    // Keep mobile screens awake and re-acquire Wake Lock after tab switches while pipeline runs
    const wakeLockRef: { current: { release: () => Promise<void> } | null } = {
      current: null,
    };
    const requestWakeLock = async () => {
      try {
        const wl = (
          navigator as Navigator & {
            wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
          }
        ).wakeLock;
        if (wl && !signal.aborted && !document.hidden) {
          wakeLockRef.current = await wl.request('screen');
        }
      } catch {
        // Ignore if unsupported or denied by browser
      }
    };
    const onPipelineVisibility = () => {
      if (!document.hidden && !signal.aborted && runSeq === pipelineRunSeqRef.current) {
        void requestWakeLock();
      }
    };
    void requestWakeLock();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onPipelineVisibility);
    }

    try {
      // Sync steady connection snapshot without dropping already-verified badges mid-session
      try {
        const snapshot = await probeInitialConnectionStatus(false);
        if (isActiveRun()) {
          setConnectionStatus((prev) => ({
            ...snapshot,
            gemini:
              prev.gemini === 'Connected' && snapshot.gemini === 'Ready'
                ? 'Connected'
                : snapshot.gemini,
            nvidia:
              prev.nvidia === 'Connected' && snapshot.nvidia === 'Ready'
                ? 'Connected'
                : snapshot.nvidia,
            youtube:
              prev.youtube === 'Connected' && snapshot.youtube === 'Ready'
                ? 'Connected'
                : snapshot.youtube,
            voice:
              prev.voice === 'Gemini-TTS' && snapshot.voice === 'Ready'
                ? 'Gemini-TTS'
                : snapshot.voice,
          }));
        }
      } catch {
        // Keep current steady status if health check unavailable
      }

      // STAGE 1: Clean Base Video Assembly (start dead-air trim, dynamic outro/logo detection, 9:16 subject framing, full duration)
      markStep('stage_1_base_video', 6, 'Stage 1/5: Verifying source video and assembling base timeline...');

      let activeSource = sourceMedia;
      if (!activeSource) {
        if (controls.sourceType === 'link' && extractVideoUrl(controls.videoUrl)) {
          activeSource = await resolveLinkToSourceMedia({
            rawInput: controls.videoUrl,
            signal,
            onStatus: (msg) => markStep('stage_1_base_video', 10, `Stage 1/5: ${msg}`),
          });
          if (!isActiveRun()) {
            safeRevokeObjectUrl(activeSource.objectUrl);
            return;
          }
          replaceSourceMedia(activeSource);
        } else {
          throw new Error(
            'No playable video is loaded. Upload a local MP4/MOV/WebM video file or paste a direct playable video link first.'
          );
        }
      }

      if (
        !activeSource ||
        !Number.isFinite(activeSource.durationSec) ||
        activeSource.durationSec <= 0 ||
        activeSource.width <= 0 ||
        activeSource.height <= 0 ||
        activeSource.sizeBytes <= 0
      ) {
        throw new Error(
          'Source video could not be decoded (invalid duration or resolution). Please upload a standard local H.264 MP4 or WebM file.'
        );
      }

      diagnostics.sourceDurationSec = Number(activeSource.durationSec.toFixed(2));
      diagnostics.sourceResolution = `${activeSource.width}×${activeSource.height}`;
      diagnostics.sourceSizeBytes = activeSource.sizeBytes;

      if (!isActiveRun()) throw new DOMException('Cancelled', 'AbortError');

      const { segments, inspectorModel, framesSampled } = await inspectAndSliceSegmentsStep1({
        source: activeSource,
        customInstructions: controls.customAngle,
        onProgress: (detail) =>
          markStep('stage_1_base_video', 14, `Stage 1/5: ${detail}`),
      });
      if (segments.length === 0 || framesSampled <= 0) {
        throw new Error(
          'Stage 1 could not extract real frames from the source video. Please upload a standard local MP4 or WebM file.'
        );
      }

      diagnostics.step1FramesSampled = framesSampled;

      markStep(
        'stage_1_base_video',
        20,
        `Stage 1/5: Cleaning logos/outros and framing ${segments.length} base clip${segments.length > 1 ? 's' : ''}...`
      );

      const preparedClips = await cleanAndGradeClipsStep2({
        source: activeSource,
        segments,
        inspectorModel,
        onProgress: (detail) =>
          markStep('stage_1_base_video', 26, `Stage 1/5: ${detail}`),
      });

      if (!isActiveRun()) throw new DOMException('Cancelled', 'AbortError');
      if (
        preparedClips.length === 0 ||
        preparedClips.some((c) => c.framesSampled <= 0 || c.contactSheetBytes <= 500)
      ) {
        throw new Error(
          'Stage 1 failed to assemble readable framed video tiles. Please re-upload a standard MP4/WebM file.'
        );
      }

      diagnostics.step2FramesRendered = preparedClips.reduce(
        (acc, c) => acc + c.framesSampled,
        0
      );
      diagnostics.contactSheetBytes = preparedClips.reduce(
        (acc, c) => acc + c.contactSheetBytes,
        0
      );
      const primaryFocus = preparedClips[0]?.subjectFocus;
      const focusSummary = primaryFocus
        ? `, focus:${primaryFocus.method}@(${Math.round(primaryFocus.x * 100)}%,${Math.round(primaryFocus.y * 100)}%)`
        : '';
      pushDiagLog(
        'stage_1_base_video',
        `Assembled ${activeSource.durationSec.toFixed(1)}s base video (${activeSource.width}×${activeSource.height}, S1:${framesSampled} keyframes, ${diagnostics.step2FramesRendered} framed tiles${focusSummary}).`,
        'ok'
      );
      completedSteps.push('stage_1_base_video');

      // STAGE 2: Transcript, Strong 0-3s Hook & Translation + 5 SEO Cards (max 1 external LLM/Vision API call per run)
      markStep(
        'stage_2_script_translate',
        34,
        'Stage 2/5: Building scene transcript, 0–3s hook, translation & SEO metadata...'
      );

      const activeYoutubeCtx = youtubeLinkContextRef.current;
      const effectiveSourceLabel = activeYoutubeCtx?.title
        ? `${activeYoutubeCtx.title}${
            activeYoutubeCtx.authorName ? ` — ${activeYoutubeCtx.authorName}` : ''
          } (${activeSource.label})`
        : activeSource.label;
      const effectiveCustomAngle = activeYoutubeCtx?.title
        ? [
            controls.customAngle.trim(),
            `YouTube context: "${activeYoutubeCtx.title}"${
              activeYoutubeCtx.authorName ? ` by ${activeYoutubeCtx.authorName}` : ''
            }`,
          ]
            .filter(Boolean)
            .join(' | ')
        : controls.customAngle;
      const effectiveOutputLang = controls.enableTranslate ? controls.language : 'en';

      const sourceFingerprint = `${activeSource.label}|${activeSource.sizeBytes}|${activeSource.durationSec.toFixed(2)}|${activeSource.width}x${activeSource.height}`;
      let sharedNicheTrends: YouTubeTrendVideo[] = [];
      const clipMetadataList: TrendMetadata[] = [];
      let transcriptSummaryTag = 'Local';
      for (let i = 0; i < preparedClips.length; i++) {
        if (!isActiveRun()) throw new DOMException('Cancelled', 'AbortError');
        const clip = preparedClips[i];
        const stepPctBase = 36 + Math.round((i / preparedClips.length) * 16);
        const clipLabel = `Clip ${clip.clipIndex}/${clip.totalClips}`;

        // Step 2: Source transcript extraction (Local or NVIDIA — strictly 0 Gemini quota)
        const extractedTranscript = await extractSourceTranscriptStep2({
          clip,
          sourceLabel: effectiveSourceLabel,
          sourceFingerprint,
          aiEngine: controls.aiEngine,
          customAngle: effectiveCustomAngle,
          signal,
          onStatus: (detail) =>
            markStep('stage_2_script_translate', stepPctBase, `Stage 2/5: ${detail}`, clipLabel),
          onConnectionPatch: safePatchConnection,
        });
        if (i === 0) {
          transcriptSummaryTag =
            extractedTranscript.sourceMode === 'nvidia'
              ? `NVIDIA (${extractedTranscript.modelUsed})`
              : 'Local Timeline (0 Gemini quota)';
        }

        // Step 3 (Text): Dedicated Gemini translation + 0-3s hook + 5 SEO cards (0 Gemini calls if Translate is OFF)
        const meta = await translateClipAndBuildSeoStep3({
          clip,
          sourceLabel: effectiveSourceLabel,
          sourceFingerprint,
          language: controls.language,
          enableTranslate: controls.enableTranslate,
          aiEngine: controls.aiEngine,
          customAngle: effectiveCustomAngle,
          trends: sharedNicheTrends,
          extractedTranscript,
          allowYouTubeLookup: i === 0,
          signal,
          onStatus: (detail) =>
            markStep(
              'stage_2_script_translate',
              stepPctBase + 6,
              `Stage 2/5: ${detail}`,
              clipLabel
            ),
          onConnectionPatch: safePatchConnection,
        });
        if (i === 0 && meta.fetchedTrends && meta.fetchedTrends.length > 0) {
          sharedNicheTrends = meta.fetchedTrends;
        }
        clipMetadataList.push(meta);
      }

      if (
        clipMetadataList.length !== preparedClips.length ||
        clipMetadataList.some(
          (m) => !m.voiceover.trim() || !m.title.trim() || !m.description.trim()
        )
      ) {
        throw new Error('Stage 2 failed to produce complete script, hook, and SEO metadata.');
      }

      const primaryMeta = clipMetadataList[0];
      const quotaAfterStage2 = getRunQuotaStats();
      diagnostics.aiCallsMade = quotaAfterStage2.llmCallsMade;
      diagnostics.aiMode = primaryMeta.aiSourceMode === 'live' ? 'live' : 'fallback';
      diagnostics.aiModel = primaryMeta.scriptEngine;
      diagnostics.aiNote = primaryMeta.aiFallbackReason ?? null;
      pushDiagLog(
        'stage_2_script_translate',
        diagnostics.aiMode === 'live'
          ? `Transcript: ${transcriptSummaryTag} · Translation: ${primaryMeta.scriptEngine} (Gemini text calls: ${quotaAfterStage2.geminiTextCallsMade}).`
          : `Transcript: ${transcriptSummaryTag} · Local Fallback (${primaryMeta.aiFallbackReason || 'No cloud response'} · Gemini text calls: ${quotaAfterStage2.geminiTextCallsMade}).`,
        diagnostics.aiMode === 'live' ? 'ok' : 'warn'
      );
      completedSteps.push('stage_2_script_translate');

      // STAGE 3: Human-Like Natural Voiceover + Subtle SFX Layer
      const voiceResults: Awaited<
        ReturnType<typeof synthesizeCommandingVoiceover>
      >[] = [];
      for (let i = 0; i < preparedClips.length; i++) {
        if (!isActiveRun()) throw new DOMException('Cancelled', 'AbortError');
        const clip = preparedClips[i];
        const meta = clipMetadataList[i];
        const clipLabel = `Clip ${clip.clipIndex}/${clip.totalClips}`;
        const stepPct = 56 + Math.round(((i + 0.5) / preparedClips.length) * 14);

        let voice: Awaited<ReturnType<typeof synthesizeCommandingVoiceover>>;
        if (!controls.enableVoiceover) {
          markStep(
            'stage_3_voiceover_sfx',
            stepPct,
            'Stage 3/5: Voiceover off — syncing subtle SFX and caption timings...',
            clipLabel
          );
          voice = createGuaranteedFallbackVoice({
            scriptText: meta.voiceover,
            beats: meta.beats,
            pacingBeats: clip.pacingBeats,
            language: effectiveOutputLang,
            voiceGender: controls.voiceGender,
            targetDurationSec: clip.lockedVisualDurationSec,
            reason: 'Voiceover Off — Subtle SFX',
          });
        } else {
          try {
            voice = await synthesizeCommandingVoiceover({
              scriptText: meta.voiceover,
              beats: meta.beats,
              pacingBeats: clip.pacingBeats,
              language: effectiveOutputLang,
              voiceGender: controls.voiceGender,
              targetDurationSec: clip.lockedVisualDurationSec,
              signal,
              onStatus: (detail) =>
                markStep('stage_3_voiceover_sfx', stepPct, `Stage 3/5: ${detail}`, clipLabel),
            });
          } catch (voiceErr) {
            if (signal.aborted || (voiceErr as Error)?.name === 'AbortError') {
              throw voiceErr;
            }
            markStep(
              'stage_3_voiceover_sfx',
              stepPct,
              'Stage 3/5: Cloud TTS unavailable — continuing with studio audio...',
              clipLabel
            );
            voice = createGuaranteedFallbackVoice({
              scriptText: meta.voiceover,
              beats: meta.beats,
              pacingBeats: clip.pacingBeats,
              language: effectiveOutputLang,
              voiceGender: controls.voiceGender,
              targetDurationSec: clip.lockedVisualDurationSec,
              reason: 'Studio Audio Fallback',
            });
          }
        }

        if (
          !voice ||
          !Number.isFinite(voice.durationSec) ||
          voice.durationSec <= 0 ||
          !voice.pcmSamples ||
          voice.pcmSamples.length === 0
        ) {
          throw new Error('Stage 3 failed to synthesize a playable audio track.');
        }

        safePatchConnection({ voice: voice.voiceSource });
        meta.wordTimings = voice.wordTimings;
        voiceResults.push(voice);
      }

      if (voiceResults.length !== preparedClips.length) {
        throw new Error('Stage 3 audio track count did not match edited clips.');
      }

      const primaryVoice = voiceResults[0];
      diagnostics.audioDurationSec = primaryVoice.durationSec;
      diagnostics.audioSampleRate = primaryVoice.sampleRate;
      diagnostics.audioSource = primaryVoice.voiceEngine;
      pushDiagLog(
        'stage_3_voiceover_sfx',
        `Verified audio track (${primaryVoice.durationSec.toFixed(1)}s @ ${Math.round(primaryVoice.sampleRate / 1000)}kHz · ${primaryVoice.voiceSource}).`,
        primaryVoice.voiceSource === 'Gemini-TTS' || !controls.enableVoiceover ? 'ok' : 'warn'
      );
      completedSteps.push('stage_3_voiceover_sfx');

      // STAGE 4 (Adaptive Cinema Color Grading & Single-Layer Viral Captions) -> STAGE 5 (Final Full-Duration Output)
      let stage4Completed = false;
      markStep(
        'stage_4_grade_captions',
        72,
        'Stage 4/5: Applying adaptive cinema color grade & single-layer viral captions...'
      );

      for (let i = 0; i < preparedClips.length; i++) {
        if (!isActiveRun()) throw new DOMException('Cancelled', 'AbortError');
        const clip = preparedClips[i];
        const meta = clipMetadataList[i];
        const voice = voiceResults[i];
        const clipLabel = `Clip ${clip.clipIndex}/${clip.totalClips}`;

        const rendered = await renderProductionMp4Gpu({
          source: activeSource,
          clip,
          metadata: meta,
          voice,
          language: effectiveOutputLang,
          signal,
          onProgress: (localPct, detail) => {
            const clipFraction = (i + localPct / 100) / Math.max(1, preparedClips.length);
            if (localPct < 88 && i < preparedClips.length) {
              const stage4Pct = 72 + Math.round(clipFraction * 18);
              markStep('stage_4_grade_captions', stage4Pct, `Stage 4/5: ${detail}`, clipLabel);
            } else {
              if (!stage4Completed) {
                stage4Completed = true;
                completedSteps.push('stage_4_grade_captions');
                pushDiagLog(
                  'stage_4_grade_captions',
                  'Completed adaptive cinema color grading & single-layer viral caption pass.',
                  'ok'
                );
              }
              const stage5Pct = Math.min(99, 91 + Math.round(((localPct - 88) / 12) * 8));
              markStep('stage_5_final_output', stage5Pct, `Stage 5/5: ${detail}`, clipLabel);
            }
          },
        });

        if (!rendered.blob || rendered.blob.size <= 1024 || rendered.durationSec <= 0) {
          throw new Error(
            `Stage 5 output validation failed (${rendered.blob?.size ?? 0} bytes). Please try Chrome or Safari desktop.`
          );
        }

        const videoUrl = URL.createObjectURL(rendered.blob);
        outputs.push({
          clipIndex: clip.clipIndex,
          totalClips: clip.totalClips,
          startSec: clip.trimRange.startSec,
          endSec: clip.trimRange.endSec,
          reason: clip.reason,
          videoUrl,
          mimeType: rendered.mimeType,
          durationSec: rendered.durationSec,
          width: rendered.width,
          height: rendered.height,
          fps: rendered.fps,
          fileSizeBytes: rendered.blob.size,
          language: effectiveOutputLang,
          voiceGender: controls.voiceGender,
          voiceEngine: voice.voiceEngine,
          voiceSource: voice.voiceSource,
          renderEngine: rendered.renderEngine,
          watermarkBoxesRemoved: clip.delogoZoneCount,
          endCardTrimmedSec: clip.bumperTrimmedSec,
          safeCropApplied: clip.safeCropApplied,
          climaxSecond: clip.climaxSec,
          metadata: meta,
        });
      }

      if (!stage4Completed) {
        stage4Completed = true;
        completedSteps.push('stage_4_grade_captions');
        pushDiagLog(
          'stage_4_grade_captions',
          'Completed adaptive cinema color grading & single-layer viral caption pass.',
          'ok'
        );
      }

      if (!isActiveRun()) {
        outputs.forEach((o) => safeRevokeObjectUrl(o.videoUrl));
        return;
      }
      if (outputs.length === 0) {
        throw new Error('Stage 5 produced no playable output clips.');
      }

      const primaryOut = outputs[0];
      diagnostics.outputBlobBytes = primaryOut.fileSizeBytes;
      diagnostics.outputMimeType = primaryOut.mimeType;
      diagnostics.outputDurationSec = primaryOut.durationSec;
      diagnostics.renderEngine = primaryOut.renderEngine;
      pushDiagLog(
        'stage_5_final_output',
        `Exported verified ${primaryOut.mimeType} (${(primaryOut.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB, ${primaryOut.durationSec.toFixed(1)}s · ${primaryOut.renderEngine}).`,
        'ok'
      );
      completedSteps.push('stage_5_final_output');
      replaceRenderedClips(outputs);

      const saved = saveRenderRecord({
        runTag,
        completedAt: new Date().toISOString(),
        sourceLabel: effectiveSourceLabel,
        sourceDurationSec: activeSource.durationSec,
        mode: activeSource.mode,
        customAngle: controls.customAngle,
        clips: outputs,
      });
      setSavedRenders(saved);

      setProgress({
        status: 'completed',
        activeStep: null,
        completedSteps: [...completedSteps],
        percent: 100,
        statusDetail: `Completed ${outputs.length} verified clip${outputs.length > 1 ? 's' : ''} + 5 one-click SEO copy cards.`,
        clipProgressLabel: `${outputs.length}/${outputs.length} Done`,
        runTag,
        startedAtMs: null,
        errorMessage: null,
        diagnostics: cloneDiagnostics(),
      });
    } catch (err) {
      outputs.forEach((o) => safeRevokeObjectUrl(o.videoUrl));
      if (runSeq !== pipelineRunSeqRef.current || (err as Error).name === 'AbortError') return;
      const rawMsg =
        err instanceof Error ? err.message : 'Unexpected pipeline error occurred.';
      const formattedMsg =
        rawMsg.startsWith('Stage ') || rawMsg.startsWith('Step ')
          ? rawMsg
          : `${currentStepLabel}: ${rawMsg}`;
      pushDiagLog(currentStepId, formattedMsg, 'error');
      setProgress((prev) => ({
        ...prev,
        status: 'error',
        activeStep: currentStepId,
        completedSteps: [...completedSteps],
        statusDetail: `${currentStepLabel} failed — see details below.`,
        errorMessage: formattedMsg,
        diagnostics: cloneDiagnostics(),
      }));
    } finally {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onPipelineVisibility);
      }
      if (wakeLockRef.current) {
        wakeLockRef.current.release().catch(() => {});
        wakeLockRef.current = null;
      }
    }
  }, [
    controls,
    patchConnectionStatus,
    replaceRenderedClips,
    replaceSourceMedia,
    safeRevokeObjectUrl,
    sourceMedia,
  ]);

  const isRendering = progress.status === 'running';
  const extractedLink =
    controls.sourceType === 'link' ? extractVideoUrl(controls.videoUrl) : null;
  const canRun =
    Boolean(sourceMedia) || Boolean(extractedLink && !extractedLink.isYouTube);

  return (
    <div className="min-h-screen bg-[#F4F6F9] text-[#0F172A] flex flex-col">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onResetWorkspace={handleResetWorkspace}
        isRendering={isRendering}
        savedCount={savedRenders.length}
      />

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-6">
        {activeTab === 'history' ? (
          <RecentRendersView
            records={savedRenders}
            onDelete={(tag) => setSavedRenders(deleteRenderRecord(tag))}
            onBackToStudio={() => setActiveTab('studio')}
          />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left Column: Link/Upload Input -> Card 1 Source Preview -> Translation & Voice Controls */}
            <div className="lg:col-span-5 space-y-5">
              <VideoSourceCard
                sourceType={controls.sourceType}
                videoUrl={controls.videoUrl}
                sourceMedia={sourceMedia}
                disabled={isRendering}
                isFetchingLink={isFetchingLink}
                error={sourceError}
                onSourceTypeChange={(sourceType) =>
                  setControls((prev) => ({ ...prev, sourceType }))
                }
                onVideoUrlChange={(videoUrl) => {
                  const nextExtracted = extractVideoUrl(videoUrl);
                  if (nextExtracted?.isYouTube) {
                    setSourceError(YOUTUBE_DIRECT_FETCH_BLOCKED_MSG);
                    fetchYouTubeMetadataInBackground(videoUrl);
                  } else {
                    oembedAbortRef.current?.abort();
                    updateYoutubeLinkContext(null);
                    setSourceError(null);
                  }
                  if (sourceMedia?.sourceType === 'link') {
                    replaceSourceMedia(null);
                  }
                  setControls((prev) => ({ ...prev, videoUrl }));
                }}
                onFetchLinkPreview={handleFetchLinkPreview}
                onFileSelected={handleFileSelected}
                onClearSource={handleClearSource}
              />

              <SourcePreviewCard
                sourceMedia={sourceMedia}
                isFetchingLink={isFetchingLink}
              />

              <ExplainerControls
                language={controls.language}
                voiceGender={controls.voiceGender}
                aiEngine={controls.aiEngine}
                enableTranslate={controls.enableTranslate}
                enableVoiceover={controls.enableVoiceover}
                customAngle={controls.customAngle}
                canRun={canRun}
                isRendering={isRendering}
                onLanguageChange={(language) =>
                  setControls((prev) => ({ ...prev, language }))
                }
                onVoiceGenderChange={(voiceGender) =>
                  setControls((prev) => ({ ...prev, voiceGender }))
                }
                onAiEngineChange={(aiEngine) =>
                  setControls((prev) => ({ ...prev, aiEngine }))
                }
                onEnableTranslateChange={(enableTranslate) =>
                  setControls((prev) => ({ ...prev, enableTranslate }))
                }
                onEnableVoiceoverChange={(enableVoiceover) =>
                  setControls((prev) => ({ ...prev, enableVoiceover }))
                }
                onCustomAngleChange={(customAngle) =>
                  setControls((prev) => ({ ...prev, customAngle }))
                }
                onGenerate={handleGenerate}
                onCancel={handleCancelPipeline}
              />
            </div>

            {/* Right Column: 5-Step Pipeline Progress + Live Connection Pills -> Card 2 Final Production Output Deck */}
            <div className="lg:col-span-7 space-y-5">
              <CloudProgressBar
                progress={progress}
                connectionStatus={connectionStatus}
              />

              <OutputDeckCard
                key={progress.runTag ?? 'empty'}
                clips={renderedClips}
                runTag={progress.runTag}
                renderError={
                  progress.status === 'error' ? progress.errorMessage : null
                }
              />
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
