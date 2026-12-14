'use strict';

const assert = require('node:assert/strict');
const PF = require('../js/progress.js');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.error('  ✗ ' + name + '\n    ' + e.message);
  }
}

console.log('ProgressFormat 纯函数测试');

test('秒数格式化：秒 / 分秒 / 小时分 / 边界与非法值', () => {
  assert.strictEqual(PF.formatDurationCn(0), '0 秒');
  assert.strictEqual(PF.formatDurationCn(0.4), '< 1 秒');
  assert.strictEqual(PF.formatDurationCn(42), '42 秒');
  assert.strictEqual(PF.formatDurationCn(59.6), '1 分');
  assert.strictEqual(PF.formatDurationCn(60), '1 分');
  assert.strictEqual(PF.formatDurationCn(135), '2 分 15 秒');
  assert.strictEqual(PF.formatDurationCn(3600), '1 小时');
  assert.strictEqual(PF.formatDurationCn(3725), '1 小时 2 分');
  assert.strictEqual(PF.formatDurationCn(null), '—');
  assert.strictEqual(PF.formatDurationCn(undefined), '—');
  assert.strictEqual(PF.formatDurationCn(NaN), '—');
  assert.strictEqual(PF.formatDurationCn(-5), '—');
  assert.strictEqual(PF.formatDurationCn('abc'), '—');

  assert.strictEqual(PF.formatClockSec(5), '00:05');
  assert.strictEqual(PF.formatClockSec(135), '02:15');
  assert.strictEqual(PF.formatClockSec(3725), '01:02:05');
  assert.strictEqual(PF.formatClockSec(null), '—');
});

test('确定进度：百分比、计数与单位格式化，越界百分比收敛到 0~100', () => {
  const d = PF.describeProgress({ percent: 42.4, current: 424, total: 1000, unit: 'frames', detail: '解码音频帧' }, 'decoding');
  assert.strictEqual(d.mode, 'determinate');
  assert.strictEqual(d.percentText, '42.4%');
  assert.strictEqual(d.barWidthPct, 42.4);
  assert.strictEqual(PF.describeProgress({ percent: 42 }, 'decoding').percentText, '42%');
  assert.strictEqual(d.counterText, '424 / 1,000 帧');
  assert.strictEqual(d.detailText, '解码音频帧');
  assert.strictEqual(d.hintText, '');

  const over = PF.describeProgress({ percent: 120 }, 'decoding');
  assert.strictEqual(over.percentText, '100%');
  assert.strictEqual(over.barWidthPct, 100);

  const under = PF.describeProgress({ percent: -3 }, 'decoding');
  assert.strictEqual(under.percentText, '0%');
  assert.strictEqual(under.barWidthPct, 0);
});

test('不确定进度：percent 为 null 时不推算百分比，展示推理提示与计数', () => {
  const d = PF.describeProgress({ percent: null, current: 10, total: 50, unit: 'items', detail: 'Paraformer 推理中' }, 'transcribing');
  assert.strictEqual(d.mode, 'indeterminate');
  assert.strictEqual(d.percent, null);
  assert.strictEqual(d.percentText, '');
  assert.strictEqual(d.barWidthPct, null);
  assert.strictEqual(d.counterText, '10 / 50 项');
  assert.strictEqual(d.detailText, 'Paraformer 推理中');
  assert.ok(d.hintText.includes('由模型整体推理，暂无可信百分比'));

  const dec = PF.describeProgress({ percent: null }, 'decoding');
  assert.strictEqual(dec.mode, 'indeterminate');
  assert.ok(dec.hintText.includes('解码'));

  const queued = PF.describeProgress(null, 'queued');
  assert.strictEqual(queued.mode, 'indeterminate');
  assert.ok(queued.hintText.includes('排队'));
});

test('ETA 文案：正常估算、即将完成、缺失与负值不显示', () => {
  assert.strictEqual(PF.formatEta(95), '预计本阶段剩余约 1 分 35 秒（估算）');
  assert.strictEqual(PF.formatEta(30), '预计本阶段剩余约 30 秒（估算）');
  assert.strictEqual(PF.formatEta(1), '预计本阶段即将完成（估算）');
  assert.strictEqual(PF.formatEta(null), '');
  assert.strictEqual(PF.formatEta(undefined), '');
  assert.strictEqual(PF.formatEta(-1), '');
  assert.strictEqual(PF.formatEta('bad'), '');
});

test('导出日期戳：优先任务创建时间，无效时回退指定日期', () => {
  const iso = '2026-12-15T01:29:32+08:00';
  const d = new Date(iso);
  const expected = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.strictEqual(PF.formatDateStamp(iso), expected);
  assert.strictEqual(PF.formatDateStamp(Math.floor(d.getTime() / 1000)), expected);
  const fallback = new Date(2026, 0, 3, 12, 0, 0);
  assert.strictEqual(PF.formatDateStamp('bad-date', fallback), '2026-01-03');
  assert.strictEqual(PF.formatDateStamp(null, fallback), '2026-01-03');
});

test('缺失字段兼容：空对象与旧版任务字段不崩溃', () => {
  const empty = PF.summarizeJob(null);
  assert.strictEqual(empty.status, 'queued');
  assert.strictEqual(empty.totalShort, '—');
  assert.strictEqual(empty.etaText, '');
  assert.strictEqual(empty.logText, '');
  assert.strictEqual(empty.progress.mode, 'indeterminate');

  const legacyReady = PF.summarizeJob({ jobId: 'j1', status: 'ready', stage: 'ready', duration: 180 });
  assert.strictEqual(legacyReady.isReady, true);
  assert.strictEqual(legacyReady.totalShort, '—');
  assert.strictEqual(legacyReady.stageText, '');

  const legacyActive = PF.summarizeJob({ jobId: 'j2', status: 'transcribing', stage: 'transcribing' });
  assert.strictEqual(legacyActive.isActive, true);
  assert.strictEqual(legacyActive.progress.mode, 'indeterminate');
  assert.ok(legacyActive.briefText.includes('语音转写'));
});

test('耗时回退计算：优先 elapsedSec，缺失时按 startedAt/finishedAt 计算', () => {
  const t0 = Date.parse('2026-12-15T01:00:00Z');
  const active = PF.summarizeJob({
    status: 'transcribing',
    stage: 'transcribing',
    startedAt: '2026-12-15T01:00:00Z'
  }, t0 + 65000);
  assert.strictEqual(active.totalSec, 65);
  assert.strictEqual(active.totalShort, '01:05');
  assert.strictEqual(active.totalText, '总用时 1 分 5 秒');

  const ready = PF.summarizeJob({
    status: 'ready',
    stage: 'ready',
    startedAt: '2026-12-15T01:00:00Z',
    finishedAt: '2026-12-15T01:02:15Z'
  });
  assert.strictEqual(ready.totalSec, 135);
  assert.strictEqual(ready.totalText, '总耗时 2 分 15 秒');

  const explicit = PF.summarizeJob({
    status: 'failed',
    stage: 'decoding',
    elapsedSec: 12.3,
    stageElapsedSec: 4,
    lastLog: 'decode failed',
    error: 'boom'
  });
  assert.strictEqual(explicit.isFailed, true);
  assert.strictEqual(explicit.totalText, '总耗时 12 秒');
  assert.strictEqual(explicit.briefText, '失败于「解码」 · 总耗时 12 秒');
  assert.strictEqual(explicit.logText, 'decode failed');
});

test('进行中完整字段：确定进度 + ETA + 最近日志汇总', () => {
  const s = PF.summarizeJob({
    status: 'diarizing',
    stage: 'diarizing',
    elapsedSec: 83,
    stageElapsedSec: 20,
    etaSec: 40,
    lastLog: 'ERes2NetV2 提取声纹 30/51',
    progress: { percent: 60, current: 30, total: 50, unit: 'items', detail: '提取声纹' }
  });
  assert.strictEqual(s.totalText, '总用时 1 分 23 秒');
  assert.strictEqual(s.stageText, '本阶段已用 20 秒');
  assert.strictEqual(s.etaText, '预计本阶段剩余约 40 秒（估算）');
  assert.strictEqual(s.progress.percentText, '60%');
  assert.strictEqual(s.logText, 'ERes2NetV2 提取声纹 30/51');
  assert.strictEqual(s.briefText, '声纹预分组 · 60% · 已用 01:23');
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length) process.exit(1);
