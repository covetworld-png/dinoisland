'use strict';

/**
 * 任务耗时、ETA 与进度文案纯函数库（浏览器 window.ProgressFormat + CommonJS）。
 * 所有函数对缺失/非法字段安全回退，不伪造百分比。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ProgressFormat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ACTIVE_STATUSES = new Set(['queued', 'decoding', 'transcribing', 'diarizing']);
  const STAGE_LABELS = {
    uploading: '上传',
    queued: '排队',
    decoding: '解码',
    transcribing: '转写',
    diarizing: '声纹预分组',
    ready: '完成',
    failed: '失败'
  };
  const STATUS_LABELS = {
    uploading: '上传中',
    queued: '排队中',
    decoding: '解码音频',
    transcribing: '语音转写',
    diarizing: '声纹预分组',
    ready: '已完成',
    failed: '失败',
    editing: '标注中'
  };
  const UNIT_LABELS = { frames: '帧', items: '项' };

  function finiteNonNeg(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatCount(n) {
    const v = Math.round(Number(n));
    if (!Number.isFinite(v)) return '';
    return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /**
   * 中文耗时：42 秒 / 2 分 15 秒 / 1 小时 2 分；非法输入返回 fallback。
   */
  function formatDurationCn(sec, fallback = '—') {
    const n = finiteNonNeg(sec);
    if (n === null) return fallback;
    if (n === 0) return '0 秒';
    if (n < 1) return '< 1 秒';
    const total = Math.round(n);
    if (total < 60) return total + ' 秒';
    if (total < 3600) {
      const m = Math.floor(total / 60);
      const s = total % 60;
      return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分`;
    }
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }

  /**
   * 紧凑时钟格式：MM:SS（超 1 小时为 HH:MM:SS），用于历史任务表格。
   */
  function formatClockSec(sec, fallback = '—') {
    const n = finiteNonNeg(sec);
    if (n === null) return fallback;
    const total = Math.round(n);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  }

  /**
   * 阶段 ETA 文案；无估算或非法值返回空字符串。
   */
  function formatEta(etaSec) {
    const n = finiteNonNeg(etaSec);
    if (n === null) return '';
    if (n < 2) return '预计本阶段即将完成（估算）';
    return `预计本阶段剩余约 ${formatDurationCn(n)}（估算）`;
  }

  function normalizeProgress(progress) {
    const p = progress && typeof progress === 'object' ? progress : {};
    const rawPct = p.percent === null || p.percent === undefined || p.percent === '' ? null : Number(p.percent);
    const percent = rawPct !== null && Number.isFinite(rawPct) ? clamp(rawPct, 0, 100) : null;
    const unit = typeof p.unit === 'string' && UNIT_LABELS[p.unit] ? p.unit : null;
    return {
      percent,
      current: finiteNonNeg(p.current),
      total: finiteNonNeg(p.total),
      unit,
      detail: typeof p.detail === 'string' ? p.detail.trim() : ''
    };
  }

  function indeterminateHint(status, hasProgressObj) {
    if (status === 'queued') return '排队等待本机处理…';
    if (status === 'decoding') return '正在解码音频，该阶段暂无可信百分比';
    if (status === 'transcribing' || status === 'diarizing' || hasProgressObj) {
      return '该阶段由模型整体推理，暂无可信百分比';
    }
    return '该阶段暂无可信百分比，后台仍在运行';
  }

  /**
   * 将 job.progress 转换为进度条视图模型。
   * percent 为 null 时绝不推算百分比，仅展示计数与说明。
   */
  function describeProgress(progress, status) {
    const p = normalizeProgress(progress);
    const hasObj = Boolean(progress && typeof progress === 'object');
    const counterText = p.current !== null && p.total !== null && p.total > 0
      ? `${formatCount(p.current)} / ${formatCount(p.total)}${p.unit ? ' ' + UNIT_LABELS[p.unit] : ''}`
      : (p.current !== null ? `已处理 ${formatCount(p.current)}${p.unit ? ' ' + UNIT_LABELS[p.unit] : ''}` : '');

    if (p.percent !== null) {
      const rounded = Math.round(p.percent * 10) / 10;
      const pctText = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
      return {
        mode: 'determinate',
        percent: rounded,
        barWidthPct: clamp(rounded, 0, 100),
        percentText: pctText + '%',
        counterText,
        detailText: p.detail,
        hintText: '',
        hasData: true
      };
    }

    return {
      mode: 'indeterminate',
      percent: null,
      barWidthPct: null,
      percentText: '',
      counterText,
      detailText: p.detail,
      hintText: indeterminateHint(status, hasObj),
      hasData: hasObj && Boolean(p.detail || counterText)
    };
  }

  function parseTimeMs(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val <= 0) return null;
      return val < 1e12 ? val * 1000 : val;
    }
    const t = Date.parse(val);
    return Number.isNaN(t) ? null : t;
  }

  /**
   * 解析总耗时与当前阶段耗时：优先使用后端 elapsedSec / stageElapsedSec，
   * 缺失时回退用 startedAt（或 createdAt）与 finishedAt（或当前时间）计算。
   */
  function resolveElapsed(job, nowMs) {
    const j = job && typeof job === 'object' ? job : {};
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const isActive = ACTIVE_STATUSES.has(j.status);
    let totalSec = finiteNonNeg(j.elapsedSec);
    if (totalSec === null) {
      const startMs = parseTimeMs(j.startedAt) ?? parseTimeMs(j.createdAt);
      const endMs = isActive ? now : (parseTimeMs(j.finishedAt) ?? null);
      if (startMs !== null && endMs !== null && endMs >= startMs) {
        totalSec = (endMs - startMs) / 1000;
      }
    }
    return {
      totalSec,
      stageSec: finiteNonNeg(j.stageElapsedSec),
      isActive
    };
  }

  /**
   * 导出文件日期戳：优先取任务创建时间（ISO 或秒/毫秒时间戳），无效时回退到 fallbackDate 或当前日期。
   * 返回本地时区 YYYY-MM-DD，如 2026-12-15。
   */
  function formatDateStamp(val, fallbackDate) {
    const ms = parseTimeMs(val);
    let d = ms !== null ? new Date(ms) : null;
    if (!d && fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())) {
      d = fallbackDate;
    }
    if (!d) d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  /**
   * 汇总任务进度与耗时视图模型，供当前任务卡与历史任务列表共用。
   */
  function summarizeJob(job, nowMs) {
    const j = job && typeof job === 'object' ? job : {};
    const status = typeof j.status === 'string' && j.status ? j.status : 'queued';
    const stage = typeof j.stage === 'string' && j.stage ? j.stage : status;
    const isActive = ACTIVE_STATUSES.has(status);
    const isReady = status === 'ready';
    const isFailed = status === 'failed';
    const elapsed = resolveElapsed(j, nowMs);
    const prog = describeProgress(j.progress, stage);

    let totalText = '';
    let totalShort = '—';
    if (elapsed.totalSec !== null) {
      if (isReady || isFailed) {
        totalText = '总耗时 ' + formatDurationCn(elapsed.totalSec);
        totalShort = formatClockSec(elapsed.totalSec);
      } else {
        totalText = '总用时 ' + formatDurationCn(elapsed.totalSec);
        totalShort = formatClockSec(elapsed.totalSec);
      }
    } else if (isActive) {
      totalText = '总用时统计中…';
    }

    const stageText = isActive && elapsed.stageSec !== null
      ? '本阶段已用 ' + formatDurationCn(elapsed.stageSec)
      : '';
    const etaText = isActive ? formatEta(j.etaSec) : '';
    const logText = typeof j.lastLog === 'string' ? j.lastLog.trim() : '';

    let briefText = '';
    if (isActive) {
      const parts = [STATUS_LABELS[status] || status];
      if (prog.mode === 'determinate') parts.push(prog.percentText);
      if (elapsed.totalSec !== null) parts.push('已用 ' + formatClockSec(elapsed.totalSec));
      briefText = parts.join(' · ');
    } else if (isReady) {
      briefText = elapsed.totalSec !== null ? '总耗时 ' + formatDurationCn(elapsed.totalSec) : '处理完成';
    } else if (isFailed) {
      const failStage = STAGE_LABELS[stage] || stage;
      briefText = `失败于「${failStage}」` + (elapsed.totalSec !== null ? ' · 总耗时 ' + formatDurationCn(elapsed.totalSec) : '');
    }

    return {
      status,
      stage,
      statusLabel: STATUS_LABELS[status] || status,
      stageLabel: STAGE_LABELS[stage] || stage,
      isActive,
      isReady,
      isFailed,
      totalSec: elapsed.totalSec,
      stageSec: elapsed.stageSec,
      totalText,
      totalShort,
      stageText,
      etaText,
      logText,
      progress: prog,
      briefText
    };
  }

  return {
    ACTIVE_STATUSES,
    STAGE_LABELS,
    STATUS_LABELS,
    formatDurationCn,
    formatClockSec,
    formatEta,
    normalizeProgress,
    describeProgress,
    resolveElapsed,
    formatDateStamp,
    summarizeJob
  };
});
