'use strict';

/**
 * 说话人拆分纯函数库（浏览器 window.SpeakerOps + CommonJS）。
 * 仅做计算与变更计划（plan），不直接修改传入的 segments / speakers，保证失败时原状态不变。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SpeakerOps = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const BASE_COLORS = ['#4f8cff', '#2fbf71', '#f2a33c', '#d964d0', '#3fc6d4', '#e0555a', '#9b8cff', '#c9b458'];
  const SPLIT_PROFILES = {
    conservative: { splitCosThr: 0.55, label: '保守' },
    standard: { splitCosThr: 0.70, label: '标准' },
    sensitive: { splitCosThr: 0.82, label: '敏感' }
  };

  function speakerColor(id) {
    const n = Number(id);
    if (Number.isInteger(n) && n >= 0 && n < BASE_COLORS.length) return BASE_COLORS[n];
    const hue = Math.round(((((Number.isFinite(n) ? n : 0) * 137.508) % 360) + 360) % 360);
    return `hsl(${hue}, 62%, 58%)`;
  }

  function defaultSpeakerName(id) {
    return '说话人 ' + (Number(id) + 1);
  }

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 球形 KMeans（余弦相似度），支持只取 vectors 中 indices 指定的行做子聚类。
   * 输入向量应已 L2 归一化；质心每轮迭代也会归一化。
   */
  function sphericalKMeans({ f, d, indices = null, K, seed = 20261215, maxIter = 30 }) {
    if (!f || typeof f.length !== 'number' || !Number.isInteger(d) || d <= 0) {
      throw new Error('声纹向量缺失或维度无效');
    }
    if (!Number.isInteger(K) || K < 2) throw new Error('目标人数至少为 2');
    const idxs = Array.isArray(indices) ? indices : null;
    const totalRows = Math.floor(f.length / d);
    const m = idxs ? idxs.length : totalRows;
    if (m < K) throw new Error(`样本数（${m}）少于目标人数（${K}），无法拆分`);
    if (idxs) {
      for (const ix of idxs) {
        if (!Number.isInteger(ix) || ix < 0 || ix >= totalRows) throw new Error('子聚类样本索引越界');
      }
    }

    const rowOff = (i) => (idxs ? idxs[i] : i) * d;
    const rnd = mulberry32((seed | 0) + K);
    const cents = new Float32Array(K * d);
    const dist = new Float32Array(m).fill(2);
    const first = Math.floor(rnd() * m);
    cents.set(f.subarray(rowOff(first), rowOff(first) + d), 0);

    for (let c = 1; c < K; c++) {
      let sum = 0;
      for (let i = 0; i < m; i++) {
        let dot = 0;
        const off = rowOff(i);
        const co = (c - 1) * d;
        for (let j = 0; j < d; j++) dot += f[off + j] * cents[co + j];
        const dd = Math.max(0, 1 - dot);
        if (dd < dist[i]) dist[i] = dd;
        sum += dist[i];
      }
      let pick = Math.floor(rnd() * m);
      if (sum > 1e-12) {
        let r = rnd() * sum;
        pick = m - 1;
        for (let i = 0; i < m; i++) {
          r -= dist[i];
          if (r <= 0) { pick = i; break; }
        }
      }
      cents.set(f.subarray(rowOff(pick), rowOff(pick) + d), c * d);
    }

    const labels = new Int32Array(m).fill(-1);
    const bestSims = new Float32Array(m).fill(-2);
    const cnt = new Int32Array(K);
    for (let it = 0; it < maxIter; it++) {
      let changed = 0;
      for (let i = 0; i < m; i++) {
        let best = 0;
        let bestv = -Infinity;
        const off = rowOff(i);
        for (let c = 0; c < K; c++) {
          let dot = 0;
          const co = c * d;
          for (let j = 0; j < d; j++) dot += f[off + j] * cents[co + j];
          if (dot > bestv) { bestv = dot; best = c; }
        }
        bestSims[i] = bestv;
        if (labels[i] !== best) { labels[i] = best; changed++; }
      }
      if (it > 0 && changed === 0) break;

      cents.fill(0);
      cnt.fill(0);
      for (let i = 0; i < m; i++) {
        const c = labels[i];
        const off = rowOff(i);
        const co = c * d;
        for (let j = 0; j < d; j++) cents[co + j] += f[off + j];
        cnt[c]++;
      }
      for (let c = 0; c < K; c++) {
        const co = c * d;
        if (cnt[c] === 0) {
          // 用当前最不匹配的样本重新播种空簇
          let far = 0;
          for (let i = 1; i < m; i++) if (bestSims[i] < bestSims[far]) far = i;
          cents.set(f.subarray(rowOff(far), rowOff(far) + d), co);
          continue;
        }
        let norm = 0;
        for (let j = 0; j < d; j++) norm += cents[co + j] * cents[co + j];
        norm = Math.sqrt(norm) || 1;
        for (let j = 0; j < d; j++) cents[co + j] /= norm;
      }
    }

    const sims = new Float32Array(m * K);
    for (let i = 0; i < m; i++) {
      const off = rowOff(i);
      for (let c = 0; c < K; c++) {
        let dot = 0;
        const co = c * d;
        for (let j = 0; j < d; j++) dot += f[off + j] * cents[co + j];
        sims[i * K + c] = dot;
      }
    }
    return { labels, sims, K, indices: idxs, count: m };
  }

  /**
   * 制定子簇拆分计划：发言时长最大的非空子簇保留原 speaker id，其余分配新 id。
   * 返回 assignments 供调用方在 snapshot 后一次性应用。
   */
  function planSubclusterSplit({
    clusterResult,
    segments,
    sourceSpeakerId,
    nextId,
    defaultName = defaultSpeakerName,
    colorFor = speakerColor
  }) {
    if (!clusterResult || !clusterResult.labels || !clusterResult.sims) {
      return { ok: false, reason: '聚类结果无效' };
    }
    if (!Array.isArray(segments) || !segments.length) {
      return { ok: false, reason: '没有可拆分的片段' };
    }
    const { labels, sims, indices } = clusterResult;
    const K = clusterResult.K ?? clusterResult.k;
    const m = labels.length;
    if (m < 2) return { ok: false, reason: '该说话人片段不足，无法拆分' };

    const durBy = new Float64Array(K);
    const cntBy = new Int32Array(K);
    for (let i = 0; i < m; i++) {
      const segIdx = indices ? indices[i] : i;
      const g = segments[segIdx];
      if (!g) return { ok: false, reason: '子聚类片段索引越界' };
      const c = labels[i];
      durBy[c] += Math.max(0, Number(g.e) - Number(g.s) || 0);
      cntBy[c]++;
    }

    const order = Array.from({ length: K }, (_, c) => c)
      .filter((c) => cntBy[c] > 0)
      .sort((a, b) => durBy[b] - durBy[a] || a - b);
    if (order.length < 2) {
      return { ok: false, reason: '该说话人的声纹过于接近，未能拆出不同的子簇' };
    }

    const keepCluster = order[0];
    let nid = Math.max(0, Number(nextId) || 0);
    const clusterToSp = new Map([[keepCluster, sourceSpeakerId]]);
    const newSpeakers = [];
    for (const c of order.slice(1)) {
      newSpeakers.push({ id: nid, name: defaultName(nid), color: colorFor(nid), named: false });
      clusterToSp.set(c, nid);
      nid++;
    }

    const assignments = new Array(m);
    for (let i = 0; i < m; i++) {
      let best = -Infinity;
      let second = -Infinity;
      for (let c = 0; c < K; c++) {
        const v = sims[i * K + c];
        if (v > best) { second = best; best = v; } else if (v > second) { second = v; }
      }
      assignments[i] = {
        segIndex: indices ? indices[i] : i,
        sp: clusterToSp.get(labels[i]),
        cf: best,
        mg: K > 1 ? best - second : 1
      };
    }

    return {
      ok: true,
      keepSpeakerId: sourceSpeakerId,
      newSpeakers,
      nextId: nid,
      assignments,
      clusterCount: order.length,
      sizes: order.map((c) => cntBy[c]),
      durations: order.map((c) => durBy[c])
    };
  }

  /**
   * 制定「将选中片段拆为新说话人」计划。
   * 指定 sourceSpeakerId 时仅拆该说话人在选区内的片段；否则拆全部选中片段。
   */
  function planExtractSegments({
    segments,
    selectedIndices,
    sourceSpeakerId = null,
    nextId,
    defaultName = defaultSpeakerName,
    colorFor = speakerColor
  }) {
    if (!Array.isArray(segments) || !segments.length) return { ok: false, reason: '没有片段' };
    const sel = Array.isArray(selectedIndices) ? selectedIndices : [];
    let idxs;
    if (sourceSpeakerId !== null && sourceSpeakerId !== undefined) {
      idxs = sel.filter((i) => segments[i] && segments[i].sp === sourceSpeakerId);
      if (!idxs.length) return { ok: false, reason: '当前选区中没有该说话人的片段' };
      let total = 0;
      for (const g of segments) if (g.sp === sourceSpeakerId) total++;
      if (idxs.length >= total) return { ok: false, reason: '选中的已是该说话人的全部片段，无需拆出' };
    } else {
      idxs = sel.filter((i) => segments[i]);
      if (!idxs.length) return { ok: false, reason: '请先选择要拆出的片段' };
      if (idxs.length >= segments.length) return { ok: false, reason: '不能将全部片段拆为同一人' };
      const firstSp = segments[idxs[0]].sp;
      const sameSp = idxs.every((i) => segments[i].sp === firstSp);
      if (sameSp) {
        const selectedSet = new Set(idxs);
        const hasOutside = segments.some((g, i) => g.sp === firstSp && !selectedSet.has(i));
        if (!hasOutside) return { ok: false, reason: '所选片段已独立属于该说话人' };
      }
    }

    const id = Math.max(0, Number(nextId) || 0);
    return {
      ok: true,
      newSpeaker: { id, name: defaultName(id), color: colorFor(id), named: false },
      nextId: id + 1,
      segIndices: idxs
    };
  }

  function resolveProfile(options = {}) {
    const profile = SPLIT_PROFILES[options.profile] ? options.profile : 'standard';
    const rawThr = options.splitCosThr === undefined || options.splitCosThr === null
      ? SPLIT_PROFILES[profile].splitCosThr
      : Number(options.splitCosThr);
    const splitCosThr = Number.isFinite(rawThr) ? Math.min(1, Math.max(-1, rawThr)) : SPLIT_PROFILES[profile].splitCosThr;
    const minSize = Math.max(1, Math.floor(Number(options.minSize) || 3));
    const minDuration = options.minDuration === undefined ? 15 : Math.max(0, Number(options.minDuration) || 0);
    const minSilhouette = options.minSilhouette === undefined ? 0.03 : Number(options.minSilhouette);
    const maxK = Math.max(1, Math.floor(Number(options.maxK) || 12));
    return { profile, splitCosThr, minSize, minDuration, minSilhouette: Number.isFinite(minSilhouette) ? minSilhouette : 0.03, maxK };
  }

  function centroidOfRows(f, d, globalIndices, localIndices) {
    const acc = new Float64Array(d);
    for (let i = 0; i < localIndices.length; i++) {
      const off = globalIndices[localIndices[i]] * d;
      for (let j = 0; j < d; j++) acc[j] += f[off + j];
    }
    let norm = 0;
    for (let j = 0; j < d; j++) norm += acc[j] * acc[j];
    norm = Math.sqrt(norm) || 1;
    const out = new Float32Array(d);
    for (let j = 0; j < d; j++) out[j] = acc[j] / norm;
    return out;
  }

  function dotUnit(a, b, d) {
    let s = 0;
    for (let j = 0; j < d; j++) s += a[j] * b[j];
    return s;
  }

  /**
   * 二簇精确 silhouette：利用单位向量与簇向量和将两两距离求和降为 O(m·d)。
   * a(i) = 1 - (dot(x_i, S_own) - 1) / (n_own - 1)；b(i) = 1 - dot(x_i, S_other) / n_other。
   */
  function silhouette2(f, d, globalIndices, localIndices, subLabels) {
    const m = localIndices.length;
    const sum0 = new Float64Array(d);
    const sum1 = new Float64Array(d);
    let n0 = 0;
    let n1 = 0;
    for (let i = 0; i < m; i++) {
      const off = globalIndices[localIndices[i]] * d;
      if (subLabels[i] === 0) {
        n0++;
        for (let j = 0; j < d; j++) sum0[j] += f[off + j];
      } else {
        n1++;
        for (let j = 0; j < d; j++) sum1[j] += f[off + j];
      }
    }
    if (!n0 || !n1) return { silhouette: 0, n0, n1 };
    let total = 0;
    for (let i = 0; i < m; i++) {
      const off = globalIndices[localIndices[i]] * d;
      const is0 = subLabels[i] === 0;
      const own = is0 ? sum0 : sum1;
      const other = is0 ? sum1 : sum0;
      let dotOwn = 0;
      let dotOther = 0;
      for (let j = 0; j < d; j++) {
        dotOwn += f[off + j] * own[j];
        dotOther += f[off + j] * other[j];
      }
      const nOwn = is0 ? n0 : n1;
      const nOther = is0 ? n1 : n0;
      if (nOwn <= 1) continue; // 单样本簇 silhouette 记 0
      const a = 1 - (dotOwn - 1) / (nOwn - 1);
      const b = 1 - dotOther / nOther;
      const denom = Math.max(a, b);
      if (denom > 1e-12) total += (b - a) / denom;
    }
    return { silhouette: total / m, n0, n1 };
  }

  function evaluateBinarySplit({ f, d, globalIndices, localIndices, durOf, seed, clusterId }) {
    let best = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cr = sphericalKMeans({
        f,
        d,
        indices: localIndices.map((i) => globalIndices[i]),
        K: 2,
        seed: seed + clusterId * 31 + attempt * 101,
        maxIter: 25
      });
      const sil = silhouette2(f, d, globalIndices, localIndices, cr.labels);
      if (!sil.n0 || !sil.n1) continue;
      if (!best || sil.silhouette > best.silhouette) {
        best = { subLabels: cr.labels, n0: sil.n0, n1: sil.n1, silhouette: sil.silhouette };
      }
      if (sil.silhouette > 0.5) break;
    }
    if (!best) return { interCos: 1, silhouette: 0, n0: 0, n1: 0, d0: 0, d1: 0, subLabels: null };

    const idx0 = [];
    const idx1 = [];
    let d0 = 0;
    let d1 = 0;
    for (let i = 0; i < localIndices.length; i++) {
      if (best.subLabels[i] === 0) {
        idx0.push(localIndices[i]);
        d0 += durOf(localIndices[i]);
      } else {
        idx1.push(localIndices[i]);
        d1 += durOf(localIndices[i]);
      }
    }
    const c0 = centroidOfRows(f, d, globalIndices, idx0);
    const c1 = centroidOfRows(f, d, globalIndices, idx1);
    const interCos = dotUnit(c0, c1, d);
    return { ...best, idx0, idx1, d0, d1, interCos, c0, c1 };
  }

  function formatRejectReason(cand, cfg) {
    if (!cand || !cand.subLabels || cand.interCos === Infinity) {
      return `片段数不足（拆成两簇至少需 ${2 * cfg.minSize} 句）`;
    }
    if (cand.interCos >= cfg.splitCosThr) {
      return `子簇质心余弦 ${cand.interCos.toFixed(2)} 高于阈值 ${cfg.splitCosThr.toFixed(2)}，可能是同一人`;
    }
    if (cand.silhouette <= cfg.minSilhouette) {
      return `子簇轮廓系数 ${cand.silhouette.toFixed(3)} 不高于 ${cfg.minSilhouette}，分离度不足`;
    }
    if (cand.n0 < cfg.minSize || cand.n1 < cfg.minSize) {
      return `子簇片段数过少（${Math.min(cand.n0, cand.n1)} 句 < 最少 ${cfg.minSize} 句），不建议拆分`;
    }
    if (cand.d0 < cfg.minDuration || cand.d1 < cfg.minDuration) {
      return `子簇发言时长过短（${Math.min(cand.d0, cand.d1).toFixed(1)} 秒 < 最少 ${cfg.minDuration} 秒），不建议拆分`;
    }
    return '';
  }

  function isAcceptableSplit(cand, cfg) {
    return Boolean(
      cand && cand.subLabels
      && cand.interCos < cfg.splitCosThr
      && cand.silhouette > cfg.minSilhouette
      && cand.n0 >= cfg.minSize
      && cand.n1 >= cfg.minSize
      && cand.d0 >= cfg.minDuration
      && cand.d1 >= cfg.minDuration
    );
  }

  /**
   * 自顶向下二分拆分（divisive 2-means）：
   * 每次挑选子簇质心余弦最低且满足阈值/最小句数/最短时长/silhouette 的簇继续拆，直到不可拆或达到 maxK。
   *
   * @param {{f: Float32Array|number[], d: number}} vectors 已 L2 归一化的逐句向量
   * @param {number[]|null} indices 参与拆分的全局行号；null 表示全部行
   * @param {object} options { profile, splitCosThr, minSize=3, minDuration=15, minSilhouette=0.03, maxK=12, seed, segments, durations }
   */
  function autoSplitClusters(vectors, indices = null, options = {}) {
    const f = vectors && vectors.f;
    const d = Number(vectors && vectors.d);
    if (!f || typeof f.length !== 'number' || !Number.isInteger(d) || d <= 0) {
      throw new Error('声纹向量缺失或维度无效');
    }
    const cfg = resolveProfile(options);
    const seed = Number.isFinite(Number(options.seed)) ? Number(options.seed) : 20261215;
    const totalRows = Math.floor(f.length / d);
    const globalIndices = Array.isArray(indices) ? indices.slice() : Array.from({ length: totalRows }, (_, i) => i);
    const m = globalIndices.length;

    const segments = Array.isArray(options.segments) ? options.segments : null;
    const durations = Array.isArray(options.durations) || ArrayBuffer.isView(options.durations) ? options.durations : null;
    const durOf = (localIdx) => {
      const g = globalIndices[localIdx];
      if (durations) return Math.max(0, Number(durations[g]) || 0);
      if (segments && segments[g]) return Math.max(0, (Number(segments[g].e ?? segments[g].end) || 0) - (Number(segments[g].s ?? segments[g].start) || 0));
      return 0;
    };

    let totalDur = 0;
    for (let i = 0; i < m; i++) totalDur += durOf(i);

    let nextClusterId = 1;
    let clusters = [{ id: 0, localIndices: Array.from({ length: m }, (_, i) => i), size: m, duration: totalDur, cand: undefined }];
    const splits = [];
    let bestRejected = null;
    let stopReason = '';

    while (clusters.length < cfg.maxK) {
      for (const cl of clusters) {
        if (cl.cand !== undefined) continue;
        if (cl.size < 2 * cfg.minSize) {
          cl.cand = { interCos: Infinity, subLabels: null };
          continue;
        }
        cl.cand = evaluateBinarySplit({ f, d, globalIndices, localIndices: cl.localIndices, durOf, seed, clusterId: cl.id });
      }

      const accepted = clusters.filter((cl) => isAcceptableSplit(cl.cand, cfg));
      if (!accepted.length) {
        for (const cl of clusters) {
          if (cl.cand && cl.cand.subLabels && (!bestRejected || cl.cand.interCos < bestRejected.interCos)) {
            bestRejected = cl.cand;
          }
        }
        stopReason = formatRejectReason(bestRejected, cfg);
        break;
      }

      accepted.sort((a, b) => a.cand.interCos - b.cand.interCos || a.id - b.id);
      const target = accepted[0];
      const c = target.cand;
      splits.push({
        interCos: c.interCos,
        silhouette: c.silhouette,
        sizes: [c.n0, c.n1],
        durations: [c.d0, c.d1]
      });

      const left = { id: nextClusterId++, localIndices: c.idx0, size: c.n0, duration: c.d0, cand: undefined };
      const right = { id: nextClusterId++, localIndices: c.idx1, size: c.n1, duration: c.d1, cand: undefined };
      clusters = clusters.filter((cl) => cl.id !== target.id).concat([left, right]);
    }

    if (clusters.length >= cfg.maxK) {
      stopReason = `已达到最大人数上限 ${cfg.maxK}`;
    }

    clusters.sort((a, b) => b.duration - a.duration || a.id - b.id);
    const k = clusters.length;
    const labels = new Int32Array(m);
    const cents = new Float32Array(k * d);
    clusters.forEach((cl, ci) => {
      const cent = centroidOfRows(f, d, globalIndices, cl.localIndices);
      cents.set(cent, ci * d);
      for (const li of cl.localIndices) labels[li] = ci;
    });

    const sims = new Float32Array(m * k);
    for (let i = 0; i < m; i++) {
      const off = globalIndices[i] * d;
      for (let c = 0; c < k; c++) {
        let dot = 0;
        const co = c * d;
        for (let j = 0; j < d; j++) dot += f[off + j] * cents[co + j];
        sims[i * k + c] = dot;
      }
    }

    const minInterCos = splits.length
      ? Math.min(...splits.map((s) => s.interCos))
      : (bestRejected && Number.isFinite(bestRejected.interCos) ? bestRejected.interCos : null);

    return {
      ok: k > 1,
      labels,
      sims,
      k,
      K: k,
      indices: Array.isArray(indices) ? indices : null,
      splits,
      minInterCos,
      profile: cfg.profile,
      splitCosThr: cfg.splitCosThr,
      reason: k > 1 ? '' : (stopReason || '未能拆出满足条件的子簇'),
      stopReason
    };
  }

  return {
    BASE_COLORS,
    SPLIT_PROFILES,
    speakerColor,
    defaultSpeakerName,
    sphericalKMeans,
    autoSplitClusters,
    planSubclusterSplit,
    planExtractSegments
  };
});
