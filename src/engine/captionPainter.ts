import type {
  AlignedWordTiming,
  OutputLanguage,
  ScriptBeat,
} from '../types/studio';

export interface CaptionChunk {
  words: string[];
  wordTimings?: AlignedWordTiming[];
  startSec: number;
  endSec: number;
  accentColor: string;
}

function splitTextToWordGroups(
  text: string,
  language: OutputLanguage
): string[][] {
  const cleaned = text
    .replace(/["“”\n\r]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (cleaned.length === 0) return [];
  const formatted =
    language === 'hi' ? cleaned : cleaned.map((w) => w.toUpperCase());

  const groups: string[][] = [];
  let i = 0;
  while (i < formatted.length) {
    const w1 = formatted[i];
    const w2 = formatted[i + 1];
    const w3 = formatted[i + 2];
    // Punchy 2-word viral bursts (or 3 only when all words are very short) for big mobile impact
    if (w2 && w3 && w1.length + w2.length + w3.length <= 13) {
      groups.push([w1, w2, w3]);
      i += 3;
    } else if (w2 && w1.length + w2.length <= 16) {
      groups.push([w1, w2]);
      i += 2;
    } else {
      groups.push([w1]);
      i += 1;
    }
  }
  return groups;
}

function normalizeNonOverlappingChunks(
  chunks: CaptionChunk[],
  totalDurationSec: number
): CaptionChunk[] {
  // Keep closing margin clear so captions finish cleanly inside the clip
  const maxDur = Math.max(0.5, totalDurationSec > 2.2 ? totalDurationSec - 0.32 : totalDurationSec);
  const valid = chunks
    .filter((c) => c.words.length > 0 && Number.isFinite(c.startSec) && Number.isFinite(c.endSec))
    .sort((a, b) => a.startSec - b.startSec);

  const gapSec = 0.03;
  const normalized: CaptionChunk[] = [];
  for (let i = 0; i < valid.length; i++) {
    const prevEnd = normalized.length > 0 ? normalized[normalized.length - 1].endSec + gapSec : 0;
    if (prevEnd >= maxDur - 0.06) break;

    const startSec = Math.max(prevEnd, Math.min(maxDur - 0.08, valid[i].startSec));
    const nextRawStart = i + 1 < valid.length ? valid[i + 1].startSec : maxDur;
    const rawEnd = Math.max(startSec + 0.08, Math.min(maxDur, valid[i].endSec));
    const endSec =
      i + 1 < valid.length
        ? Math.max(startSec + 0.06, Math.min(rawEnd, Math.max(startSec + 0.06, nextRawStart - gapSec)))
        : Math.min(maxDur, rawEnd);

    const safeStart = Number(startSec.toFixed(3));
    const safeEnd = Number(Math.max(safeStart + 0.06, endSec).toFixed(3));

    // Clamp inner wordTimings monotonically inside [safeStart, safeEnd] so only ONE word highlights at a time
    let boundedTimings: AlignedWordTiming[] | undefined;
    if (valid[i].wordTimings && valid[i].wordTimings!.length === valid[i].words.length) {
      const rawWt = valid[i].wordTimings!;
      const span = safeEnd - safeStart;
      const step = span / Math.max(1, rawWt.length);
      let cursor = safeStart;
      boundedTimings = rawWt.map((wt, idx) => {
        const wStart = idx === 0 ? safeStart : Math.max(cursor, Math.min(safeEnd - 0.02, wt.startSec));
        const wEnd =
          idx === rawWt.length - 1
            ? safeEnd
            : Math.max(wStart + 0.02, Math.min(safeEnd - 0.02, wt.endSec || safeStart + (idx + 1) * step));
        cursor = wEnd;
        return {
          ...wt,
          startSec: Number(wStart.toFixed(3)),
          endSec: Number(wEnd.toFixed(3)),
        };
      });
    }

    normalized.push({
      ...valid[i],
      wordTimings: boundedTimings,
      startSec: safeStart,
      endSec: safeEnd,
    });
  }
  return normalized;
}

/**
 * Builds kinetic viral creator caption chunks synced to offline-aligned word timings
 * (`AlignedWordTiming[]`) or chronological `ScriptBeat` timestamps with strictly
 * non-overlapping intervals so only ONE caption block can ever render per frame.
 */
export function buildCaptionChunks(
  scriptText: string,
  totalDurationSec: number,
  language: OutputLanguage,
  beats?: ScriptBeat[],
  wordTimings?: AlignedWordTiming[]
): CaptionChunk[] {
  if (Array.isArray(wordTimings) && wordTimings.length > 0) {
    const chunks: CaptionChunk[] = [];
    let i = 0;
    while (i < wordTimings.length) {
      const w1 = wordTimings[i];
      const w2 = wordTimings[i + 1];
      const w3 = wordTimings[i + 2];
      let take = 1;
      if (w2 && w3 && w1.word.length + w2.word.length + w3.word.length <= 13) {
        take = 3;
      } else if (w2 && w1.word.length + w2.word.length <= 16) {
        take = 2;
      }
      const slice = wordTimings.slice(i, i + take);
      i += take;
      if (slice.length === 0) continue;
      const startSec = slice[0].startSec;
      const endSec = slice[slice.length - 1].endSec;
      const idx = chunks.length;
      chunks.push({
        words: slice.map((w) => (language === 'hi' ? w.word : w.word.toUpperCase())),
        wordTimings: slice,
        startSec,
        endSec,
        accentColor: idx % 2 === 0 ? '#FFE600' : '#00F0FF',
      });
    }
    if (chunks.length > 0) return normalizeNonOverlappingChunks(chunks, totalDurationSec);
  }

  if (Array.isArray(beats) && beats.length > 0) {
    const chunks: CaptionChunk[] = [];
    let colorIdx = 0;

    for (const beat of beats) {
      const groups = splitTextToWordGroups(beat.text, language);
      if (groups.length === 0) continue;

      const bStart = Math.max(0, Math.min(totalDurationSec - 0.1, beat.startSec));
      const bEnd = Math.max(
        bStart + 0.25,
        Math.min(totalDurationSec, beat.endSec)
      );
      const step = (bEnd - bStart) / groups.length;

      for (let g = 0; g < groups.length; g++) {
        chunks.push({
          words: groups[g],
          startSec: bStart + g * step,
          endSec: Math.min(bEnd, bStart + (g + 1) * step),
          accentColor: colorIdx % 2 === 0 ? '#FFE600' : '#00F0FF',
        });
        colorIdx++;
      }
    }

    if (chunks.length > 0) return normalizeNonOverlappingChunks(chunks, totalDurationSec);
  }

  const groups = splitTextToWordGroups(scriptText, language);
  if (groups.length === 0) return [];

  const usableDur = Math.max(1, totalDurationSec - 0.35);
  const step = usableDur / groups.length;
  return normalizeNonOverlappingChunks(
    groups.map((words, idx) => ({
      words,
      startSec: idx * step,
      endSec: Math.min((idx + 1) * step, totalDurationSec),
      accentColor: idx % 2 === 0 ? '#FFE600' : '#00F0FF',
    })),
    totalDurationSec
  );
}

interface WrappedLineItem {
  word: string;
  origIdx: number;
  width: number;
}

interface WrappedCaptionLine {
  items: WrappedLineItem[];
  totalW: number;
}

function layoutBalancedCaptionLines(
  words: string[],
  widths: number[],
  spacing: number,
  maxContentW: number
): WrappedCaptionLine[] {
  const measureRange = (start: number, end: number): number => {
    let w = 0;
    for (let i = start; i < end; i++) {
      w += widths[i];
      if (i > start) w += spacing;
    }
    return w;
  };

  const singleW = measureRange(0, words.length);
  if (words.length <= 1 || singleW <= maxContentW) {
    return [
      {
        items: words.map((word, origIdx) => ({ word, origIdx, width: widths[origIdx] })),
        totalW: singleW,
      },
    ];
  }

  // Find the most visually balanced 2-line split (minimizes width difference & keeps both lines inside maxContentW)
  let bestSplit = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let s = 1; s < words.length; s++) {
    const w1 = measureRange(0, s);
    const w2 = measureRange(s, words.length);
    const overflow = Math.max(0, w1 - maxContentW) + Math.max(0, w2 - maxContentW);
    const imbalance = Math.abs(w1 - w2);
    const score = overflow * 4 + imbalance;
    if (score < bestScore) {
      bestScore = score;
      bestSplit = s;
    }
  }

  const line1Items: WrappedLineItem[] = [];
  for (let i = 0; i < bestSplit; i++) {
    line1Items.push({ word: words[i], origIdx: i, width: widths[i] });
  }
  const line2Items: WrappedLineItem[] = [];
  for (let i = bestSplit; i < words.length; i++) {
    line2Items.push({ word: words[i], origIdx: i, width: widths[i] });
  }

  return [
    { items: line1Items, totalW: measureRange(0, bestSplit) },
    { items: line2Items, totalW: measureRange(bestSplit, words.length) },
  ];
}

export function drawCapCutPopCaption(params: {
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  chunks: CaptionChunk[];
  timeSec: number;
  language: OutputLanguage;
  canvasWidth: number;
  canvasHeight: number;
  hasBottomMask?: boolean;
  subjectFocusY?: number;
}): void {
  const {
    ctx,
    chunks,
    timeSec,
    language,
    canvasWidth,
    canvasHeight,
    hasBottomMask,
    subjectFocusY,
  } = params;
  // Strictly ONE active caption block per frame (no overlap window between adjacent chunks)
  let active: CaptionChunk | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const isLast = i === chunks.length - 1;
    if (timeSec >= c.startSec && (isLast ? timeSec <= c.endSec : timeSec < c.endSec)) {
      active = c;
      break;
    }
  }
  if (!active || active.words.length === 0) return;

  const refDim = Math.min(canvasWidth, canvasHeight * 0.58);
  const scaleFactor = refDim / 1080;
  const chunkDur = Math.max(0.08, active.endSec - active.startSec);
  const localT = Math.max(0, timeSec - active.startSec);
  const remainT = Math.max(0, active.endSec - timeSec);

  // Smooth spring-like pop entrance + gentle micro slide-up + clean exit fade
  const enterDur = Math.min(0.12, chunkDur * 0.4);
  const enterU = Math.min(1, localT / Math.max(0.04, enterDur));
  const easeOutBack = 1 + 1.55 * Math.pow(enterU - 1, 3) + 0.55 * Math.pow(enterU - 1, 2);
  const popScale = 0.88 + 0.12 * easeOutBack;
  const slideOffsetY = Math.round((1 - Math.min(1, enterU * 1.15)) * 11 * scaleFactor);
  const enterAlpha = Math.min(1, localT / 0.045);
  const exitAlpha = remainT < 0.045 && chunkDur > 0.16 ? Math.max(0, remainT / 0.045) : 1;
  const captionAlpha = Math.max(0, Math.min(1, enterAlpha * exitAlpha));
  if (captionAlpha <= 0.02) return;

  // Dynamic font sizing based on total text length and canvas aspect
  const charCount = active.words.join(' ').length;
  const basePx = language === 'hi' ? 66 : 74;
  const lengthAdjust = charCount <= 9 ? 1.04 : charCount <= 16 ? 0.96 : charCount <= 24 ? 0.88 : 0.8;
  const fontSize = Math.max(20, Math.round(basePx * lengthAdjust * scaleFactor));
  const fontFamily =
    language === 'hi'
      ? '"Noto Sans Devanagari", "Plus Jakarta Sans", sans-serif'
      : '"Plus Jakarta Sans", "Inter", system-ui, sans-serif';

  ctx.save();
  ctx.globalAlpha = captionAlpha;
  ctx.globalCompositeOperation = 'source-over';
  ctx.font = `900 ${fontSize}px ${fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  const spacing = Math.round(24 * scaleFactor);
  const padX = Math.round(32 * scaleFactor);
  const padY = Math.round(18 * scaleFactor);
  const lineGap = Math.round(fontSize * 0.22);
  const maxAllowedBoxW = Math.max(160, Math.round(canvasWidth * 0.84));
  const maxContentW = Math.max(110, maxAllowedBoxW - padX * 2);

  const widths = active.words.map((w) => ctx.measureText(w).width);
  const lines = layoutBalancedCaptionLines(active.words, widths, spacing, maxContentW);
  const widestLineW = Math.max(...lines.map((l) => l.totalW));
  const lineHeight = Math.round(fontSize * 1.08);
  const contentH = lines.length * lineHeight + Math.max(0, lines.length - 1) * lineGap;

  const boxW = widestLineW + padX * 2;
  const boxH = contentH + padY * 2;
  const boxR = Math.round(24 * scaleFactor);

  // Final safety guard if an individual long token still exceeds safe horizontal margins
  const fitScale = boxW > maxAllowedBoxW ? maxAllowedBoxW / boxW : 1.0;
  const finalScale = popScale * fitScale;
  const scaledBoxH = boxH * finalScale;

  // Dynamic vertical placement: respects tracked speaker face/headroom above and player UI / bottom delogo zones below
  const bottomSafeRatio = hasBottomMask ? 0.185 : 0.135;
  const bottomSafePx = Math.round(canvasHeight * bottomSafeRatio);
  const speakerClearRatio =
    typeof subjectFocusY === 'number' && Number.isFinite(subjectFocusY)
      ? Math.max(0.68, Math.min(0.75, subjectFocusY + 0.24))
      : 0.68;
  const minCenterY = Math.round(canvasHeight * speakerClearRatio + scaledBoxH * 0.5);
  const maxCenterY = Math.round(canvasHeight - bottomSafePx - scaledBoxH * 0.5);
  const targetCenterY = Math.round(canvasHeight * (hasBottomMask ? 0.77 : 0.81));
  const clampedCenterY =
    minCenterY <= maxCenterY
      ? Math.max(minCenterY, Math.min(maxCenterY, targetCenterY))
      : maxCenterY;

  const centerX = canvasWidth / 2;
  const centerY = clampedCenterY + slideOffsetY;

  ctx.translate(centerX, centerY);
  ctx.scale(finalScale, finalScale);

  // High-contrast dark backing pill with drop shadow & subtle rim
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
  ctx.shadowBlur = Math.round(24 * scaleFactor);
  ctx.shadowOffsetY = Math.round(7 * scaleFactor);
  const pillGrad = ctx.createLinearGradient(0, -boxH / 2, 0, boxH / 2);
  pillGrad.addColorStop(0, 'rgba(6, 10, 22, 0.84)');
  pillGrad.addColorStop(1, 'rgba(10, 16, 32, 0.90)');
  ctx.fillStyle = pillGrad;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, boxR);
  } else {
    ctx.rect(-boxW / 2, -boxH / 2, boxW, boxH);
  }
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
  ctx.lineWidth = Math.max(1.5, Math.round(2.5 * scaleFactor));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, boxR);
  } else {
    ctx.rect(-boxW / 2, -boxH / 2, boxW, boxH);
  }
  ctx.stroke();
  ctx.restore();

  // Determine strictly ONE currently spoken word + its local pop progress
  let activeWordIdx = active.words.length - 1;
  let activeWordLocalT = localT;
  if (active.wordTimings && active.wordTimings.length === active.words.length) {
    const foundIdx = active.wordTimings.findIndex(
      (wt, idx) =>
        timeSec >= wt.startSec &&
        (idx === active.wordTimings!.length - 1 ? timeSec <= wt.endSec : timeSec < wt.endSec)
    );
    if (foundIdx !== -1) {
      activeWordIdx = foundIdx;
      activeWordLocalT = Math.max(0, timeSec - active.wordTimings[foundIdx].startSec);
    }
  } else if (active.words.length > 1) {
    const wordSpan = Math.max(0.08, chunkDur / active.words.length);
    const frac = Math.max(0, Math.min(0.999, localT / chunkDur));
    activeWordIdx = Math.floor(frac * active.words.length);
    activeWordLocalT = Math.max(0, localT - activeWordIdx * wordSpan);
  }

  const wordPopU = Math.min(1, activeWordLocalT / 0.085);
  const activeWordScale = 1.045 + Math.sin(wordPopU * Math.PI) * 0.045;
  const activeWordLiftY = -Math.round(2.5 * scaleFactor);

  lines.forEach((line, lineIdx) => {
    const lineCenterY =
      -contentH / 2 + lineHeight / 2 + lineIdx * (lineHeight + lineGap);
    let cursorX = -line.totalW / 2;

    line.items.forEach((item) => {
      const isHighlight = item.origIdx === activeWordIdx;
      const wordCenterX = cursorX + item.width / 2;

      ctx.save();
      ctx.translate(wordCenterX, lineCenterY + (isHighlight ? activeWordLiftY : 0));
      if (isHighlight) {
        ctx.scale(activeWordScale, activeWordScale);
        ctx.save();
        ctx.shadowColor = active.accentColor;
        ctx.shadowBlur = Math.round(16 * scaleFactor);
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        ctx.fillStyle = active.accentColor;
        ctx.globalAlpha = captionAlpha * 0.42;
        ctx.fillText(item.word, -item.width / 2, 0);
        ctx.restore();

        ctx.shadowColor = 'rgba(0, 0, 0, 0.88)';
        ctx.shadowBlur = Math.round(14 * scaleFactor);
        ctx.shadowOffsetY = Math.round(5 * scaleFactor);
      } else {
        ctx.shadowColor = 'rgba(0, 0, 0, 0.76)';
        ctx.shadowBlur = Math.round(10 * scaleFactor);
        ctx.shadowOffsetY = Math.round(4 * scaleFactor);
      }
      ctx.lineWidth = Math.max(6, Math.round(fontSize * 0.2));
      ctx.strokeStyle = '#050814';
      ctx.strokeText(item.word, -item.width / 2, 0);
      ctx.fillStyle = isHighlight ? active.accentColor : '#FFFFFF';
      ctx.fillText(item.word, -item.width / 2, 0);
      ctx.restore();

      cursorX += item.width + spacing;
    });
  });

  ctx.restore();
}
