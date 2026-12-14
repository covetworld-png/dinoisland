'use strict';

const assert = require('node:assert/strict');
const SO = require('../js/speaker_ops.js');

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

function makeVec(anchor, noise = 0.01, d = 8) {
  const v = new Array(d).fill(0);
  for (let j = 0; j < d; j++) v[j] = (anchor[j] || 0) + (j === 7 ? noise : 0);
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

console.log('SpeakerOps 纯函数测试');

test('颜色分配：0~7 使用基础色板，8 以上生成不重复的 HSL 颜色', () => {
  assert.strictEqual(SO.speakerColor(0), '#4f8cff');
  assert.strictEqual(SO.speakerColor(7), '#c9b458');
  const c8 = SO.speakerColor(8);
  const c9 = SO.speakerColor(9);
  assert.ok(c8.startsWith('hsl(') && c9.startsWith('hsl('));
  assert.notStrictEqual(c8, c9);
});

test('子集聚类：只对指定说话人的样本做球形 KMeans，不混入其他说话人', () => {
  const a = makeVec([1, 0, 0, 0, 0, 0, 0, 0]);
  const b = makeVec([0, 1, 0, 0, 0, 0, 0, 0]);
  const c = makeVec([0, 0, 1, 0, 0, 0, 0, 0]);
  const rows = [
    a, a, c, b, a, c, b, b, c, a
  ];
  const f = new Float32Array(rows.flat());
  // 目标说话人占据索引 1,2,3,4,5,6（a/b 混合），索引 0/7/8/9 属于其他说话人
  const indices = [1, 2, 3, 4, 5, 6];
  const res = SO.sphericalKMeans({ f, d: 8, indices, K: 2, seed: 7 });
  assert.strictEqual(res.count, 6);
  assert.strictEqual(res.labels[0], res.labels[3]); // idx 1 与 idx 4 都是 a
  assert.strictEqual(res.labels[1], res.labels[4]); // idx 2 与 idx 5 都是 c? 注意 c 与 b 不同
  // 显式构造只含 a/b 的两簇
  const mixed = [0, 1, 3, 4, 6, 7]; // a,a,b,a,b,b
  const res2 = SO.sphericalKMeans({ f, d: 8, indices: mixed, K: 2, seed: 7 });
  assert.strictEqual(res2.labels[0], res2.labels[1]);
  assert.strictEqual(res2.labels[0], res2.labels[3]);
  assert.strictEqual(res2.labels[2], res2.labels[4]);
  assert.strictEqual(res2.labels[2], res2.labels[5]);
  assert.notStrictEqual(res2.labels[0], res2.labels[2]);
});

test('子簇重映射：发言时长最大的子簇保留原 ID，其余分配新 ID 并更新 conf/margin', () => {
  const a = makeVec([1, 0, 0, 0, 0, 0, 0, 0]);
  const b = makeVec([0, 1, 0, 0, 0, 0, 0, 0]);
  // A 簇 3 句短片段（各 1s，共 3s）；B 簇 2 句长片段（各 10s，共 20s）
  const segments = [
    { s: 0, e: 1, sp: 4, t: 'a1' },
    { s: 2, e: 3, sp: 4, t: 'a2' },
    { s: 4, e: 5, sp: 4, t: 'a3' },
    { s: 6, e: 16, sp: 4, t: 'b1' },
    { s: 18, e: 28, sp: 4, t: 'b2' }
  ];
  const f = new Float32Array([...a, ...a, ...a, ...b, ...b].flat());
  const before = JSON.stringify(segments);
  const cr = SO.sphericalKMeans({ f, d: 8, indices: [0, 1, 2, 3, 4], K: 2, seed: 3 });
  const plan = SO.planSubclusterSplit({ clusterResult: cr, segments, sourceSpeakerId: 4, nextId: 5 });
  assert.strictEqual(plan.ok, true);
  assert.strictEqual(plan.clusterCount, 2);
  assert.strictEqual(plan.newSpeakers.length, 1);
  assert.strictEqual(plan.newSpeakers[0].id, 5);
  assert.strictEqual(plan.nextId, 6);

  const bAssign = plan.assignments.filter((x) => x.segIndex >= 3);
  const aAssign = plan.assignments.filter((x) => x.segIndex < 3);
  assert.ok(bAssign.every((x) => x.sp === 4), '时长最长的 B 簇应保留 speaker 4');
  assert.ok(aAssign.every((x) => x.sp === 5), 'A 簇应分配新 speaker 5');
  assert.ok(plan.assignments.every((x) => Number.isFinite(x.cf) && Number.isFinite(x.mg) && x.mg > 0.5));
  assert.strictEqual(JSON.stringify(segments), before, 'plan 不应修改原 segments');
});

test('异常与退化保护：样本不足、向量缺失、全同向量不破坏原状态', () => {
  assert.throws(() => SO.sphericalKMeans({ f: new Float32Array(16), d: 8, indices: [0, 1], K: 3 }), /样本数（2）少于目标人数（3）/);
  assert.throws(() => SO.sphericalKMeans({ f: null, d: 8, K: 2 }), /声纹向量缺失/);

  const same = makeVec([1, 0, 0, 0, 0, 0, 0, 0]);
  const f = new Float32Array([...same, ...same, ...same].flat());
  const segments = [{ s: 0, e: 2, sp: 1 }, { s: 3, e: 5, sp: 1 }, { s: 6, e: 8, sp: 1 }];
  const cr = SO.sphericalKMeans({ f, d: 8, indices: [0, 1, 2], K: 2 });
  const plan = SO.planSubclusterSplit({ clusterResult: cr, segments, sourceSpeakerId: 1, nextId: 2 });
  assert.strictEqual(plan.ok, false);
  assert.ok(plan.reason.includes('未能拆出'));
});

test('选中拆出（行内）：只拆该说话人在选区内的片段，拒绝全选该人或空选', () => {
  const segments = [
    { s: 0, e: 1, sp: 4 }, { s: 2, e: 3, sp: 4 }, { s: 4, e: 5, sp: 4 }, { s: 6, e: 7, sp: 0 }
  ];
  const ok = SO.planExtractSegments({ segments, selectedIndices: [1, 2, 3], sourceSpeakerId: 4, nextId: 5 });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.segIndices, [1, 2]);
  assert.strictEqual(ok.newSpeaker.id, 5);
  assert.strictEqual(ok.newSpeaker.name, '说话人 6');

  const all = SO.planExtractSegments({ segments, selectedIndices: [0, 1, 2], sourceSpeakerId: 4, nextId: 5 });
  assert.strictEqual(all.ok, false);
  assert.ok(all.reason.includes('全部片段'));

  const none = SO.planExtractSegments({ segments, selectedIndices: [3], sourceSpeakerId: 4, nextId: 5 });
  assert.strictEqual(none.ok, false);
});

test('选中拆出（底部栏）：支持单句与跨人选择，拒绝全选与无操作', () => {
  const segments = [
    { s: 0, e: 1, sp: 0 }, { s: 2, e: 3, sp: 1 }, { s: 4, e: 5, sp: 1 }
  ];
  const single = SO.planExtractSegments({ segments, selectedIndices: [2], nextId: 2 });
  assert.strictEqual(single.ok, true);
  assert.deepStrictEqual(single.segIndices, [2]);

  const mixed = SO.planExtractSegments({ segments, selectedIndices: [0, 1], nextId: 2 });
  assert.strictEqual(mixed.ok, true);
  assert.deepStrictEqual(mixed.segIndices, [0, 1]);

  const all = SO.planExtractSegments({ segments, selectedIndices: [0, 1, 2], nextId: 2 });
  assert.strictEqual(all.ok, false);

  const noop = SO.planExtractSegments({ segments, selectedIndices: [1, 2], nextId: 2 });
  assert.strictEqual(noop.ok, false);
  assert.ok(noop.reason.includes('已独立属于'));
});

test('3937 句规模子聚类性能：90 句子集与 1547 句子集均在合理时间内完成', () => {
  const d = 192;
  const n = 3937;
  const f = new Float32Array(n * d);
  for (let i = 0; i < n; i++) {
    f[i * d + (i % 2)] = 1;
    f[i * d + 191] = 0.02;
  }
  const idx90 = Array.from({ length: 90 }, (_, i) => i * 3);
  const t0 = Date.now();
  const r90 = SO.sphericalKMeans({ f, d, indices: idx90, K: 2 });
  const idx1547 = Array.from({ length: 1547 }, (_, i) => i * 2);
  const r1547 = SO.sphericalKMeans({ f, d, indices: idx1547, K: 3 });
  const cost = Date.now() - t0;
  assert.strictEqual(r90.count, 90);
  assert.strictEqual(r1547.count, 1547);
  assert.ok(cost < 1000, `子聚类耗时 ${cost}ms 超出预期`);
  console.log(`    （1547 句×192 维拆 3 簇 + 90 句拆 2 簇共耗时 ${cost}ms）`);
});

test('阈值拆分：差异大的簇在保守档（<0.55）即拆开，支持多级二分', () => {
  const d = 8;
  const a = makeVec([1, 0, 0, 0, 0, 0, 0, 0], 0.005, d);
  const b = makeVec([0, 1, 0, 0, 0, 0, 0, 0], 0.005, d);
  const c = makeVec([0, 0, 1, 0, 0, 0, 0, 0], 0.005, d);
  const rows = [];
  const segments = [];
  let t = 0;
  [a, b, c].forEach((v) => {
    for (let i = 0; i < 6; i++) {
      rows.push(v);
      segments.push({ s: t, e: t + 3, sp: 0 });
      t += 4;
    }
  });
  const f = new Float32Array(rows.flat());
  const res = SO.autoSplitClusters({ f, d }, null, { segments, profile: 'conservative' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.k, 3);
  assert.strictEqual(res.splits.length, 2);
  assert.ok(res.minInterCos < 0.55);
  assert.ok(res.splits.every((s) => s.silhouette > 0.5 && s.sizes[0] >= 3 && s.sizes[1] >= 3));
  assert.strictEqual(res.reason, '');
  assert.strictEqual(res.labels.length, 18);
  assert.strictEqual(res.sims.length, 18 * 3);
  assert.notStrictEqual(res.labels[0], res.labels[6]);
  assert.notStrictEqual(res.labels[6], res.labels[12]);
});

test('阈值拆分：余弦约 0.76 的相近簇保守/标准不拆，敏感档（<0.82）拆开', () => {
  const d = 8;
  const cosT = 0.76;
  const sinT = Math.sqrt(1 - cosT * cosT);
  const anchorA = [1, 0, 0, 0, 0, 0, 0, 0];
  const anchorB = [cosT, sinT, 0, 0, 0, 0, 0, 0];
  const rows = [];
  const segments = [];
  let t = 0;
  [anchorA, anchorB].forEach((anc, gi) => {
    for (let i = 0; i < 10; i++) {
      const v = new Array(d).fill(0);
      for (let j = 0; j < d; j++) v[j] = anc[j];
      v[7] = ((i % 3) - 1) * 0.015; // 微小簇内离散度
      const nrm = Math.hypot(...v);
      rows.push(v.map((x) => x / nrm));
      segments.push({ s: t, e: t + 3, sp: gi });
      t += 4;
    }
  });
  const f = new Float32Array(rows.flat());

  const cons = SO.autoSplitClusters({ f, d }, null, { segments, profile: 'conservative' });
  assert.strictEqual(cons.k, 1);
  assert.ok(cons.reason.includes('高于阈值 0.55'));
  assert.ok(Math.abs(cons.minInterCos - 0.76) < 0.03, `minInterCos=${cons.minInterCos}`);

  const std = SO.autoSplitClusters({ f, d }, null, { segments, profile: 'standard' });
  assert.strictEqual(std.k, 1);
  assert.ok(std.reason.includes('高于阈值 0.70'));

  const sens = SO.autoSplitClusters({ f, d }, null, { segments, profile: 'sensitive' });
  assert.strictEqual(sens.k, 2);
  assert.ok(sens.splits[0].interCos < 0.82 && sens.splits[0].interCos > 0.70);
});

test('阈值拆分：余弦约 0.84（类似说话人 4）即使敏感档也不误拆', () => {
  const d = 8;
  const cosT = 0.837;
  const sinT = Math.sqrt(1 - cosT * cosT);
  const rows = [];
  const segments = [];
  let t = 0;
  [[1, 0], [cosT, sinT]].forEach((pair) => {
    for (let i = 0; i < 12; i++) {
      const v = [pair[0], pair[1], 0, 0, 0, 0, 0, ((i % 3) - 1) * 0.01];
      const nrm = Math.hypot(...v);
      rows.push(v.map((x) => x / nrm));
      segments.push({ s: t, e: t + 4, sp: 4 });
      t += 5;
    }
  });
  const res = SO.autoSplitClusters({ f: new Float32Array(rows.flat()), d }, null, { segments, profile: 'sensitive', minDuration: 5 });
  assert.strictEqual(res.k, 1);
  assert.strictEqual(res.ok, false);
  assert.ok(/子簇质心余弦 0\.8[34] 高于阈值 0\.82，可能是同一人/.test(res.reason), res.reason);
});

test('阈值拆分：过小簇（句数或发言时长不足）不拆，单人 5s 阈值与全局 15s 阈值区分', () => {
  const d = 8;
  const a = makeVec([1, 0, 0, 0, 0, 0, 0, 0], 0.005, d);
  const b = makeVec([0, 1, 0, 0, 0, 0, 0, 0], 0.005, d);

  // 2 句 vs 8 句（总 10 句 >= 6，但小子簇 < 3 句）
  const segFew = [];
  const rowsFew = [];
  for (let i = 0; i < 10; i++) {
    rowsFew.push(i < 2 ? a : b);
    segFew.push({ s: i * 5, e: i * 5 + 3, sp: 0 });
  }
  const rFew = SO.autoSplitClusters({ f: new Float32Array(rowsFew.flat()), d }, null, { segments: segFew, profile: 'conservative' });
  assert.strictEqual(rFew.k, 1);
  assert.ok(rFew.reason.includes('片段数过少'), rFew.reason);

  // 各 5 句 × 1 秒 = 每簇 5 秒：全局默认 15s 拒绝，单人 5s 接受
  const segShort = [];
  const rowsShort = [];
  for (let i = 0; i < 10; i++) {
    rowsShort.push(i < 5 ? a : b);
    segShort.push({ s: i * 2, e: i * 2 + 1, sp: 0 });
  }
  const fShort = new Float32Array(rowsShort.flat());
  const gRes = SO.autoSplitClusters({ f: fShort, d }, null, { segments: segShort, profile: 'conservative' });
  assert.strictEqual(gRes.k, 1);
  assert.ok(gRes.reason.includes('发言时长过短'), gRes.reason);

  const sRes = SO.autoSplitClusters({ f: fShort, d }, null, { segments: segShort, profile: 'conservative', minDuration: 5 });
  assert.strictEqual(sRes.k, 2);

  // 与 planSubclusterSplit 串联
  const plan = SO.planSubclusterSplit({ clusterResult: sRes, segments: segShort, sourceSpeakerId: 0, nextId: 1 });
  assert.strictEqual(plan.ok, true);
  assert.strictEqual(plan.assignments.length, 10);
});

test('3937 句 × 192 维全局自动二分拆分在 1 秒内完成', () => {
  const n = 3937;
  const d = 192;
  const f = new Float32Array(n * d);
  const segments = new Array(n);
  let t = 0;
  for (let i = 0; i < n; i++) {
    const c = i % 5;
    f[i * d + c * 30] = 1;
    f[i * d + 191] = 0.01 * ((i % 3) - 1);
    segments[i] = { s: t, e: t + 2, sp: c };
    t += 3;
  }
  const t0 = Date.now();
  const res = SO.autoSplitClusters({ f, d }, null, { segments, profile: 'standard' });
  const cost = Date.now() - t0;
  assert.strictEqual(res.k, 5);
  assert.ok(cost < 1000, `全局自动拆分耗时 ${cost}ms 超过 1000ms`);
  console.log(`    （3937 句×192 维全局二分拆为 ${res.k} 人耗时 ${cost}ms）`);
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length) process.exit(1);
