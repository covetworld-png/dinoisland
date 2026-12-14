'use strict';

const assert = require('node:assert/strict');
const TL = require('../js/timeline.js');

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

function near(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg || '数值不相近'}: expected ${expected}, got ${actual}`);
}

console.log('SpeakerTimeline 纯函数测试');

test('位置/宽度：按 start/end 占整段音频比例映射到轨道像素', () => {
  const b = TL.layoutBlock({ s: 10, e: 20, sp: 0 }, 0, 100, 1000, { minWidthPx: 6 });
  assert.ok(b);
  near(b.left, 100);
  near(b.width, 100);
  near(b.rawLeft, 100);
  near(b.rawWidth, 100);
  near(b.start, 10);
  near(b.end, 20);
  near(b.duration, 10);
});

test('位置/宽度：短片段保证最小点击宽度，靠右边缘时不越界', () => {
  const short = TL.layoutBlock({ s: 50, e: 50.1, sp: 0 }, 1, 100, 600, { minWidthPx: 6 });
  near(short.rawWidth, 0.6);
  near(short.width, 6);
  near(short.left, 300);

  const edge = TL.layoutBlock({ s: 99.95, e: 100, sp: 0 }, 2, 100, 600, { minWidthPx: 6 });
  near(edge.width, 6);
  near(edge.left, 594);
  assert.ok(edge.left + edge.width <= 600);
});

test('越界裁剪：负开始、超出结尾、完全界外、零时长与非法输入', () => {
  const neg = TL.layoutBlock({ s: -5, e: 10, sp: 0 }, 0, 100, 1000);
  near(neg.start, 0);
  near(neg.end, 10);
  near(neg.left, 0);
  near(neg.width, 100);

  const over = TL.layoutBlock({ s: 95, e: 120, sp: 0 }, 1, 100, 1000);
  near(over.start, 95);
  near(over.end, 100);
  near(over.left, 950);
  near(over.width, 50);

  assert.strictEqual(TL.layoutBlock({ s: -10, e: -1 }, 2, 100, 1000), null);
  assert.strictEqual(TL.layoutBlock({ s: 101, e: 110 }, 3, 100, 1000), null);
  assert.strictEqual(TL.layoutBlock({ s: 20, e: 10 }, 4, 100, 1000), null);
  assert.strictEqual(TL.layoutBlock({ s: NaN, e: 10 }, 5, 100, 1000), null);
  assert.strictEqual(TL.layoutBlock({ s: 10, e: 20 }, 6, 0, 1000), null);

  const zero = TL.layoutBlock({ s: 30, e: 30 }, 7, 100, 1000, { minWidthPx: 6 });
  near(zero.left, 300);
  near(zero.width, 6);
});

test('按人统计：区分占整段音频比例与占有效语音比例', () => {
  const speakers = [
    { id: 0, name: '张三', color: '#4f8cff' },
    { id: 1, name: '李四', color: '#2fbf71' }
  ];
  const segs = [
    { s: 0, e: 30, sp: 0, t: 'a' },
    { s: 40, e: 50, sp: 0, t: 'b' },
    { s: 60, e: 100, sp: 1, t: 'c' },
    { s: 120, e: 120, sp: 1, t: '零时长' }
  ];
  const st = TL.computeSpeakerStats(speakers, segs, 200);
  near(st.duration, 200);
  near(st.totalSpeechSec, 80);
  near(st.silenceSec, 120);
  assert.strictEqual(st.rows.length, 2);

  const [r0, r1] = st.rows;
  assert.strictEqual(r0.name, '张三');
  assert.strictEqual(r0.count, 2);
  near(r0.speakingSec, 40);
  near(r0.audioRatio, 0.2);
  near(r0.pctOfAudio, 20);
  near(r0.speechRatio, 0.5);
  near(r0.pctOfSpeech, 50);

  assert.strictEqual(r1.count, 2);
  near(r1.speakingSec, 40);
  near(r1.pctOfAudio, 20);
  near(r1.pctOfSpeech, 50);
});

test('按人统计：未在 speakers 中列出的片段归属也会被计入，不丢失时长', () => {
  const st = TL.computeSpeakerStats([{ id: 0, name: 'A' }], [
    { s: 0, e: 10, sp: 0 },
    { s: 10, e: 20, sp: 3 }
  ], 100);
  assert.strictEqual(st.rows.length, 2);
  near(st.totalSpeechSec, 20);
  near(st.rows[1].speakingSec, 10);
  near(st.rows[1].speechRatio, 0.5);
});

test('空数据与零时长：不产生 NaN / Infinity', () => {
  const empty = TL.computeSpeakerStats([], [], 0);
  assert.deepStrictEqual(empty.rows, []);
  near(empty.duration, 0);
  near(empty.totalSpeechSec, 0);
  near(empty.silenceSec, 0);

  const noSegs = TL.computeSpeakerStats([{ id: 0, name: 'A', color: '#fff' }], [], 120);
  assert.strictEqual(noSegs.rows.length, 1);
  assert.strictEqual(noSegs.rows[0].count, 0);
  near(noSegs.rows[0].audioRatio, 0);
  near(noSegs.rows[0].speechRatio, 0);

  const nanDur = TL.computeSpeakerStats([{ id: 0 }], [{ s: 5, e: 15, sp: 0 }], NaN);
  near(nanDur.duration, 15);
  near(nanDur.rows[0].audioRatio, 10 / 15);
  near(nanDur.rows[0].speechRatio, 1);

  assert.deepStrictEqual(TL.layoutTrack([], 0, 100, 500), []);
  assert.deepStrictEqual(TL.computeTicks(0, 10).ticks, []);
});

test('缩放不影响数据坐标：像素按比例缩放，起止秒数保持不变', () => {
  const segs = [
    { s: 12.5, e: 18.25, sp: 0 },
    { s: 30, e: 30.2, sp: 0 }
  ];
  const b1 = TL.layoutTrack(segs, 0, 180, 600, { minWidthPx: 6 });
  const b4 = TL.layoutTrack(segs, 0, 180, 2400, { minWidthPx: 6 });
  assert.strictEqual(b1.length, 2);
  assert.strictEqual(b4.length, 2);
  near(b4[0].left, b1[0].left * 4);
  near(b4[0].width, b1[0].width * 4);
  near(b4[0].start, b1[0].start);
  near(b4[0].end, b1[0].end);
  near(b4[1].start, 30);
  near(b4[1].end, 30.2);
});

test('缩放锚点：缩放前后视口中心对应同一音频时间', () => {
  const duration = 180;
  const oldTw = 600;
  const vw = 600;
  const oldSl = 120;
  const anchorTime = ((oldSl + vw / 2) / oldTw) * duration; // 126s

  const newSl = TL.zoomScrollLeft({
    scrollLeft: oldSl,
    viewportWidth: vw,
    oldTrackWidth: oldTw,
    newTrackWidth: oldTw * 4,
    anchorX: vw / 2
  });
  const afterTime = ((newSl + vw / 2) / (oldTw * 4)) * duration;
  near(afterTime, anchorTime);
  assert.ok(newSl >= 0 && newSl <= oldTw * 4 - vw);

  const clampedLeft = TL.zoomScrollLeft({
    scrollLeft: 0, viewportWidth: vw, oldTrackWidth: oldTw, newTrackWidth: oldTw * 2, anchorX: 0
  });
  near(clampedLeft, 0);
});

test('缩放档位：1/2/4/8/16 步进并夹在边界', () => {
  assert.deepStrictEqual(TL.ZOOM_STEPS, [1, 2, 4, 8, 16]);
  assert.strictEqual(TL.nextZoom(1, 1), 2);
  assert.strictEqual(TL.nextZoom(2, 1), 4);
  assert.strictEqual(TL.nextZoom(4, -1), 2);
  assert.strictEqual(TL.nextZoom(1, -1), 1);
  assert.strictEqual(TL.nextZoom(16, 1), 16);
});

test('单趟分桶 layoutAllTracks：与逐人 layoutTrack 结果一致', () => {
  const segs = [
    { s: 0, e: 10, sp: 1 },
    { s: 20, e: 25, sp: 0 },
    { s: -2, e: 5, sp: 1 },
    { s: 500, e: 600, sp: 1 },
    { s: 30, e: 40, sp: 2 }
  ];
  const all = TL.layoutAllTracks(segs, 100, 1000, { minWidthPx: 6 });
  assert.deepStrictEqual([...all.keys()].sort(), [0, 1, 2]);
  for (const sp of [0, 1, 2]) {
    assert.deepStrictEqual(all.get(sp), TL.layoutTrack(segs, sp, 100, 1000, { minWidthPx: 6 }));
  }
  assert.deepStrictEqual(all.get(1).map((b) => b.segIndex), [0, 2]);
});

test('时间刻度：随缩放选择合理步长，所有刻度落在轨道范围内', () => {
  const t1 = TL.computeTicks(180, 600 / 180, 88);
  assert.strictEqual(t1.step, 30);
  assert.ok(t1.ticks.length >= 6);
  assert.strictEqual(t1.ticks[0].time, 0);
  assert.ok(t1.ticks.every((tk) => tk.px >= 0 && tk.px <= 600 + 1e-6));

  const t8 = TL.computeTicks(180, 4800 / 180, 88);
  assert.strictEqual(t8.step, 5);
  assert.ok(t8.ticks.length > t1.ticks.length);

  const longAudio = TL.computeTicks(10000, 800 / 10000, 88);
  assert.ok(longAudio.step >= 300);
  assert.ok(longAudio.ticks.every((tk) => tk.px <= 800 + 1e-6));
});

test('文本摘要与时间格式化', () => {
  assert.strictEqual(TL.summarizeText('  你好\n\n  世界  '), '你好 世界');
  const long = '字'.repeat(80);
  const sum = TL.summarizeText(long, 20);
  assert.strictEqual(sum.length, 20);
  assert.ok(sum.endsWith('…'));

  assert.strictEqual(TL.formatClock(65), '01:05');
  assert.strictEqual(TL.formatClock(3665), '01:01:05');
  assert.strictEqual(TL.formatPrecise(15.84), '00:15.84');
  assert.strictEqual(TL.formatPrecise(1.999), '00:02.00');
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length) process.exit(1);
