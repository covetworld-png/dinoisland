'use strict';

/**
 * 发言时间线纯函数库（无 DOM 依赖，可同时用于浏览器 window.SpeakerTimeline 与 Node CommonJS）。
 * 坐标约定：时间单位为秒；轨道宽度单位为 px；数据坐标（秒）不因缩放改变。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SpeakerTimeline = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ZOOM_STEPS = [1, 2, 4, 8, 16];
  const NICE_STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];

  function clamp(v, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function segStart(seg) {
    return Number(seg && (seg.s ?? seg.start));
  }

  function segEnd(seg) {
    return Number(seg && (seg.e ?? seg.end));
  }

  function segSpeaker(seg) {
    const v = Number(seg && (seg.sp ?? seg.speaker));
    return Number.isInteger(v) && v >= 0 ? v : 0;
  }

  /**
   * 解析音频总时长：优先使用有效的 duration，否则回退到最后一个片段的 end。
   */
  function resolveDuration(duration, segments) {
    const d = Number(duration);
    if (Number.isFinite(d) && d > 0) return d;
    let maxEnd = 0;
    if (Array.isArray(segments)) {
      for (const seg of segments) {
        const e = segEnd(seg);
        const s = segStart(seg);
        if (Number.isFinite(e) && e > maxEnd && (!Number.isFinite(s) || e >= s)) maxEnd = e;
      }
    }
    return maxEnd;
  }

  /**
   * 单行文本摘要：折叠空白与换行，超长截断加省略号。
   */
  function summarizeText(text, maxLen = 60) {
    const limit = Math.max(4, Math.floor(Number(maxLen) || 60));
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (clean.length <= limit) return clean;
    return clean.slice(0, limit - 1) + '…';
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  /**
   * 刻度/标签时间：不足 1 小时为 MM:SS，超过 1 小时为 HH:MM:SS。
   */
  function formatClock(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  }

  /**
   * 精确到厘秒的时间（用于 hover 起止时间）：MM:SS.cc 或 HH:MM:SS.cc。
   */
  function formatPrecise(sec) {
    const csTotal = Math.max(0, Math.round((Number(sec) || 0) * 100));
    const cs = csTotal % 100;
    const totalSec = Math.floor(csTotal / 100);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60) % 60;
    const h = Math.floor(totalSec / 3600);
    const base = `${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
    return h > 0 ? `${pad2(h)}:${base}` : base;
  }

  /**
   * 按说话人统计句数、发言总时长、占整段音频比例与占有效语音比例。
   * - audioRatio = speakingSec / duration（包含静音分母）
   * - speechRatio = speakingSec / totalSpeechSec（不含静音分母）
   */
  function computeSpeakerStats(speakers, segments, duration) {
    const segs = Array.isArray(segments) ? segments : [];
    const dur = resolveDuration(duration, segs);
    const list = Array.isArray(speakers) ? speakers : [];
    const byId = new Map();

    list.forEach((sp, idx) => {
      const id = Number(sp && sp.id);
      const key = Number.isInteger(id) && id >= 0 ? id : idx;
      if (!byId.has(key)) {
        byId.set(key, {
          id: key,
          name: String(sp?.name ?? ('说话人 ' + (key + 1))),
          color: String(sp?.color ?? '#888888'),
          count: 0,
          speakingSec: 0,
          audioRatio: 0,
          speechRatio: 0,
          pctOfAudio: 0,
          pctOfSpeech: 0
        });
      }
    });

    let totalSpeechSec = 0;
    for (const seg of segs) {
      const s = segStart(seg);
      const e = segEnd(seg);
      if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
      const cs = clamp(s, 0, dur > 0 ? dur : Math.max(0, e));
      const ce = clamp(e, cs, dur > 0 ? dur : Math.max(cs, e));
      const len = Math.max(0, ce - cs);
      const spId = segSpeaker(seg);
      if (!byId.has(spId)) {
        byId.set(spId, {
          id: spId,
          name: '说话人 ' + (spId + 1),
          color: '#888888',
          count: 0,
          speakingSec: 0,
          audioRatio: 0,
          speechRatio: 0,
          pctOfAudio: 0,
          pctOfSpeech: 0
        });
      }
      const row = byId.get(spId);
      row.count++;
      row.speakingSec += len;
      totalSpeechSec += len;
    }

    const rows = Array.from(byId.values()).map((row) => {
      const audioRatio = dur > 0 ? clamp(row.speakingSec / dur, 0, 1) : 0;
      const speechRatio = totalSpeechSec > 0 ? clamp(row.speakingSec / totalSpeechSec, 0, 1) : 0;
      return {
        ...row,
        audioRatio,
        speechRatio,
        pctOfAudio: audioRatio * 100,
        pctOfSpeech: speechRatio * 100
      };
    });

    return {
      duration: dur,
      totalSpeechSec,
      silenceSec: Math.max(0, dur - totalSpeechSec),
      segmentCount: segs.length,
      rows
    };
  }

  /**
   * 计算单个片段在轨道上的像素位置与宽度。
   * 越界部分裁剪到 [0, duration]；完全在界外返回 null；宽度不小于 minWidthPx 且不超出右边界。
   */
  function layoutBlock(seg, segIndex, duration, trackWidth, options = {}) {
    const dur = Number(duration);
    const tw = Number(trackWidth);
    if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(tw) || tw <= 0) return null;
    const s = segStart(seg);
    const e = segEnd(seg);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
    if (e < 0 || s > dur) return null;

    const minWidthPx = Math.max(1, Number(options.minWidthPx) || 6);
    const cs = clamp(s, 0, dur);
    const ce = clamp(e, cs, dur);
    const rawLeft = (cs / dur) * tw;
    const rawWidth = ((ce - cs) / dur) * tw;
    const width = Math.min(tw, Math.max(minWidthPx, rawWidth));
    const left = clamp(rawLeft, 0, Math.max(0, tw - width));

    return {
      segIndex,
      speaker: segSpeaker(seg),
      left,
      width,
      rawLeft,
      rawWidth,
      start: cs,
      end: ce,
      duration: ce - cs
    };
  }

  /**
   * 单次遍历全部片段并按说话人分桶，返回 Map<speakerId, Block[]>（各桶按 left 升序）。
   */
  function layoutAllTracks(segments, duration, trackWidth, options = {}) {
    const bySpeaker = new Map();
    if (!Array.isArray(segments) || !segments.length) return bySpeaker;
    segments.forEach((seg, idx) => {
      const box = layoutBlock(seg, idx, duration, trackWidth, options);
      if (!box) return;
      if (!bySpeaker.has(box.speaker)) bySpeaker.set(box.speaker, []);
      bySpeaker.get(box.speaker).push(box);
    });
    bySpeaker.forEach((list) => list.sort((a, b) => a.left - b.left || a.segIndex - b.segIndex));
    return bySpeaker;
  }

  /**
   * 计算某位说话人的全部片段块，按 left 升序返回。
   */
  function layoutTrack(segments, speakerId, duration, trackWidth, options = {}) {
    return layoutAllTracks(segments, duration, trackWidth, options).get(speakerId) || [];
  }

  /**
   * 根据缩放后的像素密度选择合适的时间刻度间隔。
   */
  function computeTicks(duration, pxPerSec, minSpacingPx = 88) {
    const dur = Number(duration);
    const pps = Number(pxPerSec);
    if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pps) || pps <= 0) {
      return { step: 0, ticks: [] };
    }
    const spacing = Math.max(40, Number(minSpacingPx) || 88);
    let step = NICE_STEPS.find((v) => v * pps >= spacing);
    if (!step) step = Math.ceil(spacing / pps / 3600) * 3600;

    const ticks = [];
    const count = Math.floor(dur / step + 1e-9);
    for (let k = 0; k <= count; k++) {
      const t = Math.round(k * step * 1000) / 1000;
      ticks.push({ time: t, px: t * pps, label: formatClock(t) });
    }
    if (dur - ticks[ticks.length - 1].time > step * 0.35) {
      ticks.push({ time: dur, px: dur * pps, label: formatClock(dur) });
    }
    return { step, ticks };
  }

  /**
   * 在离散缩放档位 [1, 2, 4, 8, 16] 中步进。
   */
  function nextZoom(current, dir) {
    const cur = Number(current) || 1;
    let idx = ZOOM_STEPS.findIndex((z) => z >= cur - 1e-9);
    if (idx < 0) idx = ZOOM_STEPS.length - 1;
    if (dir > 0 && ZOOM_STEPS[idx] < cur - 1e-9) idx = Math.min(ZOOM_STEPS.length - 1, idx + 1);
    idx = clamp(idx + (dir > 0 ? 1 : dir < 0 ? -1 : 0), 0, ZOOM_STEPS.length - 1);
    return ZOOM_STEPS[idx];
  }

  /**
   * 缩放时保持视口锚点（默认轨道视口中心）对应的音频时间不变。
   * anchorX 为相对轨道可视区左缘的像素位置。
   */
  function zoomScrollLeft({ scrollLeft, viewportWidth, oldTrackWidth, newTrackWidth, anchorX }) {
    const oldTw = Number(oldTrackWidth);
    const newTw = Number(newTrackWidth);
    const vw = Math.max(0, Number(viewportWidth) || 0);
    if (!Number.isFinite(oldTw) || oldTw <= 0 || !Number.isFinite(newTw) || newTw <= 0) return 0;
    const anchor = clamp(anchorX === undefined ? vw / 2 : anchorX, 0, vw);
    const sl = Math.max(0, Number(scrollLeft) || 0);
    const ratio = newTw / oldTw;
    const next = (sl + anchor) * ratio - anchor;
    return clamp(next, 0, Math.max(0, newTw - vw));
  }

  return {
    ZOOM_STEPS,
    clamp,
    resolveDuration,
    summarizeText,
    formatClock,
    formatPrecise,
    computeSpeakerStats,
    layoutBlock,
    layoutAllTracks,
    layoutTrack,
    computeTicks,
    nextZoom,
    zoomScrollLeft
  };
});
