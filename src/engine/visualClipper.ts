import { analyzeVideoTimelineLocally } from './offlineModels';
import { PIPELINE_15_WORKER_MODELS } from './modelRouter';
import type {
  AdaptiveGradeProfile,
  PacingBeat,
  PacingBeatKind,
  PreparedVisualClip,
  SafeCropInsets,
  SourceMediaItem,
  SubjectFocusPoint,
  TrimRange,
  ViralSegment,
  WatermarkZone,
} from '../types/studio';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function clampSafeCrop(crop: SafeCropInsets): SafeCropInsets {
  // Adaptive edge crop: keep 0% on clean borders and apply targeted inset (<= 6%) only where edge marks/letterboxing were detected
  return {
    top: Number(clamp(crop.top || 0, 0, 0.06).toFixed(4)),
    bottom: Number(clamp(crop.bottom || 0, 0, 0.06).toFixed(4)),
    left: Number(clamp(crop.left || 0, 0, 0.06).toFixed(4)),
    right: Number(clamp(crop.right || 0, 0, 0.06).toFixed(4)),
  };
}

function resolveDetectedLogoMasks(
  existing: WatermarkZone[],
  clipDur: number
): WatermarkZone[] {
  const dur = Number(Math.max(1, clipDur).toFixed(2));
  const merged: WatermarkZone[] = [];

  for (const z of existing) {
    if (z.action !== 'gpu_delogo_patch') continue;
    const x1 = Number(clamp(z.box[0], 0, 0.94).toFixed(4));
    const y1 = Number(clamp(z.box[1], 0, 0.94).toFixed(4));
    const x2 = Number(clamp(z.box[2], x1 + 0.03, 1).toFixed(4));
    const y2 = Number(clamp(z.box[3], y1 + 0.03, 1).toFixed(4));
    const startSec = Number(clamp(z.startSec, 0, Math.max(0, dur - 0.15)).toFixed(2));
    const endSec = Number(clamp(z.endSec, startSec + 0.15, dur).toFixed(2));

    // Avoid duplicate overlapping masks on the exact same corner & time window
    const duplicate = merged.some((m) => {
      const overlapX = Math.max(0, Math.min(m.box[2], x2) - Math.max(m.box[0], x1));
      const overlapY = Math.max(0, Math.min(m.box[3], y2) - Math.max(m.box[1], y1));
      const interArea = overlapX * overlapY;
      const areaA = (m.box[2] - m.box[0]) * (m.box[3] - m.box[1]);
      const areaB = (x2 - x1) * (y2 - y1);
      const spatialIoU = interArea / Math.max(0.0001, areaA + areaB - interArea);
      const timeOverlap = Math.min(m.endSec, endSec) - Math.max(m.startSec, startSec) > 0.25;
      return spatialIoU > 0.55 && timeOverlap;
    });
    if (duplicate) continue;

    merged.push({
      id: z.id || `wm_detected_${merged.length + 1}`,
      startSec,
      endSec,
      box: [x1, y1, x2, y2],
      action: 'gpu_delogo_patch',
      label: z.label || 'Detected corner logo patch',
    });
    if (merged.length >= 6) break;
  }

  return merged;
}

function computeAdaptiveGradeProfile(
  meanLuma: number,
  contrastStd: number,
  detailEnergy: number
): AdaptiveGradeProfile {
  const luma = clamp(meanLuma, 0.05, 0.95);
  const std = clamp(contrastStd, 0.03, 0.45);
  const detail = clamp(detailEnergy, 0.01, 0.35);

  // Dark footage lifts shadows smoothly; bright footage preserves highlights with near-zero lift
  const darknessFactor = clamp((0.46 - luma) / 0.32, 0, 1);
  const brightnessFactor = clamp((luma - 0.58) / 0.28, 0, 1);

  const shadowLift = Number((0.006 + darknessFactor * 0.052 - brightnessFactor * 0.004).toFixed(4));
  const exposureShift = Number(
    clamp(0.008 + darknessFactor * 0.036 - brightnessFactor * 0.022, -0.018, 0.048).toFixed(4)
  );

  // Flat/low-contrast scenes get crisp tonal expansion; already high-contrast scenes stay controlled
  const flatnessFactor = clamp((0.21 - std) / 0.14, 0, 1);
  const highContrastFactor = clamp((std - 0.25) / 0.14, 0, 1);
  const contrastGain = Number(
    clamp(
      1.07 + flatnessFactor * 0.08 - highContrastFactor * 0.035 - brightnessFactor * 0.02,
      1.02,
      1.15
    ).toFixed(3)
  );

  // Subtle natural vibrance — restrained on bright/high-contrast scenes to protect skin tones
  const saturationGain = Number(
    clamp(1.09 + flatnessFactor * 0.05 - brightnessFactor * 0.03, 1.04, 1.14).toFixed(3)
  );

  // Soft footage gets clean midtone clarity; noisy dark or already crisp footage restrains sharpening
  const softnessFactor = clamp((0.11 - detail) / 0.08, 0, 1);
  const crispnessFactor = clamp((detail - 0.12) / 0.12, 0, 1);
  const sharpnessGain = Number(
    clamp(
      0.48 + softnessFactor * 0.16 - crispnessFactor * 0.22 - darknessFactor * 0.1,
      0.22,
      0.64
    ).toFixed(3)
  );

  // Adaptive low-variance denoising lifts cleanly in darker footage without softening detailed scenes
  const denoiseStrength = Number(
    clamp(0.2 + darknessFactor * 0.18 - crispnessFactor * 0.06, 0.14, 0.38).toFixed(3)
  );

  // Gentle vignette: lighter on already dark scenes so edges never crush to black
  const vignetteStrength = Number(
    clamp(0.14 - darknessFactor * 0.06 + brightnessFactor * 0.03, 0.06, 0.18).toFixed(3)
  );

  return {
    meanLuma: Number(luma.toFixed(3)),
    contrastStd: Number(std.toFixed(3)),
    detailEnergy: Number(detail.toFixed(3)),
    shadowLift,
    exposureShift,
    contrastGain,
    saturationGain,
    sharpnessGain,
    denoiseStrength,
    vignetteStrength,
  };
}

function sanitizeWatermarkZones(
  zones: WatermarkZone[],
  clipStartSec: number,
  clipEndSec: number
): WatermarkZone[] {
  const clipDur = Math.max(1, clipEndSec - clipStartSec);
  return zones
    .map((z, idx) => {
      const x1 = clamp(z.box[0], 0, 0.95);
      const y1 = clamp(z.box[1], 0, 0.95);
      const x2 = clamp(z.box[2], x1 + 0.02, 1);
      const y2 = clamp(z.box[3], y1 + 0.02, 1);
      const relStart = clamp(z.startSec - clipStartSec, 0, clipDur);
      const relEnd = clamp(
        z.endSec > clipStartSec ? z.endSec - clipStartSec : clipDur,
        relStart + 0.25,
        clipDur
      );
      return {
        id: z.id || `wm_${idx + 1}`,
        startSec: Number(relStart.toFixed(2)),
        endSec: Number(relEnd.toFixed(2)),
        box: [x1, y1, x2, y2] as [number, number, number, number],
        action: z.action,
        label: z.label || 'Corner watermark',
      };
    })
    .filter((z) => {
      // Only keep zones near edges/corners so center subject is untouched
      const cx = (z.box[0] + z.box[2]) / 2;
      const cy = (z.box[1] + z.box[3]) / 2;
      const nearEdge = cx < 0.28 || cx > 0.72 || cy < 0.16 || cy > 0.84;
      const boxArea = (z.box[2] - z.box[0]) * (z.box[3] - z.box[1]);
      return nearEdge && boxArea <= 0.12;
    });
}

function normalizePacingBeats(
  rawBeats: PacingBeat[] | undefined,
  clipDur: number,
  climaxRelSec: number
): PacingBeat[] {
  const safeDur = Number(Math.max(1.5, clipDur).toFixed(2));
  const chainContinuity = (beats: PacingBeat[]): PacingBeat[] => {
    const out: PacingBeat[] = [];
    for (let i = 0; i < beats.length; i++) {
      const curr = { ...beats[i] };
      if (i > 0) {
        const prev = out[i - 1];
        curr.startSec = prev.endSec;
        // Preserve visual continuity across connected narrative beats while allowing crisp motivated framing shifts on cuts
        const isHardCut =
          curr.kind === 'clean_cut' ||
          curr.kind === 'jump_trim_pause' ||
          curr.kind === 'twist_transition';
        const maxZoomStep = isHardCut ? 0.045 : 0.022;
        curr.zoomFrom = Number(
          clamp(
            curr.zoomFrom,
            Math.max(1.03, prev.zoomTo - maxZoomStep),
            Math.min(1.12, prev.zoomTo + maxZoomStep)
          ).toFixed(3)
        );
        curr.zoomTo = Number(clamp(curr.zoomTo, 1.03, 1.13).toFixed(3));
        // Keep consecutive pans gentle and alternating smoothly through frame center
        curr.panX = Number(clamp(curr.panX, -0.009, 0.009).toFixed(4));
        curr.panY = Number(clamp(curr.panY, -0.007, 0.006).toFixed(4));
      }
      out.push(curr);
    }
    if (out.length > 0) {
      out[0].startSec = 0;
      out[out.length - 1].endSec = safeDur;
    }
    return out;
  };

  if (Array.isArray(rawBeats) && rawBeats.length >= 2) {
    const bounded: PacingBeat[] = [];
    let cursor = 0;
    for (let i = 0; i < rawBeats.length; i++) {
      const b = rawBeats[i];
      const startSec = Number(Math.max(cursor, clamp(b.startSec, 0, safeDur - 0.3)).toFixed(2));
      const endSec =
        i === rawBeats.length - 1
          ? safeDur
          : Number(clamp(b.endSec, startSec + 0.35, safeDur).toFixed(2));
      if (endSec - startSec < 0.2) continue;
      bounded.push({
        ...b,
        startSec,
        endSec,
        zoomFrom: clamp(b.zoomFrom, 1.03, 1.12),
        zoomTo: clamp(b.zoomTo, 1.03, 1.13),
        panX: clamp(b.panX, -0.009, 0.009),
        panY: clamp(b.panY, -0.007, 0.006),
        transitionFlash: clamp(b.transitionFlash, 0, 0.14),
      });
      cursor = endSec;
      if (cursor >= safeDur - 0.05) break;
    }
    if (bounded.length >= 2) {
      return chainContinuity(bounded);
    }
  }

  // Synthesize varied multi-beat scene plan preserving full duration when scan beats are unavailable
  const beatCount =
    safeDur <= 16
      ? 3
      : safeDur <= 45
      ? 5
      : Math.max(7, Math.min(18, Math.round(safeDur / 9.5)));
  const hookEnd = Number(Math.min(safeDur * 0.3, safeDur > 45 ? 3.0 : 2.2).toFixed(2));
  const payoffStart = Number(
    Math.max(hookEnd + 0.8, safeDur - Math.min(9.0, Math.max(2.2, safeDur * 0.13))).toFixed(2)
  );
  const middleCount = Math.max(1, beatCount - 2);
  const middleSpan = (payoffStart - hookEnd) / middleCount;
  const cycleKinds: PacingBeatKind[] = ['clean_cut', 'zoom_accent', 'jump_trim_pause'];

  const out: PacingBeat[] = [
    {
      startSec: 0,
      endSec: hookEnd,
      kind: 'hook_impact',
      zoomFrom: 1.09,
      zoomTo: 1.045,
      panX: 0,
      panY: -0.005,
      transitionFlash: 0.11,
      motionIntensity: 0.75,
    },
  ];

  for (let m = 0; m < middleCount; m++) {
    const bStart = Number((hookEnd + m * middleSpan).toFixed(2));
    const bEnd = Number((m === middleCount - 1 ? payoffStart : hookEnd + (m + 1) * middleSpan).toFixed(2));
    const isClimax = climaxRelSec >= bStart && climaxRelSec <= bEnd;
    const kind: PacingBeatKind = isClimax
      ? 'twist_transition'
      : cycleKinds[m % cycleKinds.length];
    const pullOut = kind === 'zoom_accent' && m % 2 === 1;
    out.push({
      startSec: bStart,
      endSec: bEnd,
      kind,
      zoomFrom: kind === 'jump_trim_pause' ? 1.075 : pullOut ? 1.095 : 1.045,
      zoomTo: kind === 'twist_transition' ? 1.125 : kind === 'jump_trim_pause' ? 1.11 : pullOut ? 1.045 : 1.095,
      panX: m % 2 === 0 ? 0.008 : -0.008,
      panY: m % 3 === 0 ? 0.004 : -0.004,
      transitionFlash: kind === 'twist_transition' ? 0.13 : kind === 'clean_cut' ? 0.06 : 0.04,
      motionIntensity: isClimax ? 0.9 : 0.45,
    });
  }

  out.push({
    startSec: payoffStart,
    endSec: safeDur,
    kind: 'payoff_reveal',
    zoomFrom: 1.055,
    zoomTo: 1.115,
    panX: 0,
    panY: 0.004,
    transitionFlash: 0.12,
    motionIntensity: 0.8,
  });

  return chainContinuity(out);
}

async function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  const maxT = Math.max(0, (video.duration || timeSec + 0.1) - 0.06);
  const clamped = clamp(timeSec, 0, maxT);
  if (
    Math.abs(video.currentTime - clamped) < 0.01 &&
    video.readyState >= 2 &&
    video.videoWidth > 0
  ) {
    return;
  }
  await new Promise<void>((resolve) => {
    const done = () => {
      video.onseeked = null;
      resolve();
    };
    const timer = window.setTimeout(done, 4500);
    video.onseeked = () => {
      window.clearTimeout(timer);
      done();
    };
    try {
      video.currentTime = clamped;
    } catch {
      window.clearTimeout(timer);
      done();
    }
  });
  if (video.readyState < 2 || video.videoWidth <= 0) {
    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 2000;
      const poll = window.setInterval(() => {
        if ((video.readyState >= 2 && video.videoWidth > 0) || Date.now() >= deadline) {
          window.clearInterval(poll);
          resolve();
        }
      }, 35);
    });
  }
}

/**
 * Lightweight browser-native WebAudio Speech-Activity Detection (VAD, 0 API quota):
 * Decodes source audio locally (capped at <= 28MB blobs for mobile RAM safety) and scans
 * 25ms RMS windows against an adaptive noise floor to measure leading & trailing silence.
 */
async function detectAudioDeadAirBounds(
  source: SourceMediaItem,
  totalDur: number
): Promise<{ leadingSilenceSec: number; trailingSilenceSec: number; hasAudio: boolean }> {
  if (
    totalDur < 4 ||
    typeof window === 'undefined' ||
    !source.blob ||
    source.blob.size === 0 ||
    source.blob.size > 28 * 1024 * 1024
  ) {
    return { leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false };
  }

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    return { leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false };
  }

  let ctx: AudioContext | null = null;
  try {
    const rawBuf = await source.blob.arrayBuffer();
    ctx = new AudioCtx();
    const decoded = await Promise.race<AudioBuffer | null>([
      ctx.decodeAudioData(rawBuf.slice(0)),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 3500)),
    ]);
    if (!decoded || decoded.length < 256 || decoded.sampleRate <= 0) {
      return { leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false };
    }

    const ch = decoded.getChannelData(0);
    const sr = decoded.sampleRate;
    const winSamples = Math.max(128, Math.floor(sr * 0.025));
    const totalWins = Math.floor(ch.length / winSamples);
    if (totalWins < 16) {
      return { leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false };
    }

    const rmsList = new Float32Array(totalWins);
    let peakRms = 0;
    let sumRms = 0;
    for (let w = 0; w < totalWins; w++) {
      const start = w * winSamples;
      const end = Math.min(ch.length, start + winSamples);
      let sq = 0;
      for (let i = start; i < end; i += 2) {
        const v = ch[i];
        sq += v * v;
      }
      const rms = Math.sqrt(sq / Math.max(1, Math.ceil((end - start) / 2)));
      rmsList[w] = rms;
      sumRms += rms;
      if (rms > peakRms) peakRms = rms;
    }

    if (peakRms < 0.005) {
      return { leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false };
    }

    const meanRms = sumRms / totalWins;
    const speechFloor = Math.max(0.012, Math.min(peakRms * 0.14, meanRms * 0.35));

    // Require 2 consecutive active windows (50ms) so single clicks don't fool VAD
    let firstActiveWin = 0;
    for (let w = 0; w < totalWins - 1; w++) {
      if (rmsList[w] >= speechFloor && rmsList[w + 1] >= speechFloor * 0.8) {
        firstActiveWin = w;
        break;
      }
    }
    let lastActiveWin = totalWins - 1;
    for (let w = totalWins - 1; w >= 1; w--) {
      if (rmsList[w] >= speechFloor && rmsList[w - 1] >= speechFloor * 0.8) {
        lastActiveWin = w;
        break;
      }
    }

    const winSec = winSamples / sr;
    const leadingRaw = Math.max(0, firstActiveWin * winSec - 0.08);
    const trailingRaw = Math.max(0, (totalWins - 1 - lastActiveWin) * winSec - 0.12);
    return {
      leadingSilenceSec: Number(clamp(leadingRaw, 0, 0.85).toFixed(2)),
      trailingSilenceSec: Number(clamp(trailingRaw, 0, 2.4).toFixed(2)),
      hasAudio: true,
    };
  } catch {
    return { leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false };
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Conservatively detects dark/blank or frozen intro dead-air (up to 0.85s) at the start
 * of clips >= 6s so videos hook immediately without truncating real visual action.
 */
async function detectLeadingDeadAirSec(
  source: SourceMediaItem,
  totalDur: number
): Promise<number> {
  if (totalDur < 6 || typeof document === 'undefined') return 0;
  const probeTimes = [0.02, 0.25, 0.5, 0.78];
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.width = '2px';
  video.style.height = '2px';
  video.style.opacity = '0.001';
  if (document.body) document.body.appendChild(video);
  video.src = source.objectUrl;

  try {
    if (video.readyState < 2 || video.videoWidth <= 0) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 4000);
        const ready = () => {
          if (video.readyState >= 2 && video.videoWidth > 0) {
            window.clearTimeout(timer);
            resolve();
          }
        };
        video.onloadeddata = ready;
        video.oncanplay = ready;
        video.onerror = () => {
          window.clearTimeout(timer);
          resolve();
        };
        video.load();
      });
    }
    if (video.readyState < 2 || video.videoWidth <= 0) return 0;

    const cw = 48;
    const ch = 48;
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 0;

    let trimTo = 0;
    for (let i = 0; i < probeTimes.length; i++) {
      await seekVideo(video, probeTimes[i]);
      if (video.readyState < 2 || video.videoWidth <= 0) break;
      ctx.drawImage(video, 0, 0, cw, ch);
      const data = ctx.getImageData(0, 0, cw, ch).data;
      let sumLuma = 0;
      let sumSq = 0;
      const n = cw * ch;
      for (let p = 0; p < data.length; p += 4) {
        const l = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        sumLuma += l;
        sumSq += l * l;
      }
      const meanLuma = sumLuma / n;
      const stdLuma = Math.sqrt(Math.max(0, sumSq / n - meanLuma * meanLuma));
      // Blank/black fade-in or flat solid card has very low brightness or near-zero texture variance
      if (meanLuma < 14 || stdLuma < 4.5) {
        trimTo = Math.min(0.85, probeTimes[i] + 0.14);
      } else {
        break;
      }
    }
    return Number(trimTo.toFixed(2));
  } catch {
    return 0;
  } finally {
    video.onloadeddata = null;
    video.oncanplay = null;
    video.onerror = null;
    video.onseeked = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (video.parentNode) video.parentNode.removeChild(video);
  }
}

/**
 * Probes the final tail of a clip against a reference mid-body frame to dynamically distinguish:
 * 1) Full-frame static, solid, or uniform-border end-cards -> trim cleanly (`outroTrimSec`)
 * 2) Localized trailing corner/edge logo overlays over live action -> mask only that detected corner (`trailingLogoZones`)
 * Never applies a blind cut when real motion continues through the end of the clip.
 */
async function detectTrailingOutroAndLogos(
  source: SourceMediaItem,
  totalDur: number
): Promise<{ outroTrimSec: number; trailingLogoZones: WatermarkZone[] }> {
  if (totalDur < 4 || typeof document === 'undefined') {
    return { outroTrimSec: 0, trailingLogoZones: [] };
  }
  const maxDetectTrim = totalDur >= 10 ? 2.65 : Math.min(1.8, totalDur * 0.28);
  const offsetsFromEnd = [0.14, 0.5, 0.92, 1.4, 1.95, 2.5].filter((o) => o <= maxDetectTrim);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.width = '2px';
  video.style.height = '2px';
  video.style.opacity = '0.001';
  if (document.body) document.body.appendChild(video);
  video.src = source.objectUrl;

  try {
    if (video.readyState < 2 || video.videoWidth <= 0) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 4000);
        const ready = () => {
          if (video.readyState >= 2 && video.videoWidth > 0) {
            window.clearTimeout(timer);
            resolve();
          }
        };
        video.onloadeddata = ready;
        video.oncanplay = ready;
        video.onerror = () => {
          window.clearTimeout(timer);
          resolve();
        };
        video.load();
      });
    }
    if (video.readyState < 2 || video.videoWidth <= 0) {
      return { outroTrimSec: 0, trailingLogoZones: [] };
    }

    const cw = 48;
    const ch = 48;
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { outroTrimSec: 0, trailingLogoZones: [] };

    const cornerDefs: {
      id: string;
      label: string;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      box: [number, number, number, number];
    }[] = [
      { id: 'wm_tail_tl', label: 'Trailing top-left logo', x0: 0, y0: 0, x1: 14, y1: 7, box: [0.0, 0.0, 0.3, 0.14] },
      { id: 'wm_tail_tr', label: 'Trailing top-right logo', x0: 34, y0: 0, x1: 48, y1: 7, box: [0.7, 0.0, 1.0, 0.14] },
      { id: 'wm_tail_bl', label: 'Trailing bottom-left logo', x0: 0, y0: 41, x1: 16, y1: 48, box: [0.0, 0.85, 0.34, 1.0] },
      { id: 'wm_tail_br', label: 'Trailing bottom-right logo', x0: 32, y0: 41, x1: 48, y1: 48, box: [0.66, 0.85, 1.0, 1.0] },
      { id: 'wm_tail_tc', label: 'Trailing top-center tag', x0: 14, y0: 0, x1: 34, y1: 6, box: [0.28, 0.0, 0.72, 0.12] },
      { id: 'wm_tail_bc', label: 'Trailing bottom-center ID', x0: 14, y0: 42, x1: 34, y1: 48, box: [0.28, 0.87, 0.72, 1.0] },
    ];

    const tailFrames: { timeSec: number; pixels: Uint8ClampedArray }[] = [];
    let trimFromEnd = 0;
    let prevPixels: Uint8ClampedArray | null = null;
    let keepCheckingOutro = true;

    for (let i = 0; i < offsetsFromEnd.length; i++) {
      const off = offsetsFromEnd[i];
      const probeT = Math.max(0.4, totalDur - off);
      await seekVideo(video, probeT);
      if (video.readyState < 2 || video.videoWidth <= 0) break;
      ctx.drawImage(video, 0, 0, cw, ch);
      const data = ctx.getImageData(0, 0, cw, ch).data;
      const snapshot = new Uint8ClampedArray(data);
      if (tailFrames.length < 4) {
        tailFrames.push({ timeSec: probeT, pixels: snapshot });
      }

      if (keepCheckingOutro) {
        let sumLuma = 0;
        let sumSq = 0;
        let borderLumaSum = 0;
        let borderLumaSq = 0;
        let borderCount = 0;
        let diffSum = 0;
        const n = cw * ch;

        for (let y = 0; y < ch; y++) {
          for (let x = 0; x < cw; x++) {
            const p = (y * cw + x) * 4;
            const l = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
            sumLuma += l;
            sumSq += l * l;
            if (x < 6 || x >= cw - 6 || y < 6 || y >= ch - 6) {
              borderLumaSum += l;
              borderLumaSq += l * l;
              borderCount++;
            }
            if (prevPixels) {
              diffSum +=
                Math.abs(data[p] - prevPixels[p]) +
                Math.abs(data[p + 1] - prevPixels[p + 1]) +
                Math.abs(data[p + 2] - prevPixels[p + 2]);
            }
          }
        }
        const meanLuma = sumLuma / n;
        const stdLuma = Math.sqrt(Math.max(0, sumSq / n - meanLuma * meanLuma));
        const borderMean = borderLumaSum / Math.max(1, borderCount);
        const borderStd = Math.sqrt(
          Math.max(0, borderLumaSq / Math.max(1, borderCount) - borderMean * borderMean)
        );
        const meanDiff = prevPixels ? diffSum / (n * 3) : 99;

        // Detect genuine static, solid, or uniform-border end-card screens (never live dynamic footage)
        const isOutroCard =
          meanLuma < 20 ||
          meanLuma > 240 ||
          stdLuma < 9.5 ||
          (borderMean < 16 && stdLuma < 32) ||
          (borderStd < 12 && stdLuma < 36) ||
          (prevPixels !== null && meanDiff < 2.6) ||
          (prevPixels !== null &&
            meanDiff < 4.5 &&
            (borderMean < 26 || borderMean > 228 || borderStd < 18));

        if (isOutroCard) {
          trimFromEnd = Math.min(maxDetectTrim, off + 0.18);
          prevPixels = snapshot;
        } else {
          keepCheckingOutro = false;
        }
      }
      if (!keepCheckingOutro && tailFrames.length >= 3) break;
    }

    // If no full-frame outro card was trimmed, inspect tailFrames for localized static high-edge corner logos
    const trailingLogoZones: WatermarkZone[] = [];
    if (trimFromEnd === 0 && tailFrames.length >= 3) {
      // Compare center motion vs corner stability across the last 3 tail frames
      let centerDiffSum = 0;
      let centerCount = 0;
      for (let f = 1; f < tailFrames.length; f++) {
        const a = tailFrames[f - 1].pixels;
        const b = tailFrames[f].pixels;
        for (let y = 12; y < 36; y++) {
          for (let x = 12; x < 36; x++) {
            const p = (y * cw + x) * 4;
            centerDiffSum +=
              (Math.abs(a[p] - b[p]) + Math.abs(a[p + 1] - b[p + 1]) + Math.abs(a[p + 2] - b[p + 2])) / 3;
            centerCount++;
          }
        }
      }
      const centerMotion = centerDiffSum / Math.max(1, centerCount);

      if (centerMotion > 6.5) {
        const tailStartSec = Number(
          Math.max(0, tailFrames[tailFrames.length - 1].timeSec - 0.25).toFixed(2)
        );
        for (const c of cornerDefs) {
          let stableDiff = 0;
          let edgeEnergy = 0;
          let pixelsChecked = 0;
          for (let f = 1; f < tailFrames.length; f++) {
            const a = tailFrames[f - 1].pixels;
            const b = tailFrames[f].pixels;
            for (let y = c.y0; y < c.y1; y++) {
              for (let x = c.x0; x < c.x1; x++) {
                const p = (y * cw + x) * 4;
                stableDiff +=
                  (Math.abs(a[p] - b[p]) +
                    Math.abs(a[p + 1] - b[p + 1]) +
                    Math.abs(a[p + 2] - b[p + 2])) /
                  3;
                if (x + 1 < c.x1) {
                  const pr = (y * cw + x + 1) * 4;
                  const l1 = 0.299 * a[p] + 0.587 * a[p + 1] + 0.114 * a[p + 2];
                  const l2 = 0.299 * a[pr] + 0.587 * a[pr + 1] + 0.114 * a[pr + 2];
                  edgeEnergy += Math.abs(l1 - l2);
                }
                pixelsChecked++;
              }
            }
          }
          const avgDiff = stableDiff / Math.max(1, pixelsChecked);
          const avgEdge = edgeEnergy / Math.max(1, pixelsChecked);
          // A corner badge/logo is temporally locked (very low diff) AND has crisp text/icon edges
          if (avgDiff < Math.min(4.2, centerMotion * 0.42) && avgEdge > 11.5) {
            trailingLogoZones.push({
              id: c.id,
              startSec: tailStartSec,
              endSec: Number(totalDur.toFixed(2)),
              box: c.box,
              action: 'gpu_delogo_patch',
              label: c.label,
            });
          }
        }
      }
    }

    return {
      outroTrimSec: Number(trimFromEnd.toFixed(2)),
      trailingLogoZones,
    };
  } catch {
    return { outroTrimSec: 0, trailingLogoZones: [] };
  } finally {
    video.onloadeddata = null;
    video.oncanplay = null;
    video.onerror = null;
    video.onseeked = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (video.parentNode) video.parentNode.removeChild(video);
  }
}

async function buildStampedContactSheet(params: {
  source: SourceMediaItem;
  startSec: number;
  endSec: number;
  crop: SafeCropInsets;
}): Promise<{
  jpegBase64: string;
  timestampsSec: number[];
  framesRendered: number;
  contactSheetBytes: number;
  gradeProfile: AdaptiveGradeProfile;
  subjectFocus: SubjectFocusPoint;
}> {
  const { source, startSec, endSec, crop } = params;
  const clipDur = Math.max(1, endSec - startSec);
  // Sample 12 frames (4x3) for 1-2+ minute explainers and 9 frames (3x3) for shorter clips
  const cols = clipDur > 45 ? 4 : 3;
  const rows = 3;
  const totalTiles = cols * rows;
  const timestampsSec: number[] = [];

  for (let i = 0; i < totalTiles; i++) {
    const frac = totalTiles === 1 ? 0.5 : i / (totalTiles - 1);
    const localSec = Number(
      clamp(frac * Math.max(0.5, clipDur - 0.15) + 0.05, 0, clipDur).toFixed(2)
    );
    timestampsSec.push(localSec);
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.top = '0';
  video.style.width = '2px';
  video.style.height = '2px';
  video.style.opacity = '0.001';
  video.style.pointerEvents = 'none';
  if (typeof document !== 'undefined' && document.body) {
    document.body.appendChild(video);
  }
  video.src = source.objectUrl;

  try {
    if (video.readyState < 2 || video.videoWidth <= 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error('Timed out extracting keyframes for contact sheet.')),
          45000
        );
        const onReady = () => {
          if (video.readyState >= 2 && video.videoWidth > 0) {
            window.clearTimeout(timer);
            video.onloadeddata = null;
            video.oncanplay = null;
            resolve();
          }
        };
        video.onloadeddata = onReady;
        video.oncanplay = onReady;
        video.onerror = () => {
          window.clearTimeout(timer);
          reject(new Error('Unable to decode source video keyframes.'));
        };
        video.load();
      });
    }

    const vw = video.videoWidth || source.width || 1080;
    const vh = video.videoHeight || source.height || 1920;
    // Match exact 9:16 edited vertical framing (3x3 or 4x3) so Step 3 sees full scene progression
    const tileW = cols === 4 ? 192 : 216;
    const tileH = cols === 4 ? 340 : 384;
    const canvas = document.createElement('canvas');
    canvas.width = cols * tileW;
    canvas.height = rows * tileH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error(
        'Step 2 failed: browser 2D Canvas is unavailable to clean & grade video frames.'
      );
    }

    // Lightweight raw-frame meter canvas (64x64) to measure true luminance, contrast & edge detail
    const meterW = 64;
    const meterH = 64;
    const meterCanvas = document.createElement('canvas');
    meterCanvas.width = meterW;
    meterCanvas.height = meterH;
    const meterCtx = meterCanvas.getContext('2d', { willReadFrequently: true });

    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const sx = Math.round(vw * crop.left);
    const sy = Math.round(vh * crop.top);
    const sw = Math.max(16, Math.round(vw * (1 - crop.left - crop.right)));
    const sh = Math.max(16, Math.round(vh * (1 - crop.top - crop.bottom)));
    const srcAspect = sw / Math.max(1, sh);
    const dstAspect = tileW / tileH;

    // Optional browser-native Shape Detection FaceDetector (0 downloads, 0 API quota)
    const NativeFaceDetector = (
      window as unknown as {
        FaceDetector?: new (opts?: { fastMode?: boolean; maxDetectedFaces?: number }) => {
          detect: (
            src: CanvasImageSource
          ) => Promise<{ boundingBox: { x: number; y: number; width: number; height: number } }[]>;
        };
      }
    ).FaceDetector;
    const faceDetector = NativeFaceDetector
      ? (() => {
          try {
            return new NativeFaceDetector({ fastMode: true, maxDetectedFaces: 2 });
          } catch {
            return null;
          }
        })()
      : null;

    // Lightweight 64x64 full-source tracker for MediaPipe-style face/speaker + mouth motion region tracking
    const trackW = 64;
    const trackH = 64;
    const trackCanvas = document.createElement('canvas');
    trackCanvas.width = trackW;
    trackCanvas.height = trackH;
    const trackCtx = trackCanvas.getContext('2d', { willReadFrequently: true });

    let prevTrackPx: Uint8ClampedArray | null = null;
    let focusWeightedX = 0;
    let focusWeightedY = 0;
    let focusTotalWeight = 0;
    let usedNativeFaceDetector = false;

    // Pass 1 (lightweight probe on 5 evenly spaced frames) resolves active speaker/face anchor BEFORE cropping tiles
    const probeIndices = Array.from(
      new Set([
        0,
        Math.floor(totalTiles * 0.25),
        Math.floor(totalTiles * 0.5),
        Math.floor(totalTiles * 0.75),
        Math.max(0, totalTiles - 1),
      ])
    ).filter((idx) => idx >= 0 && idx < totalTiles);

    for (const pi of probeIndices) {
      const absSec = startSec + timestampsSec[pi];
      await seekVideo(video, absSec);
      if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) continue;

      if (faceDetector) {
        try {
          const faces = await faceDetector.detect(video);
          if (faces && faces.length > 0) {
            // Prioritize the largest / most prominent face
            const primary = faces.reduce((best, f) =>
              f.boundingBox.width * f.boundingBox.height >
              best.boundingBox.width * best.boundingBox.height
                ? f
                : best
            );
            const fx = clamp((primary.boundingBox.x + primary.boundingBox.width * 0.5 - sx) / Math.max(1, sw), 0.15, 0.85);
            const fy = clamp((primary.boundingBox.y + primary.boundingBox.height * 0.45 - sy) / Math.max(1, sh), 0.2, 0.65);
            const areaWeight = clamp((primary.boundingBox.width * primary.boundingBox.height) / Math.max(1, sw * sh) * 28, 1.2, 4.0);
            focusWeightedX += fx * areaWeight;
            focusWeightedY += fy * areaWeight;
            focusTotalWeight += areaWeight;
            usedNativeFaceDetector = true;
            continue;
          }
        } catch {
          // Fall through cleanly to deterministic skin + mouth-motion speaker tracker
        }
      }

      if (trackCtx) {
        try {
          trackCtx.drawImage(video, sx, sy, sw, sh, 0, 0, trackW, trackH);
          const px = trackCtx.getImageData(0, 0, trackW, trackH).data;
          let frameWx = 0;
          let frameWy = 0;
          let frameW = 0;
          // Scan inner face/speaker envelope (x: 10%..90%, y: 8%..76%) combining YCbCr skin-tone + facial edge + mouth motion
          for (let y = 5; y < 49; y++) {
            const normY = y / trackH;
            // Upper-center portrait prior favors face/mouth regions over torso/background
            const yPrior = normY >= 0.14 && normY <= 0.62 ? 1.35 : 0.72;
            for (let x = 6; x < 58; x++) {
              const p = (y * trackW + x) * 4;
              const r = px[p];
              const g = px[p + 1];
              const b = px[p + 2];
              const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
              const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
              const isSkin =
                r > 60 &&
                g > 35 &&
                b > 20 &&
                r > g &&
                r > b &&
                cb >= 77 &&
                cb <= 127 &&
                cr >= 133 &&
                cr <= 173;

              const pr = p + 4;
              const edge =
                (Math.abs(r - px[pr]) + Math.abs(g - px[pr + 1]) + Math.abs(b - px[pr + 2])) / 765;
              let motion = 0;
              if (prevTrackPx) {
                motion =
                  (Math.abs(r - prevTrackPx[p]) +
                    Math.abs(g - prevTrackPx[p + 1]) +
                    Math.abs(b - prevTrackPx[p + 2])) /
                  765;
              }

              // Active speaker/mouth region has skin + local detail + localized temporal motion
              let score = 0;
              if (isSkin) {
                score = (0.9 + edge * 1.4 + motion * 2.2) * yPrior;
              } else if (edge > 0.12 && motion > 0.06) {
                score = (edge * 0.5 + motion * 1.1) * yPrior;
              }
              if (score > 0.12) {
                frameWx += (x / trackW) * score;
                frameWy += normY * score;
                frameW += score;
              }
            }
          }
          prevTrackPx = new Uint8ClampedArray(px);
          if (frameW > 22) {
            const conf = clamp(frameW / 180, 0.25, 1.0);
            focusWeightedX += (frameWx / frameW) * conf;
            focusWeightedY += (frameWy / frameW) * conf;
            focusTotalWeight += conf;
          }
        } catch {
          // Ignore single frame tracking failure
        }
      }
    }

    const focusConfidence = Number(clamp(focusTotalWeight / Math.max(1, probeIndices.length), 0, 1).toFixed(3));
    const rawFocusX = focusTotalWeight > 0 ? focusWeightedX / focusTotalWeight : 0.5;
    const rawFocusY = focusTotalWeight > 0 ? focusWeightedY / focusTotalWeight : 0.45;
    // Blend gently toward center when confidence is low so wide B-roll stays balanced
    const blend = clamp(focusConfidence * 1.15, 0, 1);
    const subjectFocus: SubjectFocusPoint = {
      x: Number(clamp(0.5 + (rawFocusX - 0.5) * blend, 0.24, 0.76).toFixed(4)),
      y: Number(clamp(0.45 + (rawFocusY - 0.45) * blend * 0.75, 0.3, 0.52).toFixed(4)),
      confidence: focusConfidence,
      method: usedNativeFaceDetector
        ? 'face_detector'
        : focusConfidence >= 0.22
        ? 'speaker_region'
        : 'center',
    };

    let coverSx = sx;
    let coverSy = sy;
    let coverSw = sw;
    let coverSh = sh;
    if (srcAspect > dstAspect) {
      coverSw = Math.round(sh * dstAspect);
      const targetCx = sx + Math.round(sw * subjectFocus.x);
      coverSx = clamp(targetCx - Math.round(coverSw / 2), sx, sx + sw - coverSw);
    } else {
      coverSh = Math.round(sw / dstAspect);
      const targetCy = sy + Math.round(sh * subjectFocus.y);
      coverSy = clamp(targetCy - Math.round(coverSh / 2), sy, sy + sh - coverSh);
    }

    let framesRendered = 0;
    let totalLumaSum = 0;
    let totalLumaSqSum = 0;
    let totalDetailSum = 0;
    let totalMeterPixels = 0;
    let totalDetailPairs = 0;

    for (let i = 0; i < totalTiles; i++) {
      const localSec = timestampsSec[i];
      const absSec = startSec + localSec;

      await seekVideo(video, absSec);

      const col = i % cols;
      const row = Math.floor(i / cols);
      const dx = col * tileW;
      const dy = row * tileH;

      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        try {
          let frameFilter = 'contrast(1.07) saturate(1.09) brightness(1.015)';
          if (meterCtx) {
            meterCtx.drawImage(video, coverSx, coverSy, coverSw, coverSh, 0, 0, meterW, meterH);
            const px = meterCtx.getImageData(0, 0, meterW, meterH).data;
            let fLumaSum = 0;
            let fLumaSqSum = 0;
            let fDetailSum = 0;
            let fPairs = 0;
            const fN = meterW * meterH;
            for (let y = 0; y < meterH; y++) {
              for (let x = 0; x < meterW; x++) {
                const p = (y * meterW + x) * 4;
                const l = (0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2]) / 255;
                fLumaSum += l;
                fLumaSqSum += l * l;
                if (x + 1 < meterW) {
                  const pr = p + 4;
                  const lr = (0.299 * px[pr] + 0.587 * px[pr + 1] + 0.114 * px[pr + 2]) / 255;
                  fDetailSum += Math.abs(l - lr);
                  fPairs++;
                }
              }
            }
            totalLumaSum += fLumaSum;
            totalLumaSqSum += fLumaSqSum;
            totalDetailSum += fDetailSum;
            totalMeterPixels += fN;
            totalDetailPairs += fPairs;

            const fMean = fLumaSum / fN;
            const fStd = Math.sqrt(Math.max(0, fLumaSqSum / fN - fMean * fMean));
            const fDetail = fDetailSum / Math.max(1, fPairs);
            const tileGrade = computeAdaptiveGradeProfile(fMean, fStd, fDetail);
            const brightMul = clamp(1 + tileGrade.exposureShift + tileGrade.shadowLift * 0.45, 0.97, 1.1);
            frameFilter = `contrast(${tileGrade.contrastGain.toFixed(3)}) saturate(${tileGrade.saturationGain.toFixed(3)}) brightness(${brightMul.toFixed(3)})`;
          }

          ctx.save();
          ctx.filter = frameFilter;
          ctx.drawImage(video, coverSx, coverSy, coverSw, coverSh, dx, dy, tileW, tileH);
          ctx.restore();
          framesRendered += 1;
        } catch {
          // Skip individual tile failure; verified below via framesRendered check
        }
      }

      // Timestamp stamp for exact second-by-second action alignment in Step 3
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.fillRect(dx + 8, dy + 8, 86, 24);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '700 13px "JetBrains Mono", monospace';
      ctx.fillText(`T=${localSec.toFixed(1)}s`, dx + 15, dy + 24);
    }

    if (framesRendered === 0) {
      throw new Error(
        'Step 2 could not render any readable video frames onto the canvas. Please upload a standard H.264 MP4 or WebM file.'
      );
    }

    const clipMeanLuma = totalMeterPixels > 0 ? totalLumaSum / totalMeterPixels : 0.48;
    const clipContrastStd =
      totalMeterPixels > 0
        ? Math.sqrt(Math.max(0, totalLumaSqSum / totalMeterPixels - clipMeanLuma * clipMeanLuma))
        : 0.2;
    const clipDetailEnergy =
      totalDetailPairs > 0 ? totalDetailSum / totalDetailPairs : 0.085;
    const gradeProfile = computeAdaptiveGradeProfile(
      clipMeanLuma,
      clipContrastStd,
      clipDetailEnergy
    );

    // Verify rendered contact sheet actually contains non-uniform pixel content (not a solid blank frame)
    try {
      const probeData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let minLuma = 255;
      let maxLuma = 0;
      for (let p = 0; p < probeData.length; p += 256) {
        const l = probeData[p] * 0.299 + probeData[p + 1] * 0.587 + probeData[p + 2] * 0.114;
        if (l < minLuma) minLuma = l;
        if (l > maxLuma) maxLuma = l;
      }
      if (maxLuma - minLuma < 2) {
        throw new Error(
          'Step 2 rendered only blank solid frames from this video. Check that the uploaded video file plays normally.'
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Step 2')) {
        throw err;
      }
      throw new Error(
        'Step 2 canvas pixels were blocked by cross-origin security (CORS). Upload the video file locally instead of using a protected URL.'
      );
    }

    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    const jpegBase64 = dataUrl.split(',')[1] ?? '';
    const contactSheetBytes = Math.round((jpegBase64.length * 3) / 4);
    if (jpegBase64.length <= 500 || contactSheetBytes <= 500) {
      throw new Error(
        'Step 2 generated an empty contact sheet JPEG. Please re-upload a standard MP4 or WebM video.'
      );
    }
    return {
      jpegBase64,
      timestampsSec,
      framesRendered,
      contactSheetBytes,
      gradeProfile,
      subjectFocus,
    };
  } finally {
    video.onloadeddata = null;
    video.oncanplay = null;
    video.onerror = null;
    video.onseeked = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (video.parentNode) {
      video.parentNode.removeChild(video);
    }
  }
}

function applyCustomEditInstructionsToBeats(
  beats: PacingBeat[],
  customInstructions: string
): PacingBeat[] {
  const lower = customInstructions.trim().toLowerCase();
  if (!lower || beats.length === 0) return beats;

  const wantsFast = /\b(fast|quick|punchy|rapid|high energy|hyper|energetic|snappy)\b/.test(lower);
  const wantsSlow = /\b(slow|calm|steady|smooth|cinematic|relaxed|documentary|no zoom|minimal)\b/.test(
    lower
  );
  const wantsZoom = /\b(zoom|close[- ]?up|punch[- ]?in|dramatic)\b/.test(lower);

  if (!wantsFast && !wantsSlow && !wantsZoom) return beats;

  return beats.map((b) => {
    let zoomFrom = b.zoomFrom;
    let zoomTo = b.zoomTo;
    let flash = b.transitionFlash;
    if (wantsSlow) {
      zoomFrom = Number(clamp(1.02 + (zoomFrom - 1.02) * 0.45, 1.02, 1.06).toFixed(3));
      zoomTo = Number(clamp(1.03 + (zoomTo - 1.03) * 0.45, 1.02, 1.07).toFixed(3));
      flash = Number((flash * 0.45).toFixed(3));
    } else if (wantsFast || wantsZoom) {
      const boost = wantsZoom ? 0.025 : 0.015;
      zoomTo = Number(clamp(zoomTo + boost, 1.04, 1.13).toFixed(3));
      flash = Number(clamp(flash + (wantsFast ? 0.025 : 0.015), 0, 0.14).toFixed(3));
    }
    return {
      ...b,
      zoomFrom,
      zoomTo,
      transitionFlash: flash,
    };
  });
}

/**
 * STAGE 1 (Clean Base Video Assembly):
 * Inspects real duration & keyframes locally, trims dead-air/detected end-cards,
 * adapts scene cuts & pacing to Custom Editing Instructions, and preserves full duration.
 */
export async function inspectAndSliceSegmentsStep1(params: {
  source: SourceMediaItem;
  customInstructions?: string;
  onProgress?: (detail: string) => void;
}): Promise<{ segments: ViralSegment[]; inspectorModel: string; framesSampled: number }> {
  const { source, customInstructions = '', onProgress } = params;
  if (
    !source ||
    !source.objectUrl ||
    !Number.isFinite(source.durationSec) ||
    source.durationSec <= 0 ||
    source.width <= 0 ||
    source.height <= 0
  ) {
    throw new Error(
      'Stage 1 failed: source video metadata is incomplete or unreadable. Please upload a valid local MP4/MOV/WebM video file.'
    );
  }

  onProgress?.('Scanning real source duration, scene cuts, and corner marks locally...');

  const scan = await analyzeVideoTimelineLocally(source, onProgress);
  if (scan.framesSampled <= 0) {
    throw new Error(
      'Stage 1 failed: zero video frames could be decoded from this source. Please upload a standard H.264 MP4 or WebM file directly.'
    );
  }

  const totalDur = Math.max(1, source.durationSec);
  const lowerInstr = customInstructions.trim().toLowerCase();
  const forceKeepFullEnd = /\b(keep full|no trim|don'?t trim|do not trim|keep outro)\b/.test(
    lowerInstr
  );

  // Signal-driven outro & trailing corner logo detection + WebAudio VAD silence check (0 API quota)
  const [tailScan, audioVad] = await Promise.all([
    detectTrailingOutroAndLogos(source, totalDur),
    forceKeepFullEnd
      ? Promise.resolve({ leadingSilenceSec: 0, trailingSilenceSec: 0, hasAudio: false })
      : detectAudioDeadAirBounds(source, totalDur),
  ]);
  const corroboratedBumperTrim = forceKeepFullEnd
    ? 0
    : tailScan.outroTrimSec > 0
    ? tailScan.outroTrimSec
    : scan.hasOutroBumper && totalDur >= 6
    ? Number(
        Math.min(
          1.8,
          Math.max(
            Math.min(1.4, totalDur * 0.14),
            audioVad.hasAudio ? audioVad.trailingSilenceSec : 0
          )
        ).toFixed(2)
      )
    : audioVad.hasAudio && audioVad.trailingSilenceSec >= 0.65 && totalDur >= 8
    ? Number(Math.min(1.4, audioVad.trailingSilenceSec * 0.8).toFixed(2))
    : 0;
  const outroTrim = Number(
    clamp(corroboratedBumperTrim, 0, Math.min(2.65, Math.max(0, totalDur - 2.0))).toFixed(2)
  );
  const usableEnd = Number(Math.max(1.5, totalDur - outroTrim).toFixed(2));
  const safeCrop = clampSafeCrop(scan.suggestedSafeCropInsets);

  // Preserve full clip duration while trimming genuine visual/audio intro dead-air (capped at 0.85s)
  const primaryWin = scan.highActionWindows[0];
  const detectedIntroDeadAir = forceKeepFullEnd
    ? 0
    : await detectLeadingDeadAirSec(source, totalDur);
  const audioIntroTrim =
    !forceKeepFullEnd && audioVad.hasAudio && totalDur >= 6 && audioVad.leadingSilenceSec >= 0.25
      ? Math.min(0.75, audioVad.leadingSilenceSec)
      : 0;
  const rawStartSec = Math.max(primaryWin?.startSec ?? 0, detectedIntroDeadAir, audioIntroTrim);
  const startSec = Number(clamp(rawStartSec, 0, Math.max(0, usableEnd - 1.2)).toFixed(2));
  const endSec = Number(clamp(usableEnd, startSec + 1.2, totalDur).toFixed(2));
  const climaxSec = Number(
    clamp(primaryWin?.climaxSec ?? startSec + (endSec - startSec) * 0.45, startSec, endSec).toFixed(2)
  );
  const combinedZones = [...scan.detectedWatermarkZones, ...tailScan.trailingLogoZones];
  const clipZones = sanitizeWatermarkZones(combinedZones, startSec, endSec);

  const editedDur = Math.max(1.2, endSec - startSec);
  const relSceneCuts = scan.sceneCutTimestampsSec
    .map((t) => Number((t - startSec).toFixed(2)))
    .filter((t) => t > 0.5 && t < editedDur - 0.5);
  const basePacingBeats = normalizePacingBeats(
    scan.pacingBeats,
    editedDur,
    Math.max(0, climaxSec - startSec)
  );
  const pacingBeats = applyCustomEditInstructionsToBeats(basePacingBeats, customInstructions);

  const segments: ViralSegment[] = [
    {
      clipIndex: 1,
      startSec,
      endSec,
      climaxSec,
      reason: `Full edited explainer (${editedDur.toFixed(1)}s, ${pacingBeats.length} pacing beats${outroTrim > 0 ? `, outro trimmed ${outroTrim.toFixed(1)}s` : ', full duration preserved'}) with peak action at ${climaxSec.toFixed(1)}s`,
      trimRange: { startSec, endSec },
      safeCropInsets: safeCrop,
      watermarkZones: clipZones,
      visualSummary: scan.visualSummary,
      sceneCutTimestampsSec: relSceneCuts,
      pacingBeats,
    },
  ];

  return {
    segments,
    inspectorModel: `Browser Canvas Scanner (${scan.framesSampled} frames · ${PIPELINE_15_WORKER_MODELS.step1[0]} role)`,
    framesSampled: scan.framesSampled,
  };
}

/**
 * STEP 2 (Visual Clean & Grade):
 * Locks adaptive edge crop + detected corner delogo masks + frame-measured color grade profile,
 * and builds a timestamp-stamped contact sheet for Step 3's single AI translation call.
 */
export async function cleanAndGradeClipsStep2(params: {
  source: SourceMediaItem;
  segments: ViralSegment[];
  inspectorModel: string;
  onProgress?: (detail: string) => void;
}): Promise<PreparedVisualClip[]> {
  const { source, segments, inspectorModel, onProgress } = params;
  const prepared: PreparedVisualClip[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    onProgress?.(
      `Cleaning & grading clip ${i + 1}/${segments.length} (WebGL2 fallback for ${PIPELINE_15_WORKER_MODELS.step2[2]})...`
    );

    const safeCrop = clampSafeCrop(seg.safeCropInsets);
    const safeCropApplied =
      safeCrop.top > 0 ||
      safeCrop.bottom > 0 ||
      safeCrop.left > 0 ||
      safeCrop.right > 0;

    const startSec = Number(Math.max(0, seg.trimRange.startSec).toFixed(2));
    const endSec = Number(
      Math.max(startSec + 1, Math.min(source.durationSec, seg.trimRange.endSec)).toFixed(2)
    );
    const lockedVisualDurationSec = Number(Math.max(1, endSec - startSec).toFixed(2));

    const usableIntervals: TrimRange[] = [{ startSec, endSec }];
    const delogoZones = resolveDetectedLogoMasks(
      seg.watermarkZones.filter((z) => z.action === 'gpu_delogo_patch'),
      lockedVisualDurationSec
    );
    const bumperTrimmedSec =
      i === segments.length - 1
        ? Number(Math.max(0, source.durationSec - endSec).toFixed(2))
        : 0;

    const {
      jpegBase64,
      timestampsSec,
      framesRendered,
      contactSheetBytes,
      gradeProfile,
      subjectFocus,
    } = await buildStampedContactSheet({
      source,
      startSec,
      endSec,
      crop: safeCrop,
    });

    const relClimaxSec = Number(clamp(seg.climaxSec - startSec, 0, lockedVisualDurationSec).toFixed(2));
    const pacingBeats = normalizePacingBeats(
      seg.pacingBeats,
      lockedVisualDurationSec,
      relClimaxSec
    );

    prepared.push({
      clipIndex: seg.clipIndex,
      totalClips: segments.length,
      sourceStartSec: seg.startSec,
      sourceEndSec: seg.endSec,
      trimRange: { startSec, endSec },
      usableIntervals,
      lockedVisualDurationSec,
      climaxSec: relClimaxSec,
      reason: seg.reason,
      safeCropInsets: safeCrop,
      watermarkZones: delogoZones,
      bumperTrimmedSec,
      safeCropApplied,
      delogoZoneCount: delogoZones.length,
      stampedContactSheetJpeg: jpegBase64,
      stampedTimestampsSec: timestampsSec,
      framesSampled: framesRendered,
      contactSheetBytes,
      inspectorModel,
      visualSummary: seg.visualSummary,
      sceneCutTimestampsSec: seg.sceneCutTimestampsSec ?? [],
      pacingBeats,
      gradeProfile,
      subjectFocus,
    });
  }

  return prepared;
}
