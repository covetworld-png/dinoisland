'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const COLORS = ['#4f8cff', '#2fbf71', '#f2a33c', '#d964d0', '#3fc6d4', '#e0555a', '#9b8cff', '#c9b458'];
  const STATUS_LABELS = {
    queued: '排队中',
    decoding: '解码音频',
    transcribing: '语音转写',
    diarizing: '声纹预分组',
    ready: '已完成',
    failed: '失败'
  };

  let jobId = '';
  let jobCreatedAt = null;
  let STORE_KEY = '';
  let RAW = null;
  let MG_THR = 0.08;
  let initialState = null;
  let state = null;
  let history = [];
  let selection = new Set();
  let lastSel = null;
  let activeSpk = null;
  let rowBySegIdx = new Map();
  let embInfo = { ok: false, reason: '尚未加载声纹向量' };
  let exportFmt = 'txt';

  const audio = $('player');
  let audioReady = false;
  let audioWarned = false;
  let bootPollTimer = null;
  let stopAt = null;
  let playingIdx = -1;
  let lastPlayedIdx = -1;
  let playChain = 'all';

  const PF = typeof window !== 'undefined' ? window.ProgressFormat : null;
  const TL = typeof window !== 'undefined' ? window.SpeakerTimeline : null;
  const SO = typeof window !== 'undefined' ? window.SpeakerOps : null;
  let speakerMenuEl = null;
  let splitTargetSpk = null;
  const tl = {
    zoom: 1,
    collapsed: false,
    dirty: true,
    trackWidth: 0,
    viewportWidth: 0,
    labelWidth: 232,
    blockBySegIdx: new Map(),
    selectedBlocks: new Set(),
    playingBlock: null,
    resizeRaf: 0
  };

  // ---------- 基础工具 ----------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function toast(msg, isError) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.toggle('error', Boolean(isError));
    t.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => t.classList.remove('show'), isError ? 4200 : 2000);
  }

  function fmt(t) {
    const total = Math.max(0, Math.floor(Number(t) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function fmtHMS(t) {
    const total = Math.max(0, Math.floor(Number(t) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function fmtSRT(t) {
    const msTotal = Math.max(0, Math.round((Number(t) || 0) * 1000));
    const ms = msTotal % 1000;
    const totalSec = Math.floor(msTotal / 1000);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60) % 60;
    const h = Math.floor(totalSec / 3600);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }

  function fmtDurShort(sec) {
    const total = Math.max(0, Math.round(sec));
    if (total < 60) return total + '秒';
    return Math.floor(total / 60) + '分' + String(total % 60).padStart(2, '0') + '秒';
  }

  function defaultSpkName(id) {
    return '说话人 ' + (id + 1);
  }

  function speakerColor(id) {
    return SO ? SO.speakerColor(id) : COLORS[id % COLORS.length];
  }

  function sanitizeFilename(name) {
    const base = String(name || '会议纪要').replace(/\.[^./\\]+$/, '');
    return base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 80) || '会议纪要';
  }

  function defaultExportBaseName() {
    if (PF && typeof PF.formatDateStamp === 'function') {
      return PF.formatDateStamp(RAW?.createdAt || RAW?.meta?.generatedAt);
    }
    return sanitizeFilename(RAW?.filename || '会议纪要');
  }

  function dl(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }

  function extractError(data, fallback) {
    if (!data) return fallback;
    if (typeof data === 'string') return data.trim() || fallback;
    const err = data.error ?? data.message ?? data.detail;
    if (typeof err === 'string' && err.trim()) return err;
    if (err && typeof err === 'object') return JSON.stringify(err);
    return fallback;
  }

  async function apiGet(url) {
    let res;
    try {
      res = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' });
    } catch (e) {
      throw new Error('无法连接本地服务，请确认 server/app.py 已启动');
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (e) { data = text; }
    }
    if (!res.ok) {
      const err = new Error(extractError(data, `请求失败（HTTP ${res.status}）`));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- 页面状态 ----------
  function showPageState(kind, title, msg, showActions) {
    $('editorLayout').hidden = true;
    $('playerBar').hidden = true;
    $('pageState').hidden = false;
    $('pageState').querySelector('.page-state-card').classList.toggle('error', kind === 'error');
    $('pageSpinner').hidden = kind !== 'loading';
    $('pageStateTitle').textContent = title;
    $('pageStateMsg').textContent = msg || '';
    $('pageStateActions').hidden = !showActions;
  }

  function getJobId() {
    const params = new URLSearchParams(location.search);
    const q = params.get('jobId') || params.get('id');
    if (q) return q.trim();
    const parts = location.pathname.split('/').filter(Boolean).map((s) => {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    });
    const idx = parts.lastIndexOf('editor');
    if (idx >= 0 && parts[idx + 1] && !parts[idx + 1].endsWith('.html')) {
      return parts[idx + 1].trim();
    }
    return '';
  }

  // ---------- 数据规范化 ----------
  function normalizeSegments(segments) {
    if (!Array.isArray(segments) || !segments.length) {
      throw new Error('该任务没有有效的转写片段（可能无有效语音）');
    }
    return segments.map((s, i) => {
      const start = Number(s.start ?? s.s);
      const end = Number(s.end ?? s.e);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
        throw new Error(`第 ${i + 1} 句时间戳无效`);
      }
      const spNum = Number(s.speaker ?? s.sp);
      const speaker = Number.isInteger(spNum) && spNum >= 0 ? spNum : 0;
      const conf = Number(s.conf ?? s.cf);
      const margin = Number(s.margin ?? s.mg);
      return {
        s: start,
        e: Math.max(start, end),
        t: String(s.text ?? s.t ?? ''),
        sp: speaker,
        cf: Number.isFinite(conf) ? conf : 1,
        mg: Number.isFinite(margin) ? margin : 1
      };
    });
  }

  function buildSpeakersFor(segs, k) {
    let maxSp = 0;
    segs.forEach((g) => { if (g.sp > maxSp) maxSp = g.sp; });
    const kNum = Number(k);
    const count = Math.max(maxSp + 1, Number.isInteger(kNum) && kNum > 0 ? kNum : 0);
    const speakers = [];
    for (let i = 0; i < count; i++) {
      speakers.push({ id: i, name: defaultSpkName(i), color: COLORS[i % COLORS.length], named: false });
    }
    return { speakers, nextId: count };
  }

  function sanitizeState(rawState, refSegs) {
    if (!rawState || !Array.isArray(rawState.segs) || !Array.isArray(rawState.speakers)) {
      throw new Error('标注数据缺少 segs 或 speakers');
    }
    if (rawState.segs.length !== refSegs.length) {
      throw new Error(`片段数量不一致（标注 ${rawState.segs.length} 句，当前任务 ${refSegs.length} 句）`);
    }
    const segs = rawState.segs.map((g, i) => {
      const s = Number(g.s);
      const e = Number(g.e);
      if (!Number.isFinite(s) || !Number.isFinite(e) || Math.abs(s - refSegs[i].s) > 0.01 || Math.abs(e - refSegs[i].e) > 0.01) {
        throw new Error(`第 ${i + 1} 句时间戳与当前任务不匹配，无法套用该标注`);
      }
      const sp = Number(g.sp);
      return {
        s: refSegs[i].s,
        e: refSegs[i].e,
        t: refSegs[i].t,
        sp: Number.isInteger(sp) && sp >= 0 ? sp : refSegs[i].sp,
        cf: Number.isFinite(Number(g.cf)) ? Number(g.cf) : refSegs[i].cf,
        mg: Number.isFinite(Number(g.mg)) ? Number(g.mg) : refSegs[i].mg
      };
    });

    const seen = new Set();
    const speakers = [];
    rawState.speakers.forEach((sp, idx) => {
      const id = Number(sp.id);
      if (!Number.isInteger(id) || id < 0 || seen.has(id)) return;
      seen.add(id);
      const name = String(sp.name ?? '').trim() || defaultSpkName(id);
      speakers.push({
        id,
        name,
        color: typeof sp.color === 'string' && sp.color ? sp.color : COLORS[id % COLORS.length],
        named: sp.named !== undefined ? Boolean(sp.named) : name !== defaultSpkName(id)
      });
    });
    if (!speakers.length) throw new Error('说话人列表为空');

    segs.forEach((g) => {
      if (!seen.has(g.sp)) {
        seen.add(g.sp);
        speakers.push({ id: g.sp, name: defaultSpkName(g.sp), color: COLORS[g.sp % COLORS.length], named: false });
      }
    });
    speakers.sort((a, b) => a.id - b.id);
    const maxId = Math.max(...speakers.map((x) => x.id));
    const nextId = Math.max(maxId + 1, Number(rawState.nextId) || 0);
    return { segs, speakers, nextId };
  }

  // ---------- 声纹向量解码与校验 ----------
  function decodeEmb(rawEmb, expectedN) {
    if (!rawEmb || typeof rawEmb !== 'object') {
      return { ok: false, reason: '任务结果未包含 emb 声纹向量，无法使用「重新分组」和「按我的标注校准」。' };
    }
    const n = Number(rawEmb.n);
    const d = Number(rawEmb.d);
    if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(d) || d <= 0) {
      return { ok: false, reason: `声纹向量维度参数无效（n=${rawEmb.n}, d=${rawEmb.d}）。` };
    }
    if (n !== expectedN) {
      return { ok: false, reason: `声纹向量句数（${n}）与转写片段数（${expectedN}）不一致，已禁用重新分组与校准。` };
    }
    if (typeof rawEmb.data !== 'string' || !rawEmb.data) {
      return { ok: false, reason: '声纹向量 data 为空，已禁用重新分组与校准。' };
    }
    let bin;
    try {
      bin = atob(rawEmb.data);
    } catch (e) {
      return { ok: false, reason: '声纹向量 Base64 解码失败，已禁用重新分组与校准。' };
    }
    const expectedBytes = n * d;
    if (bin.length !== expectedBytes) {
      return {
        ok: false,
        reason: `声纹向量长度不匹配：期望 ${n}×${d}=${expectedBytes} 字节（int8 量化），实际 ${bin.length} 字节。已禁用重新分组与校准。`
      };
    }
    const f = new Float32Array(expectedBytes);
    for (let i = 0; i < expectedBytes; i++) {
      const v = bin.charCodeAt(i);
      f[i] = (v > 127 ? v - 256 : v) / 127;
    }
    // 按行 L2 归一化，确保点积为余弦相似度
    for (let i = 0; i < n; i++) {
      const off = i * d;
      let norm = 0;
      for (let j = 0; j < d; j++) norm += f[off + j] * f[off + j];
      norm = Math.sqrt(norm);
      if (norm > 1e-8) {
        for (let j = 0; j < d; j++) f[off + j] /= norm;
      }
    }
    return { ok: true, emb: { n, d, f } };
  }

  // ---------- 本地持久化 ----------
  function save() {
    if (!state) return;
    tl.dirty = true;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        jobId,
        savedAt: Date.now(),
        segs: state.segs,
        speakers: state.speakers,
        nextId: state.nextId
      }));
      $('saveState').textContent = '已自动保存 ' + new Date().toLocaleTimeString();
    } catch (e) {
      $('saveState').textContent = '本地保存失败，请备份 JSON';
      toast('浏览器本地存储失败，请及时导出 JSON 备份', true);
    }
  }

  function snapshot() {
    history.push(JSON.stringify(state));
    if (history.length > 25) history.shift();
    $('btnUndo').disabled = history.length === 0;
  }

  function undo() {
    if (!history.length) return toast('没有可撤销的操作');
    try {
      state = sanitizeState(JSON.parse(history.pop()), initialState.segs);
    } catch (e) {
      return toast('撤销失败：' + e.message, true);
    }
    if (activeSpk !== null && !state.speakers.some((x) => x.id === activeSpk)) activeSpk = null;
    selection.clear();
    $('btnUndo').disabled = history.length === 0;
    save();
    render();
    if ($('dlgSpeakers').open) renderSpeakerManager();
    toast('已撤销');
  }

  function spById(id) {
    return state.speakers.find((x) => x.id === id) || { id, name: defaultSpkName(id), color: '#888' };
  }

  function getSpeakerCounts() {
    const map = new Map();
    for (const g of state.segs) {
      const cur = map.get(g.sp);
      if (cur) {
        cur.d += g.e - g.s;
        cur.n++;
      } else {
        map.set(g.sp, { d: g.e - g.s, n: 1 });
      }
    }
    return map;
  }

  function countFor(id) {
    return getSpeakerCounts().get(id) || { d: 0, n: 0 };
  }

  function sortedSpeakers() {
    const counts = getSpeakerCounts();
    return state.speakers.slice().sort((a, b) => {
      const da = counts.get(a.id)?.d || 0;
      const db = counts.get(b.id)?.d || 0;
      return (db - da) || (a.id - b.id);
    });
  }

  function isUnnamed(sp) {
    const n = (sp.name || '').trim();
    return !n || (!sp.named && /^说话人\s*\d+$/.test(n));
  }

  // ---------- 片段分组与渲染 ----------
  function joinText(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (/[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b)) return a + ' ' + b;
    return a + b;
  }

  function buildGroups() {
    const groups = [];
    state.segs.forEach((g, i) => {
      const last = groups[groups.length - 1];
      if (last && last.sp === g.sp && g.s - last.e < 2.5) {
        last.idx.push(i);
        last.e = g.e;
        last.t = joinText(last.t, g.t);
        if (g.mg < MG_THR) last.lowCount++;
      } else {
        groups.push({ sp: g.sp, s: g.s, e: g.e, t: g.t, idx: [i], lowCount: g.mg < MG_THR ? 1 : 0 });
      }
    });
    return groups;
  }

  function render() {
    if (!state) return;
    renderSegments();
    renderSelbar();
    renderTimeline();
    $('btnUndo').disabled = history.length === 0;

    const duration = Number(RAW.duration) || state.segs[state.segs.length - 1].e;
    const fname = RAW.filename || RAW.meta?.filename || '';
    $('meta').textContent = `${fname ? fname + ' · ' : ''}${fmt(duration)} · ${state.segs.length} 句 · 任务 ${jobId}`;

    const mineTag = $('mineTag');
    const filtering = $('onlyMine').checked && activeSpk !== null;
    mineTag.hidden = !filtering;
    $('btnShowAll').hidden = !filtering;
    if (filtering) {
      mineTag.textContent = '当前：' + spById(activeSpk).name;
    }
  }

  function renderSegments() {
    const list = $('list');
    const q = $('search').value.trim().toLowerCase();
    const lowOnly = $('onlyLow').checked;
    const mineOnly = $('onlyMine').checked;
    const compact = $('compact').checked;
    const mine = activeSpk === null ? null : activeSpk;
    const frag = document.createDocumentFragment();
    rowBySegIdx = new Map();
    let lastSp = null;
    let shown = 0;
    let units = 0;

    const makeRow = (idx, t, e, spId, body, lowCount) => {
      const row = document.createElement('div');
      const anySel = idx.some((i) => selection.has(i));
      row.className = 'seg'
        + (anySel ? ' sel' : '')
        + (idx.includes(playingIdx) ? ' playing' : '')
        + (lowCount > 0 ? ' lowconf' : '')
        + (idx.length > 1 ? ' grp' : '');
      row.dataset.i = idx[0];
      row.dataset.idxs = idx.join(',');
      idx.forEach((i) => rowBySegIdx.set(i, row));

      const tc = el('div', 't', fmt(t));
      const pb = el('button', 'iconbtn play', '▶');
      pb.type = 'button';
      pb.title = '从该句开始播放';
      pb.onclick = (ev) => {
        ev.stopPropagation();
        playSeg(idx[0], 'all');
      };
      tc.appendChild(pb);

      const sc = el('div', 'sp');
      sc.addEventListener('click', (ev) => ev.stopPropagation());
      sc.addEventListener('mousedown', (ev) => ev.stopPropagation());
      const dot = el('span', 'dot');
      dot.style.background = spById(spId).color;
      const sel = document.createElement('select');
      sel.setAttribute('aria-label', '修改该句说话人');
      const known = state.speakers.some((sp) => sp.id === spId);
      if (!known) sel.appendChild(new Option(spById(spId).name, spId, true, true));
      state.speakers.forEach((sp) => {
        const o = new Option(sp.name, sp.id);
        if (sp.id === spId) o.selected = true;
        sel.appendChild(o);
      });
      const sepOpt = new Option('──────────', '__sep__');
      sepOpt.disabled = true;
      sel.appendChild(sepOpt);
      sel.appendChild(new Option('✎ 重命名当前说话人…', '__rename__'));
      sel.onchange = (ev) => {
        const raw = ev.target.value;
        if (raw === '__rename__' || raw === '__sep__') {
          ev.target.value = String(spId);
          if (raw === '__rename__') openSpeakerManager(spId);
          return;
        }
        const target = Number(raw);
        if (!Number.isInteger(target)) {
          ev.target.value = String(spId);
          return;
        }
        if (idx.every((i) => state.segs[i].sp === target)) return;
        snapshot();
        idx.forEach((i) => { state.segs[i].sp = target; });
        save();
        render();
      };
      sc.append(dot, sel);

      const tx = el('div', 'tx', body);
      if (lowCount > 0) {
        tx.appendChild(el('span', 'badge', idx.length > 1 ? `待确认 ${lowCount}/${idx.length}` : '待确认'));
      }
      row.append(tc, sc, tx);
      row.onclick = (ev) => onRowClick(ev, idx);
      return row;
    };

    if (compact) {
      buildGroups().forEach((gr) => {
        if (q && !gr.t.toLowerCase().includes(q)) return;
        if (lowOnly && gr.lowCount === 0) return;
        if (mineOnly && gr.sp !== mine) return;
        frag.appendChild(makeRow(gr.idx, gr.s, gr.e, gr.sp, gr.t, gr.lowCount));
        shown += gr.idx.length;
        units++;
      });
    } else {
      state.segs.forEach((g, i) => {
        if (q && !g.t.toLowerCase().includes(q)) return;
        if (lowOnly && !(g.mg < MG_THR)) return;
        if (mineOnly && g.sp !== mine) return;
        if (g.sp !== lastSp) {
          const sp = spById(g.sp);
          const bd = el('div', 'blockhd');
          const dot = el('span', 'dot');
          dot.style.background = sp.color;
          bd.append(dot, el('span', 'nm', sp.name), el('span', '', fmt(g.s)));
          frag.appendChild(bd);
          lastSp = g.sp;
        }
        frag.appendChild(makeRow([i], g.s, g.e, g.sp, g.t, g.mg < MG_THR ? 1 : 0));
        shown++;
        units++;
      });
    }

    if (!shown) {
      frag.appendChild(el('div', 'empty-tip', '没有匹配的内容，可调整搜索词或筛选条件。'));
    }
    list.replaceChildren(frag);
    $('status').textContent = compact ? `${units} 段 / ${shown} 句（共 ${state.segs.length} 句）` : `${shown} / ${state.segs.length} 句`;
  }

  function renderSelbar() {
    const bar = $('selbar');
    const n = selection.size;
    bar.classList.toggle('show', n > 0);
    $('selinfo').textContent = `已选 ${n} 句 → 指派给：`;
    const box = $('assignbtns');
    box.replaceChildren();
    if (!n) return;
    sortedSpeakers().forEach((sp, idx) => {
      const b = el('button', 'sm', `${idx < 9 ? (idx + 1) + ' ' : ''}${sp.name}`);
      b.type = 'button';
      b.style.borderColor = sp.color;
      b.onclick = () => assignSelected(sp.id);
      box.appendChild(b);
    });
  }

  // ---------- 发言时间线（甘特图） ----------
  function tlUiKey() {
    return 'meeting-speaker-timeline-ui:' + jobId;
  }

  function loadTimelineUi() {
    tl.zoom = 1;
    tl.collapsed = false;
    try {
      const raw = localStorage.getItem(tlUiKey());
      if (raw) {
        const d = JSON.parse(raw);
        if (TL && TL.ZOOM_STEPS.includes(Number(d.zoom))) tl.zoom = Number(d.zoom);
        tl.collapsed = Boolean(d.collapsed);
      }
    } catch (e) { /* ignore */ }
    applyTimelineCollapsed();
  }

  function saveTimelineUi() {
    try {
      localStorage.setItem(tlUiKey(), JSON.stringify({ zoom: tl.zoom, collapsed: tl.collapsed }));
    } catch (e) { /* ignore */ }
  }

  function applyTimelineCollapsed() {
    if (!TL) {
      $('timelinePanel').hidden = true;
      return;
    }
    $('timelinePanel').hidden = false;
    $('tlBody').hidden = tl.collapsed;
    $('tlControls').hidden = tl.collapsed;
    $('tlCaret').textContent = tl.collapsed ? '▸' : '▾';
    $('btnToggleTimeline').setAttribute('aria-expanded', String(!tl.collapsed));
    if (tl.collapsed) hideBlockTooltip();
  }

  function toggleSpeakerFilter(spId) {
    const isFiltering = $('onlyMine').checked && activeSpk === spId;
    if (isFiltering) {
      activeSpk = null;
      $('onlyMine').checked = false;
    } else {
      activeSpk = spId;
      $('onlyMine').checked = true;
    }
    render();
  }

  function toggleTimeline() {
    tl.collapsed = !tl.collapsed;
    saveTimelineUi();
    applyTimelineCollapsed();
    if (!tl.collapsed && state) {
      tl.dirty = true;
      rebuildTimeline();
    }
  }

  function getTimelineLabelWidth() {
    if (typeof getComputedStyle === 'function') {
      const v = parseFloat(getComputedStyle($('timelinePanel')).getPropertyValue('--tl-label-w'));
      if (Number.isFinite(v) && v > 0) return v;
    }
    return window.innerWidth <= 900 ? 264 : 318;
  }

  function renderTimeline() {
    if (!TL || !state || $('timelinePanel').hidden) return;
    if (tl.collapsed) {
      tl.dirty = true;
      return;
    }
    if (tl.dirty) rebuildTimeline();
    else updateTimelineSelection();
  }

  function rebuildTimeline() {
    if (!TL || !state || tl.collapsed || $('timelinePanel').hidden) return;
    tl.dirty = false;
    tl.labelWidth = getTimelineLabelWidth();

    const dur = TL.resolveDuration(RAW?.duration, state.segs);
    const sc = $('tlScroll');
    const viewportW = Math.max(120, (sc.clientWidth || 720) - tl.labelWidth);
    const trackWidth = Math.max(viewportW, Math.round(viewportW * tl.zoom));
    tl.viewportWidth = viewportW;
    tl.trackWidth = trackWidth;

    $('tlInner').style.width = (tl.labelWidth + trackWidth) + 'px';
    const ruler = $('tlRuler');
    ruler.style.width = trackWidth + 'px';
    ruler.replaceChildren();

    const pxPerSec = dur > 0 ? trackWidth / dur : 0;
    const { ticks } = TL.computeTicks(dur, pxPerSec, 88);
    ticks.forEach((tk, idx) => {
      const tick = el('div', 'tl-tick' + (idx === 0 ? ' first' : ''), tk.label);
      tick.style.left = tk.px.toFixed(2) + 'px';
      ruler.appendChild(tick);
    });

    const stats = TL.computeSpeakerStats(sortedSpeakers(), state.segs, dur);
    $('tlSummary').textContent = dur > 0
      ? `总长 ${TL.formatClock(dur)} · 有效语音 ${TL.formatClock(stats.totalSpeechSec)} · ${state.segs.length} 句`
      : '暂无时间数据';

    const rowsBox = $('tlRows');
    rowsBox.replaceChildren();
    tl.blockBySegIdx = new Map();
    tl.selectedBlocks = new Set();
    tl.playingBlock = null;

    const gridlines = el('div', 'tl-gridlines');
    ticks.forEach((tk, idx) => {
      const g = el('div', 'tl-gridline' + (idx === 0 ? ' first' : ''));
      g.style.left = tk.px.toFixed(2) + 'px';
      gridlines.appendChild(g);
    });
    rowsBox.appendChild(gridlines);

    const filtering = $('onlyMine').checked && activeSpk !== null;
    const blocksBySpeaker = TL.layoutAllTracks(state.segs, dur, trackWidth, { minWidthPx: 6 });
    stats.rows.forEach((row) => {
      const sp = spById(row.id);
      const isActive = filtering && activeSpk === row.id;
      const rowEl = el('div', 'tl-row' + (filtering && !isActive ? ' dimmed' : ''));
      rowEl.dataset.sp = row.id;

      const label = el('div', 'tl-label' + (isActive ? ' active' : ''));
      label.title = `${row.name}\n点击行内空白处${isActive ? '取消筛选' : '筛选该说话人'}\n发言 ${fmtDurShort(row.speakingSec)} · ${row.count} 句\n占整段音频 ${row.pctOfAudio.toFixed(1)}% · 占有效语音 ${row.pctOfSpeech.toFixed(1)}%`;
      const top = el('div', 'tl-label-top');
      const dot = el('span', 'dot');
      dot.style.background = sp.color;
      const nameSpan = el('span', 'tl-label-name', row.name);
      nameSpan.title = '点击修改姓名';
      nameSpan.onclick = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        startInlineRename(row.id, nameSpan, editBtn);
      };
      const cntSpan = el('span', 'tl-label-cnt', `${row.count} 句`);

      const actions = el('span', 'tl-label-actions');
      const editBtn = el('button', 'tl-icon-btn rename-btn', '✎ 改名');
      editBtn.type = 'button';
      editBtn.title = '修改说话人名称';
      editBtn.setAttribute('aria-label', `修改 ${row.name} 的名称`);
      editBtn.onclick = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        startInlineRename(row.id, nameSpan, editBtn);
      };

      const splitBtn = el('button', 'tl-icon-btn split-btn', '拆分');
      splitBtn.type = 'button';
      splitBtn.title = '拆分该说话人（自动子聚类或拆出选中片段）';
      splitBtn.onclick = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        openSplitDialog(row.id);
      };

      const moreBtn = el('button', 'tl-icon-btn', '⋯');
      moreBtn.type = 'button';
      moreBtn.title = '试听 / 合并 / 删除该说话人';
      moreBtn.setAttribute('aria-label', `${row.name} 更多操作`);
      moreBtn.onclick = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        openSpeakerMenu(row.id, moreBtn);
      };

      actions.append(editBtn, splitBtn, moreBtn);
      top.append(dot, nameSpan, cntSpan, actions);

      const bottom = el('div', 'tl-label-bottom');
      const pctText = `${row.pctOfAudio.toFixed(1)}% / ${row.pctOfSpeech.toFixed(1)}%`;
      const mini = el('span', 'tl-mini-bar');
      const fill = el('span', 'tl-mini-fill');
      fill.style.width = Math.min(100, row.pctOfAudio).toFixed(2) + '%';
      fill.style.background = sp.color;
      mini.appendChild(fill);
      bottom.append(el('span', '', fmtDurShort(row.speakingSec)), el('span', '', '· ' + pctText), mini);
      label.append(top, bottom);
      label.onclick = (e) => {
        if (e.target.closest('button,input,select')) return;
        toggleSpeakerFilter(row.id);
      };
      rowEl.appendChild(label);

      const track = el('div', 'tl-track');
      track.style.width = trackWidth + 'px';
      track.onclick = (ev) => {
        if (ev.target !== track) return;
        seekTimelineAt(ev.clientX);
      };
      const blocks = blocksBySpeaker.get(row.id) || [];
      blocks.forEach((b) => {
        const g = state.segs[b.segIndex];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tl-block' + (g.mg < MG_THR ? ' lowconf' : '');
        btn.style.left = b.left.toFixed(2) + 'px';
        btn.style.width = b.width.toFixed(2) + 'px';
        btn.style.backgroundColor = sp.color;
        btn.dataset.segIdx = b.segIndex;
        btn.setAttribute('aria-label', `${row.name} ${TL.formatPrecise(b.start)}–${TL.formatPrecise(b.end)}：${TL.summarizeText(g.t, 40)}`);
        btn.onclick = (ev) => {
          ev.stopPropagation();
          hideBlockTooltip();
          locateAndPlaySegment(b.segIndex);
        };
        btn.onmouseenter = () => showBlockTooltip(b.segIndex);
        btn.onmousemove = (ev) => moveBlockTooltip(ev);
        btn.onmouseleave = hideBlockTooltip;
        btn.onfocus = () => showBlockTooltip(b.segIndex);
        btn.onblur = hideBlockTooltip;
        track.appendChild(btn);
        tl.blockBySegIdx.set(b.segIndex, btn);
      });
      rowEl.appendChild(track);
      rowsBox.appendChild(rowEl);
    });

    updateZoomControls();
    updateTimelineSelection();
    updatePlayhead();
  }

  function updateZoomControls() {
    $('tlZoomSel').value = String(tl.zoom);
    $('btnTlZoomOut').disabled = tl.zoom <= TL.ZOOM_STEPS[0];
    $('btnTlZoomIn').disabled = tl.zoom >= TL.ZOOM_STEPS[TL.ZOOM_STEPS.length - 1];
  }

  function updateTimelineSelection() {
    if (!TL || !state) return;
    tl.selectedBlocks.forEach((btn) => btn.classList.remove('selected'));
    tl.selectedBlocks = new Set();
    selection.forEach((i) => {
      const btn = tl.blockBySegIdx.get(i);
      if (btn) {
        btn.classList.add('selected');
        tl.selectedBlocks.add(btn);
      }
    });

    if (tl.playingBlock) {
      tl.playingBlock.classList.remove('playing');
      tl.playingBlock = null;
    }
    if (playingIdx >= 0) {
      const btn = tl.blockBySegIdx.get(playingIdx);
      if (btn) {
        btn.classList.add('playing');
        tl.playingBlock = btn;
      }
    }

    const filtering = $('onlyMine').checked && activeSpk !== null;
    Array.from($('tlRows').children).forEach((rowEl) => {
      if (!rowEl.dataset || rowEl.dataset.sp === undefined) return;
      const id = Number(rowEl.dataset.sp);
      const isActive = filtering && activeSpk === id;
      rowEl.classList.toggle('dimmed', filtering && !isActive);
      const label = rowEl.children[0];
      if (label && label.classList) label.classList.toggle('active', isActive);
    });
  }

  function updatePlayhead() {
    if (!TL || !state || tl.collapsed || !tl.trackWidth) return;
    const dur = TL.resolveDuration(RAW?.duration, state.segs);
    if (dur <= 0) {
      $('tlPlayhead').hidden = true;
      return;
    }
    const t = TL.clamp(audio.currentTime || 0, 0, dur);
    const px = (t / dur) * tl.trackWidth;
    const head = $('tlPlayhead');
    head.hidden = false;
    head.style.transform = `translateX(${px.toFixed(2)}px)`;

    if (!audio.paused) {
      const sc = $('tlScroll');
      const absPx = tl.labelWidth + px;
      const viewLeft = sc.scrollLeft + tl.labelWidth;
      const viewRight = sc.scrollLeft + sc.clientWidth;
      if (absPx < viewLeft + 8 || absPx > viewRight - 24) {
        sc.scrollLeft = Math.max(0, absPx - tl.labelWidth - 40);
      }
    }
  }

  function ensureBlockVisible(segIdx) {
    const btn = tl.blockBySegIdx.get(segIdx);
    if (!btn || tl.collapsed) return;
    const sc = $('tlScroll');
    const blockLeft = parseFloat(btn.style.left) || 0;
    const blockRight = blockLeft + (parseFloat(btn.style.width) || 6);
    const viewLeft = sc.scrollLeft;
    const viewRight = sc.scrollLeft + tl.viewportWidth;
    if (blockLeft < viewLeft + 12 || blockRight > viewRight - 12) {
      sc.scrollLeft = Math.max(0, blockLeft - tl.viewportWidth / 2);
    }
  }

  function locateAndPlaySegment(segIdx) {
    if (!state || segIdx < 0 || segIdx >= state.segs.length) return;
    const g = state.segs[segIdx];
    if ($('onlyMine').checked && activeSpk !== g.sp) {
      $('onlyMine').checked = false;
      activeSpk = null;
    }
    if ($('onlyLow').checked && !(g.mg < MG_THR)) {
      $('onlyLow').checked = false;
    }
    const q = $('search').value.trim().toLowerCase();
    if (q && !g.t.toLowerCase().includes(q)) {
      $('search').value = '';
    }
    selection.clear();
    selection.add(segIdx);
    lastSel = segIdx;
    render();
    playSeg(segIdx, 'all');
    ensureBlockVisible(segIdx);
  }

  function setTimelineZoom(nextZoom, anchorClientX) {
    if (!TL || !TL.ZOOM_STEPS.includes(nextZoom) || nextZoom === tl.zoom) return;
    const sc = $('tlScroll');
    const vw = tl.viewportWidth;
    const oldTw = tl.trackWidth;
    const newTw = Math.max(vw, Math.round(vw * nextZoom));
    let anchorX;
    if (Number.isFinite(anchorClientX) && sc && typeof sc.getBoundingClientRect === 'function') {
      anchorX = anchorClientX - sc.getBoundingClientRect().left - tl.labelWidth;
    }
    const nextSl = oldTw > 0
      ? TL.zoomScrollLeft({ scrollLeft: sc.scrollLeft, viewportWidth: vw, oldTrackWidth: oldTw, newTrackWidth: newTw, anchorX })
      : 0;
    tl.zoom = nextZoom;
    saveTimelineUi();
    if (tl.collapsed) {
      tl.dirty = true;
      updateZoomControls();
      return;
    }
    rebuildTimeline();
    sc.scrollLeft = nextSl;
    updatePlayhead();
  }

  function seekTimelineAt(clientX) {
    if (!TL || !state || !tl.trackWidth) return;
    const track = $('tlRows').querySelector('.tl-track');
    if (!track || typeof track.getBoundingClientRect !== 'function') return;
    const rect = track.getBoundingClientRect();
    const dur = TL.resolveDuration(RAW?.duration, state.segs);
    const t = TL.clamp(((clientX - rect.left) / tl.trackWidth) * dur, 0, dur);
    stopAt = null;
    playChain = 'all';
    try { audio.currentTime = t; } catch (e) { /* ignore */ }
    updatePlayhead();
  }

  function showBlockTooltip(segIdx) {
    if (!TL || !state || tl.collapsed) return;
    const g = state.segs[segIdx];
    const btn = tl.blockBySegIdx.get(segIdx);
    if (!g || !btn || typeof btn.getBoundingClientRect !== 'function') return;
    const sp = spById(g.sp);
    const tip = $('tlTooltip');
    tip.replaceChildren();
    tip.appendChild(el('div', 'tl-tip-head', `${sp.name} · ${TL.formatPrecise(g.s)} – ${TL.formatPrecise(g.e)}（${(g.e - g.s).toFixed(2)} 秒）`));
    tip.appendChild(el('div', 'tl-tip-text', TL.summarizeText(g.t, 80) || '（空文本）'));
    tip.hidden = false;

    const rect = btn.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
    let top = rect.top - tipRect.height - 8;
    if (top < 8) top = rect.bottom + 8;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function moveBlockTooltip() { /* 位置跟随色块中心，无需随鼠标移动重排 */ }

  function hideBlockTooltip() {
    $('tlTooltip').hidden = true;
  }

  // ---------- 行内改名、说话人管理对话框、菜单与拆分 ----------
  function renameSpeaker(spId, typedName) {
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp) return false;
    const typed = String(typedName ?? '').trim();
    const val = typed || defaultSpkName(sp.id);
    if (val === sp.name) return false;
    snapshot();
    sp.name = val;
    sp.named = Boolean(typed);
    save();
    render();
    return true;
  }

  function addSpeaker(inManager = false) {
    snapshot();
    const id = state.nextId++;
    state.speakers.push({ id, name: defaultSpkName(id), color: speakerColor(id), named: false });
    save();
    render();
    toast('已新增说话人，请在「说话人管理 / 改名」或时间线「✎ 改名」中命名');
    if (inManager) renderSpeakerManager(id);
    return id;
  }

  function renderSpeakerManager(focusSpkId = null) {
    const box = $('spkMgrList');
    const counts = getSpeakerCounts();
    box.replaceChildren();
    sortedSpeakers().forEach((sp) => {
      const c = counts.get(sp.id) || { d: 0, n: 0 };
      const row = el('div', 'spk-mgr-row');
      row.dataset.sp = sp.id;

      const dot = el('span', 'dot');
      dot.style.background = sp.color;

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'spk-mgr-name';
      input.value = sp.name;
      input.dataset.spInput = String(sp.id);
      input.setAttribute('aria-label', `说话人 ${sp.id + 1} 姓名`);
      let editDone = false;
      const commitInput = () => {
        if (editDone) return;
        editDone = true;
        if (renameSpeaker(sp.id, input.value)) {
          input.value = sp.name;
          toast(`已改名为「${sp.name}」`);
        } else {
          input.value = sp.name;
        }
      };
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') {
          ev.preventDefault();
          commitInput();
          input.blur();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          editDone = true;
          input.value = sp.name;
          input.blur();
        }
      });
      input.addEventListener('blur', commitInput);

      const stats = el('span', 'spk-mgr-stats', `${c.n} 句 · ${fmtDurShort(c.d)}`);

      const playBtn = el('button', 'sm', '▶ 试听');
      playBtn.type = 'button';
      playBtn.disabled = c.n === 0;
      playBtn.title = '播放该说话人的当前或下一片段';
      playBtn.onclick = () => playSpeakerNext(sp.id);

      const splitBtn = el('button', 'sm', '拆分');
      splitBtn.type = 'button';
      splitBtn.title = '拆分该说话人';
      splitBtn.onclick = () => {
        $('dlgSpeakers').close();
        openSplitDialog(sp.id);
      };

      const mergeSel = document.createElement('select');
      mergeSel.className = 'spk-mgr-merge';
      mergeSel.setAttribute('aria-label', `合并 ${sp.name} 到其他说话人`);
      mergeSel.appendChild(new Option('合并到…', ''));
      state.speakers.filter((x) => x.id !== sp.id).forEach((x) => {
        mergeSel.appendChild(new Option(x.name, x.id));
      });
      mergeSel.onchange = (ev) => {
        const raw = ev.target.value;
        if (raw === '') return;
        mergeSpeaker(sp.id, Number(raw));
        if ($('dlgSpeakers').open) renderSpeakerManager();
      };

      const delBtn = el('button', 'sm spk-mgr-danger', '删除');
      delBtn.type = 'button';
      delBtn.disabled = state.speakers.length <= 1;
      delBtn.title = '删除该说话人，其片段转给其他说话人';
      delBtn.onclick = () => {
        deleteSpeaker(sp.id);
        if ($('dlgSpeakers').open) renderSpeakerManager();
      };

      row.append(dot, input, stats, playBtn, splitBtn, mergeSel, delBtn);
      box.appendChild(row);
    });

    if (focusSpkId !== null && focusSpkId !== undefined) {
      const target = box.querySelector(`[data-sp-input="${focusSpkId}"]`);
      if (target) {
        target.scrollIntoView({ block: 'nearest' });
        target.focus();
        target.select();
      }
    }
  }

  function openSpeakerManager(focusSpkId = null) {
    if (!state) return;
    closeSpeakerMenu();
    renderSpeakerManager();
    if (!$('dlgSpeakers').open) $('dlgSpeakers').showModal();
    if (focusSpkId !== null && focusSpkId !== undefined) {
      requestAnimationFrame(() => {
        const target = $('spkMgrList').querySelector(`[data-sp-input="${focusSpkId}"]`);
        if (target) {
          target.scrollIntoView({ block: 'nearest' });
          target.focus();
          target.select();
        }
      });
    }
  }

  function startInlineRename(spId, nameSpan, editBtn) {
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp || !nameSpan || !nameSpan.parentNode) return;
    closeSpeakerMenu();
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tl-rename-input';
    input.value = sp.name;
    input.setAttribute('aria-label', '修改说话人名称');
    let finished = false;

    const restore = () => {
      if (input.parentNode) input.replaceWith(nameSpan);
      editBtn?.removeAttribute('hidden');
    };
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      if (!commit) {
        restore();
        return;
      }
      if (!renameSpeaker(sp.id, input.value)) {
        restore();
        return;
      }
      toast(`已改名为「${sp.name}」`);
    };

    input.addEventListener('click', (ev) => ev.stopPropagation());
    input.addEventListener('mousedown', (ev) => ev.stopPropagation());
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    nameSpan.replaceWith(input);
    editBtn?.setAttribute('hidden', '');
    input.focus();
    input.select();
  }

  function closeSpeakerMenu() {
    if (speakerMenuEl) {
      speakerMenuEl.remove();
      speakerMenuEl = null;
    }
    document.removeEventListener('pointerdown', onDocPointerDown, true);
  }

  function onDocPointerDown(ev) {
    if (speakerMenuEl && !speakerMenuEl.contains(ev.target)) closeSpeakerMenu();
  }

  function openSpeakerMenu(spId, anchorBtn) {
    if (speakerMenuEl) {
      const same = speakerMenuEl.dataset.sp === String(spId);
      closeSpeakerMenu();
      if (same) return;
    }
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp || !anchorBtn) return;
    hideBlockTooltip();

    const menu = el('div', 'tl-menu');
    menu.dataset.sp = String(spId);
    menu.setAttribute('role', 'menu');
    menu.appendChild(el('div', 'tl-menu-title', sp.name));

    const playItem = el('button', 'tl-menu-item', '▶ 播放当前/下一句');
    playItem.type = 'button';
    playItem.disabled = !state.segs.some((g) => g.sp === spId);
    playItem.onclick = () => {
      closeSpeakerMenu();
      playSpeakerNext(spId);
    };
    menu.appendChild(playItem);

    const others = state.speakers.filter((x) => x.id !== spId);
    if (others.length) {
      const mergeWrap = el('div', 'tl-menu-item');
      mergeWrap.style.cursor = 'default';
      const mergeSel = document.createElement('select');
      mergeSel.style.cssText = 'flex:1;background:#10131a;border:1px solid #2a2f3a;border-radius:5px;padding:2px 4px;font-size:12px;';
      mergeSel.setAttribute('aria-label', '合并到其他说话人');
      mergeSel.appendChild(new Option('合并到…', ''));
      others.forEach((x) => mergeSel.appendChild(new Option(x.name, x.id)));
      mergeSel.onchange = (e) => {
        const raw = e.target.value;
        if (raw === '') return;
        closeSpeakerMenu();
        mergeSpeaker(spId, Number(raw));
      };
      mergeWrap.appendChild(mergeSel);
      menu.appendChild(mergeWrap);
    }

    const delItem = el('button', 'tl-menu-item danger', '删除此人（片段转给他人）');
    delItem.type = 'button';
    delItem.disabled = state.speakers.length <= 1;
    delItem.onclick = () => {
      closeSpeakerMenu();
      deleteSpeaker(spId);
    };
    menu.appendChild(delItem);

    document.body.appendChild(menu);
    const rect = anchorBtn.getBoundingClientRect();
    const mw = menu.offsetWidth || 200;
    const mh = menu.offsetHeight || 120;
    let left = Math.min(window.innerWidth - mw - 8, Math.max(8, rect.right - mw));
    let top = rect.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    speakerMenuEl = menu;
    setTimeout(() => document.addEventListener('pointerdown', onDocPointerDown, true), 0);
  }

  function openSplitDialog(spId) {
    if (!state) return;
    closeSpeakerMenu();
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp) return;
    splitTargetSpk = spId;
    const c = countFor(spId);
    $('dlgSplitTitle').textContent = `拆分「${sp.name}」`;
    $('dlgSplitSub').textContent = `当前共 ${c.n} 句 · 发言 ${fmtDurShort(c.d)}。拆分不影响其他说话人。`;

    const statusBox = $('dlgSplitStatus');
    statusBox.hidden = true;
    statusBox.textContent = '';

    const embOk = Boolean(SO && embInfo.ok);
    $('btnSplitAuto2').disabled = !embOk || c.n < 2;
    $('btnSplitAuto3').disabled = !embOk || c.n < 3;
    $('btnSplitAuto4').disabled = !embOk || c.n < 4;
    $('btnSplitSensConservative').disabled = !embOk || c.n < 6;
    $('btnSplitSensStandard').disabled = !embOk || c.n < 6;
    $('btnSplitSensSensitive').disabled = !embOk || c.n < 6;
    const hint = $('dlgSplitEmbHint');
    if (!embOk) {
      hint.textContent = embInfo.reason || '声纹向量不可用，无法自动拆分。';
      hint.classList.add('warn');
    } else if (c.n < 6) {
      hint.textContent = `该说话人仅 ${c.n} 句，样本较少（阈值拆分至少需 6 句）；可尝试手动拆成 2 人或选中拆出。`;
      hint.classList.remove('warn');
    } else {
      hint.textContent = '强制聚为指定人数（不检查质心余弦阈值）；发言时长最大的子簇保留原名，其余生成新说话人。';
      hint.classList.remove('warn');
    }

    const selOfSpk = Array.from(selection).filter((i) => state.segs[i] && state.segs[i].sp === spId);
    const btnSel = $('btnSplitSelectedFromSpk');
    btnSel.textContent = selOfSpk.length
      ? `将选中的 ${selOfSpk.length} 句拆为新说话人`
      : '将选中片段拆出（当前未选中该人的片段）';
    btnSel.disabled = !selOfSpk.length || selOfSpk.length >= c.n;
    $('dlgSplit').showModal();
  }

  function autoSplitSpeaker(spId, K) {
    if (!SO || !embInfo.ok) return toast(embInfo?.reason || '声纹向量不可用', true);
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp) return;
    const idxs = [];
    state.segs.forEach((g, i) => { if (g.sp === spId) idxs.push(i); });
    if (idxs.length < K) return toast(`「${sp.name}」只有 ${idxs.length} 句，无法拆成 ${K} 人`, true);

    let plan;
    try {
      const cr = SO.sphericalKMeans({ f: embInfo.emb.f, d: embInfo.emb.d, indices: idxs, K, seed: 20261215 + spId });
      plan = SO.planSubclusterSplit({
        clusterResult: cr,
        segments: state.segs,
        sourceSpeakerId: spId,
        nextId: state.nextId,
        defaultName: defaultSpkName,
        colorFor: speakerColor
      });
    } catch (e) {
      return toast('自动拆分失败：' + e.message, true);
    }
    if (!plan.ok) return toast('自动拆分失败：' + plan.reason, true);

    $('dlgSplit').close();
    snapshot();
    state.speakers.push(...plan.newSpeakers);
    state.nextId = plan.nextId;
    plan.assignments.forEach((a) => {
      const g = state.segs[a.segIndex];
      g.sp = a.sp;
      g.cf = a.cf;
      g.mg = a.mg;
    });
    selection.clear();
    save();
    render();
    toast(`已将「${sp.name}」拆为 ${plan.clusterCount} 位说话人（${plan.sizes.join(' / ')} 句），可撤销`);
  }

  function autoSplitSpeakerByThreshold(spId, profile) {
    if (!SO || !embInfo.ok) return toast(embInfo?.reason || '声纹向量不可用', true);
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp) return;
    const idxs = [];
    state.segs.forEach((g, i) => { if (g.sp === spId) idxs.push(i); });

    const profLabel = SO.SPLIT_PROFILES[profile]?.label || profile;
    let res;
    try {
      res = SO.autoSplitClusters({ f: embInfo.emb.f, d: embInfo.emb.d }, idxs, {
        segments: state.segs,
        profile,
        minSize: 3,
        minDuration: 5,
        minSilhouette: 0.03,
        maxK: 8,
        seed: 20261215 + spId
      });
    } catch (e) {
      return toast('自动拆分失败：' + e.message, true);
    }

    const statusBox = $('dlgSplitStatus');
    if (!res.ok) {
      const tip = profile === 'sensitive'
        ? '已是最高敏感档，可改用手动指定人数或选中拆出。'
        : '可尝试更敏感的档位，或改用手动指定人数 / 选中拆出。';
      statusBox.textContent = `${res.reason}。${tip}`;
      statusBox.hidden = false;
      toast(res.reason, true);
      return;
    }

    const plan = SO.planSubclusterSplit({
      clusterResult: res,
      segments: state.segs,
      sourceSpeakerId: spId,
      nextId: state.nextId,
      defaultName: defaultSpkName,
      colorFor: speakerColor
    });
    if (!plan.ok) {
      statusBox.textContent = plan.reason;
      statusBox.hidden = false;
      return toast(plan.reason, true);
    }

    $('dlgSplit').close();
    snapshot();
    state.speakers.push(...plan.newSpeakers);
    state.nextId = plan.nextId;
    plan.assignments.forEach((a) => {
      const g = state.segs[a.segIndex];
      g.sp = a.sp;
      g.cf = a.cf;
      g.mg = a.mg;
    });
    selection.clear();
    save();
    render();
    const cosText = res.minInterCos !== null ? res.minInterCos.toFixed(2) : '—';
    toast(`已将「${sp.name}」按${profLabel}档拆为 ${plan.clusterCount} 人（${plan.sizes.join(' / ')} 句，最低质心余弦 ${cosText}）`);
  }

  function applyExtractPlan(plan, sourceLabel) {
    if (!plan.ok) return toast(plan.reason, true);
    snapshot();
    state.speakers.push(plan.newSpeaker);
    state.nextId = plan.nextId;
    plan.segIndices.forEach((i) => { state.segs[i].sp = plan.newSpeaker.id; });
    selection.clear();
    save();
    render();
    toast(`已将 ${plan.segIndices.length} 句从「${sourceLabel}」拆为「${plan.newSpeaker.name}」`);
  }

  function extractSelectedFromSpeaker(spId) {
    if (!SO) return;
    const sp = state.speakers.find((x) => x.id === spId);
    if (!sp) return;
    const plan = SO.planExtractSegments({
      segments: state.segs,
      selectedIndices: Array.from(selection),
      sourceSpeakerId: spId,
      nextId: state.nextId,
      defaultName: defaultSpkName,
      colorFor: speakerColor
    });
    if (!plan.ok) return toast(plan.reason, true);
    $('dlgSplit').close();
    applyExtractPlan(plan, sp.name);
  }

  function splitSelectionToNewSpeaker() {
    if (!SO || !state) return;
    if (!selection.size) return toast('请先选择要拆出的片段');
    const plan = SO.planExtractSegments({
      segments: state.segs,
      selectedIndices: Array.from(selection),
      sourceSpeakerId: null,
      nextId: state.nextId,
      defaultName: defaultSpkName,
      colorFor: speakerColor
    });
    applyExtractPlan(plan, '当前选区');
  }

  // ---------- 选择、批量指派、合并与删除 ----------
  function onRowClick(ev, idx) {
    if (ev.target.closest('select,button,input,a')) return;
    const i = idx[0];
    if (ev.shiftKey && lastSel !== null) {
      ev.preventDefault();
      if (!ev.metaKey && !ev.ctrlKey) selection.clear();
      const a = Math.min(lastSel, i);
      const b = Math.max(lastSel, Math.max(...idx));
      for (let k = a; k <= b; k++) selection.add(k);
      idx.forEach((k) => selection.add(k));
    } else if (ev.metaKey || ev.ctrlKey) {
      const on = !idx.every((k) => selection.has(k));
      idx.forEach((k) => (on ? selection.add(k) : selection.delete(k)));
      lastSel = i;
    } else {
      selection.clear();
      idx.forEach((k) => selection.add(k));
      lastSel = i;
    }
    render();
  }

  function assignSelected(spId) {
    if (!selection.size) return;
    const sp = spById(spId);
    snapshot();
    selection.forEach((i) => { state.segs[i].sp = spId; });
    save();
    render();
    toast(`已将 ${selection.size} 句指派给「${sp.name}」`);
  }

  function mergeSelectedSpeakers() {
    if (!selection.size) return;
    const ids = [];
    [...selection].sort((a, b) => a - b).forEach((i) => {
      const sp = state.segs[i].sp;
      if (!ids.includes(sp)) ids.push(sp);
    });
    if (ids.length < 2) return toast('所选内容只涉及一位说话人');
    const target = ids[0];
    const targetName = spById(target).name;
    if (!confirm(`将把所选片段涉及的 ${ids.length} 位说话人全部合并为「${targetName}」，这些说话人的所有片段都会归入该人（可撤销）。继续？`)) return;
    snapshot();
    ids.slice(1).forEach((id) => {
      state.segs.forEach((g) => { if (g.sp === id) g.sp = target; });
    });
    state.speakers = state.speakers.filter((x) => !ids.slice(1).includes(x.id));
    if (activeSpk !== null && ids.slice(1).includes(activeSpk)) activeSpk = target;
    selection.clear();
    save();
    render();
    toast('已合并说话人');
  }

  function mergeSpeaker(from, to) {
    if (from === to) return;
    const fromSp = state.speakers.find((x) => x.id === from);
    const toSp = state.speakers.find((x) => x.id === to);
    if (!fromSp || !toSp) return;
    const c = countFor(from);
    if (c.n > 0 && !confirm(`将「${fromSp.name}」的 ${c.n} 句全部合并到「${toSp.name}」，并删除「${fromSp.name}」（可撤销）。继续？`)) return;
    snapshot();
    state.segs.forEach((g) => { if (g.sp === from) g.sp = to; });
    state.speakers = state.speakers.filter((x) => x.id !== from);
    if (activeSpk === from) activeSpk = to;
    selection.clear();
    save();
    render();
    toast(`已合并到「${toSp.name}」`);
  }

  function deleteSpeaker(id) {
    if (state.speakers.length <= 1) return toast('至少保留一位说话人');
    const sp = state.speakers.find((x) => x.id === id);
    if (!sp) return;
    const counts = getSpeakerCounts();
    const others = state.speakers.filter((x) => x.id !== id);
    const target = others.slice().sort((a, b) => (counts.get(b.id)?.d || 0) - (counts.get(a.id)?.d || 0))[0];
    const c = counts.get(id) || { d: 0, n: 0 };
    const tip = c.n > 0
      ? `删除「${sp.name}」后，其 ${c.n} 句将转给「${target.name}」（可撤销）。继续？`
      : `确定删除「${sp.name}」？（可撤销）`;
    if (!confirm(tip)) return;
    snapshot();
    state.segs.forEach((g) => { if (g.sp === id) g.sp = target.id; });
    state.speakers = state.speakers.filter((x) => x.id !== id);
    if (activeSpk === id) activeSpk = target.id;
    selection.clear();
    save();
    render();
    toast('已删除说话人');
  }

  // ---------- 重新分组与按标注校准 ----------
  function kmeans(K) {
    if (!embInfo.ok) throw new Error(embInfo.reason);
    if (!SO) throw new Error('聚类模块未加载');
    return SO.sphericalKMeans({ f: embInfo.emb.f, d: embInfo.emb.d, indices: null, K, seed: 20261207 });
  }

  function ensureSpeakers(K) {
    const out = [];
    for (let i = 0; i < K; i++) {
      const ex = state.speakers.find((x) => x.id === i);
      out.push(ex || { id: i, name: defaultSpkName(i), color: speakerColor(i), named: false });
    }
    state.speakers = out;
    state.nextId = Math.max(state.nextId || 0, K);
  }

  function applyClusters(res) {
    const { labels, sims, K } = res;
    const durBy = new Float64Array(K);
    for (let i = 0; i < labels.length; i++) durBy[labels[i]] += state.segs[i].e - state.segs[i].s;
    const order = [...Array(K).keys()].sort((a, b) => durBy[b] - durBy[a]);
    const remap = {};
    order.forEach((c, n) => { remap[c] = n; });
    ensureSpeakers(K);
    for (let i = 0; i < state.segs.length; i++) {
      const c = labels[i];
      let best = -Infinity;
      let second = -Infinity;
      for (let k = 0; k < K; k++) {
        const v = sims[i * K + k];
        if (v > best) { second = best; best = v; } else if (v > second) { second = v; }
      }
      state.segs[i].sp = remap[c];
      state.segs[i].cf = best;
      state.segs[i].mg = K > 1 ? best - second : 1;
    }
    if (activeSpk !== null && activeSpk >= K) activeSpk = null;
    selection.clear();
    save();
    render();
  }

  function recluster() {
    if (!embInfo.ok) return toast(embInfo.reason, true);
    if (!SO) return toast('聚类模块未加载', true);
    const rawVal = $('kSel').value;

    if (rawVal.startsWith('auto:')) {
      const profile = rawVal.slice(5);
      const prof = SO.SPLIT_PROFILES[profile];
      if (!prof) return toast('未知的自动拆分档位', true);
      if (!confirm(`将按「自动·${prof.label}」（子簇质心余弦 < ${prof.splitCosThr.toFixed(2)}，每簇 ≥3 句 / 15 秒）对全部片段自顶向下拆分，当前的手动归属修改会被覆盖（可撤销）。继续？`)) return;
      try {
        const res = SO.autoSplitClusters({ f: embInfo.emb.f, d: embInfo.emb.d }, null, {
          segments: state.segs,
          profile,
          minSize: 3,
          minDuration: 15,
          minSilhouette: 0.03,
          maxK: 12
        });
        if (!res.ok) {
          toast('全局自动拆分未执行：' + res.reason, true);
          return;
        }
        snapshot();
        applyClusters({ labels: res.labels, sims: res.sims, K: res.k });
        const cosText = res.minInterCos !== null ? res.minInterCos.toFixed(2) : '—';
        toast(`已按自动·${prof.label}拆出 ${res.k} 人 · 最低子簇质心余弦 ${cosText}`);
      } catch (e) {
        toast('自动拆分失败：' + e.message, true);
      }
      return;
    }

    const K = Number(rawVal);
    if (!confirm(`将按声纹重新分成 ${K} 位说话人，当前的手动归属修改会被覆盖（可撤销）。继续？`)) return;
    try {
      const res = kmeans(K);
      snapshot();
      applyClusters(res);
      toast(`已重新分成 ${K} 人`);
    } catch (e) {
      toast('重新分组失败：' + e.message, true);
    }
  }

  function recalibrate() {
    if (!embInfo.ok) return toast(embInfo.reason, true);
    const { d, f } = embInfo.emb;
    const ids = state.speakers.map((x) => x.id);
    const cents = {};
    const cnt = {};
    ids.forEach((id) => { cents[id] = new Float64Array(d); cnt[id] = 0; });
    state.segs.forEach((g, i) => {
      if (!(g.sp in cents)) return;
      const off = i * d;
      for (let j = 0; j < d; j++) cents[g.sp][j] += f[off + j];
      cnt[g.sp]++;
    });
    const list = ids.filter((id) => cnt[id] > 0);
    if (list.length < 2) return toast('至少需要两位拥有片段的说话人才能校准');
    list.forEach((id) => {
      let nrm = 0;
      for (let j = 0; j < d; j++) nrm += cents[id][j] ** 2;
      nrm = Math.sqrt(nrm) || 1;
      for (let j = 0; j < d; j++) cents[id][j] /= nrm;
    });
    if (!confirm('将按你已标注的各说话人声纹质心，把全部句子重新分配给最接近的人（不推断真实姓名，可撤销）。继续？')) return;

    snapshot();
    let changed = 0;
    state.segs.forEach((g, i) => {
      const off = i * d;
      let best = list[0];
      let bv = -Infinity;
      let second = -Infinity;
      list.forEach((id) => {
        let dot = 0;
        for (let j = 0; j < d; j++) dot += f[off + j] * cents[id][j];
        if (dot > bv) { second = bv; bv = dot; best = id; } else if (dot > second) { second = dot; }
      });
      if (g.sp !== best) changed++;
      g.sp = best;
      g.cf = bv;
      g.mg = bv - second;
    });
    selection.clear();
    save();
    render();
    toast(`已按标注校准，调整 ${changed} 句`);
  }

  // ---------- 音频播放 ----------
  function resolveAudioUrl(url) {
    const fallback = 'media/' + encodeURIComponent(jobId);
    if (!url || typeof url !== 'string') return fallback;
    const trimmed = url.trim();
    if (/^(https?:|blob:|data:)/i.test(trimmed)) return trimmed;
    // 兼容旧结果中以 /media/ 开头的值：转为相对路径，交给 <base> 在当前挂载点下解析
    if (trimmed.startsWith('/media/')) return trimmed.slice(1);
    if (trimmed.startsWith('/')) return trimmed;
    return trimmed.replace(/^\.\//, '');
  }

  function showAudioWarn(msg, isError) {
    const box = $('audioWarn');
    box.textContent = msg;
    box.classList.toggle('error', Boolean(isError));
    box.hidden = false;
  }

  function clearAudioWarn() {
    $('audioWarn').hidden = true;
  }

  function markAudioReady() {
    audioReady = true;
    $('audioState').textContent = '音频就绪 ' + fmt(audio.duration || RAW.duration);
    $('audioState').style.color = '';
    clearAudioWarn();
  }

  function seekAndPlay(time) {
    const apply = () => {
      try { audio.currentTime = time; } catch (e) { /* ignore seek error */ }
    };
    if (audio.readyState >= 1) {
      apply();
      tryPlay();
    } else {
      audio.addEventListener('loadedmetadata', () => {
        apply();
        tryPlay();
      }, { once: true });
      audio.load();
    }
  }

  function tryPlay() {
    const p = audio.play();
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === 'NotAllowedError') {
          toast('浏览器拦截了自动播放，请再点一次');
        } else if (err && err.name === 'NotSupportedError') {
          showAudioWarn('浏览器无法解码该音频格式，可点击底部「选择音频…」手动加载本机转换后的 mp3 / m4a / wav 文件。', true);
        } else if (err && err.name !== 'AbortError') {
          toast('播放失败：' + (err && err.message ? err.message : err.name), true);
        }
      });
    }
  }

  function playSeg(i, chain) {
    if (!state || i < 0 || i >= state.segs.length) return;
    const g = state.segs[i];
    playingIdx = i;
    lastPlayedIdx = i;
    playChain = chain || 'all';
    stopAt = g.e;
    highlight(i, true);
    seekAndPlay(Math.max(0, g.s - 0.15));
  }

  function findNextForSpeaker(i) {
    if (i < 0 || i >= state.segs.length) return -1;
    const sp = state.segs[i].sp;
    for (let k = i + 1; k < state.segs.length; k++) {
      if (state.segs[k].sp === sp) return k;
    }
    return -1;
  }

  function playSpeakerNext(spId) {
    const idxs = [];
    state.segs.forEach((g, i) => { if (g.sp === spId) idxs.push(i); });
    if (!idxs.length) return toast('该说话人暂无片段');

    // 正在播放该说话人的片段时，点击跳到下一片段；否则播放当前选中或首个片段
    if (!audio.paused && playingIdx >= 0 && state.segs[playingIdx] && state.segs[playingIdx].sp === spId) {
      const nx = findNextForSpeaker(playingIdx);
      if (nx >= 0) {
        playSeg(nx, 'speaker');
      } else {
        toast('已是该说话人最后一句，从头重播');
        playSeg(idxs[0], 'speaker');
      }
      return;
    }
    const anchor = playingIdx >= 0 ? playingIdx : lastPlayedIdx;
    if (anchor >= 0 && state.segs[anchor] && state.segs[anchor].sp === spId) {
      playSeg(anchor, 'speaker');
      return;
    }
    if (lastSel !== null && state.segs[lastSel] && state.segs[lastSel].sp === spId) {
      playSeg(lastSel, 'speaker');
      return;
    }
    playSeg(idxs[0], 'speaker');
  }

  function scrollRowIntoView(row, center) {
    const list = $('list');
    const lr = list.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (center) {
      list.scrollTop += (rr.top - lr.top) - (lr.height / 2) + (rr.height / 2);
    } else if (rr.top < lr.top + 6 || rr.bottom > lr.bottom - 6) {
      list.scrollTop += rr.top < lr.top ? (rr.top - lr.top - 12) : (rr.bottom - lr.bottom + 12);
    }
  }

  function highlight(i, forceScroll) {
    document.querySelectorAll('.seg.playing').forEach((node) => node.classList.remove('playing'));
    const row = rowBySegIdx.get(i);
    if (row) {
      row.classList.add('playing');
      scrollRowIntoView(row, Boolean(forceScroll));
    }
    updateTimelineSelection();
  }

  function onTimeUpdate() {
    const t = audio.currentTime;
    const dur = audio.duration || RAW.duration || 0;
    $('clock').textContent = fmt(t);
    $('seek').value = t;
    $('now').textContent = fmt(t) + ' / ' + fmt(dur);
    updatePlayhead();

    if (stopAt !== null && t >= stopAt) {
      if ($('autoNext').checked) {
        if (playChain === 'speaker') {
          const nx = findNextForSpeaker(playingIdx);
          if (nx >= 0) {
            playSeg(nx, 'speaker');
            return;
          }
        } else if (playingIdx >= 0 && playingIdx + 1 < state.segs.length) {
          const nx = playingIdx + 1;
          const gap = state.segs[nx].s - state.segs[playingIdx].e;
          if (gap <= 0.5 && !audio.paused) {
            playingIdx = nx;
            lastPlayedIdx = nx;
            stopAt = state.segs[nx].e;
            highlight(nx, false);
            return;
          }
          playSeg(nx, 'all');
          return;
        }
      }
      stopAt = null;
      audio.pause();
      playingIdx = -1;
      render();
      return;
    }

    if (stopAt === null && !audio.paused) {
      const idx = state.segs.findIndex((g) => t >= g.s && t < g.e);
      if (idx !== playingIdx) {
        playingIdx = idx;
        if (idx >= 0) {
          lastPlayedIdx = idx;
          highlight(idx, false);
        }
      }
    }
  }

  // ---------- 导入与导出 ----------
  function buildText(kind) {
    const nameOf = (id) => spById(id).name;
    const duration = Number(RAW.duration) || state.segs[state.segs.length - 1].e;
    const baseName = sanitizeFilename(RAW.filename || RAW.meta?.filename || '会议纪要');

    if (kind === 'srt') {
      return state.segs.map((g, i) => (
        `${i + 1}\n${fmtSRT(g.s)} --> ${fmtSRT(g.e)}\n[${nameOf(g.sp)}] ${g.t}\n`
      )).join('\n');
    }

    if (kind === 'json') {
      return JSON.stringify({
        jobId,
        filename: RAW.filename || RAW.meta?.filename || '',
        createdAt: RAW.createdAt || '',
        duration,
        k: state.speakers.length,
        exportedAt: new Date().toISOString(),
        speakers: state.speakers,
        segs: state.segs,
        nextId: state.nextId
      }, null, 2);
    }

    if (kind === 'md') {
      let out = `# 会议纪要（说话人标注）\n\n- 音频：${baseName}\n- 时长：${fmtHMS(duration)}\n- 句数：${state.segs.length}\n- 导出时间：${new Date().toLocaleString()}\n\n---\n`;
      let last = null;
      let startAt = 0;
      let buf = '';
      const flush = () => {
        if (last !== null) out += `\n**${nameOf(last)}**（${fmtHMS(startAt)}）\n\n${buf}\n`;
        buf = '';
      };
      for (const g of state.segs) {
        if (g.sp !== last) {
          flush();
          last = g.sp;
          startAt = g.s;
        }
        buf = joinText(buf, g.t);
      }
      flush();
      return out;
    }

    // TXT：按连续同一说话人合并，格式 [HH:MM:SS] 姓名：内容
    const turns = [];
    let cur = null;
    for (const g of state.segs) {
      if (!cur || cur.sp !== g.sp) {
        cur = { sp: g.sp, s: g.s, t: g.t };
        turns.push(cur);
      } else {
        cur.t = joinText(cur.t, g.t);
      }
    }
    return turns.map((turn) => `[${fmtHMS(turn.s)}] ${nameOf(turn.sp)}：${turn.t}`).join('\n\n');
  }

  function refreshExportNotice() {
    const unnamed = state.speakers.filter(isUnnamed);
    const box = $('exportNotice');
    if (unnamed.length) {
      box.hidden = false;
      box.textContent = `提示：当前有 ${unnamed.length} 位说话人未命名（${unnamed.map((s) => s.name).join('、')}），导出将保留匿名编号，不会猜测真实身份。如需实名请点击顶部「说话人管理 / 改名」或时间线「✎ 改名」。`;
    } else {
      box.hidden = true;
    }
  }

  function setExportFmt(kind) {
    exportFmt = kind;
    $('exportText').value = buildText(kind);
    const ext = { txt: 'txt', md: 'md', srt: 'srt', json: 'json' }[kind] || 'txt';
    if ($('exportFilenameExt')) $('exportFilenameExt').textContent = '.' + ext;
    document.querySelectorAll('#dlgExport [data-fmt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.fmt === kind);
    });
  }

  function openExport() {
    save();
    refreshExportNotice();
    if ($('exportFilename')) $('exportFilename').value = defaultExportBaseName();
    setExportFmt('txt');
    $('dlgExport').showModal();
  }

  function downloadExport(kind) {
    const extMap = { txt: 'txt', md: 'md', srt: 'srt', json: 'json' };
    const typeMap = { txt: 'text/plain;charset=utf-8', md: 'text/markdown;charset=utf-8', srt: 'application/x-subrip;charset=utf-8', json: 'application/json;charset=utf-8' };
    const custom = $('dlgExport')?.open ? $('exportFilename')?.value : '';
    const base = sanitizeFilename(custom || defaultExportBaseName());
    const suffix = kind === 'json' ? '_标注备份' : '';
    dl(new Blob([buildText(kind)], { type: typeMap[kind] || 'text/plain;charset=utf-8' }), `${base}${suffix}.${extMap[kind] || 'txt'}`);
  }

  async function copyExport() {
    const text = $('exportText').value;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        $('exportText').focus();
        $('exportText').select();
        document.execCommand('copy');
        window.getSelection()?.removeAllRanges();
      }
      toast('已复制到剪贴板');
    } catch (e) {
      toast('复制失败，请手动全选文本复制', true);
    }
  }

  function importAnnotations() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const d = JSON.parse(String(reader.result));
          const next = sanitizeState(d, initialState.segs);
          if (d.jobId && d.jobId !== jobId) {
            if (!confirm(`该 JSON 属于任务「${d.jobId}」，与当前任务「${jobId}」不同，但片段结构一致。确定导入覆盖当前标注？`)) return;
          }
          snapshot();
          state = next;
          if (activeSpk !== null && !state.speakers.some((x) => x.id === activeSpk)) activeSpk = null;
          selection.clear();
          save();
          render();
          toast('已导入标注');
        } catch (e) {
          toast('导入失败：' + e.message, true);
        }
      };
      reader.onerror = () => toast('读取文件失败', true);
      reader.readAsText(f);
    };
    inp.click();
  }

  // ---------- 筛选、导航与快捷键 ----------
  function jumpLow(dir) {
    const idxs = state.segs.map((g, i) => (g.mg < MG_THR ? i : -1)).filter((i) => i >= 0);
    if (!idxs.length) return toast('没有待确认的句子');
    const cur = selection.size ? Math.min(...selection) : (playingIdx >= 0 ? playingIdx : -1);
    let nxt;
    if (dir > 0) {
      nxt = idxs.find((i) => i > cur);
      if (nxt === undefined) { nxt = idxs[0]; toast('已回到第一条待确认'); }
    } else {
      const before = idxs.filter((i) => i < (cur < 0 ? Infinity : cur));
      nxt = before.length ? before[before.length - 1] : idxs[idxs.length - 1];
      if (!before.length) toast('已跳到末尾待确认');
    }
    selection.clear();
    selection.add(nxt);
    lastSel = nxt;
    render();
    const row = rowBySegIdx.get(nxt);
    if (row) scrollRowIntoView(row, true);
  }

  function moveSel(dir) {
    if (!state.segs.length) return;
    const cur = lastSel === null ? (dir > 0 ? -1 : state.segs.length) : lastSel;
    const nxt = Math.min(state.segs.length - 1, Math.max(0, cur + dir));
    selection.clear();
    selection.add(nxt);
    lastSel = nxt;
    render();
    const row = rowBySegIdx.get(nxt);
    if (row) scrollRowIntoView(row, false);
  }

  function bindEvents() {
    $('btnRetryLoad').onclick = () => boot();
    $('btnUndo').onclick = undo;
    $('btnExport').onclick = openExport;
    $('btnSave').onclick = () => {
      save();
      const unnamed = state.speakers.filter(isUnnamed).length;
      downloadExport('json');
      toast(unnamed ? `已下载 JSON 备份（含 ${unnamed} 位未命名说话人）` : '已下载 JSON 备份');
    };
    $('btnImport').onclick = importAnnotations;
    $('btnHelp').onclick = () => $('dlgHelp').showModal();
    $('btnCloseHelp').onclick = () => $('dlgHelp').close();
    $('btnCloseDlg').onclick = () => $('dlgExport').close();
    $('btnDownload').onclick = () => downloadExport(exportFmt);
    $('btnCopy').onclick = copyExport;
    document.querySelectorAll('#dlgExport [data-fmt]').forEach((b) => {
      b.onclick = () => setExportFmt(b.dataset.fmt);
    });

    $('search').oninput = () => renderSegments();
    $('compact').onchange = () => render();
    $('onlyLow').onchange = () => renderSegments();
    $('onlyMine').onchange = () => {
      if ($('onlyMine').checked && activeSpk === null) {
        activeSpk = sortedSpeakers()[0]?.id ?? null;
        if (activeSpk === null) $('onlyMine').checked = false;
      } else if (!$('onlyMine').checked) {
        activeSpk = null;
      }
      render();
    };
    $('btnShowAll').onclick = () => {
      activeSpk = null;
      $('onlyMine').checked = false;
      render();
    };
    $('btnClearSel').onclick = () => { selection.clear(); render(); };
    $('btnMergeSel').onclick = mergeSelectedSpeakers;
    $('btnSplitSel').onclick = splitSelectionToNewSpeaker;
    $('btnAddSpk').onclick = () => addSpeaker(false);
    $('btnManageSpeakers').onclick = () => openSpeakerManager();
    $('btnMgrAddSpk').onclick = () => addSpeaker(true);
    $('btnCloseSpeakers').onclick = () => $('dlgSpeakers').close();
    $('btnCloseSplit').onclick = () => $('dlgSplit').close();
    $('btnSplitAuto2').onclick = () => { if (splitTargetSpk !== null) autoSplitSpeaker(splitTargetSpk, 2); };
    $('btnSplitAuto3').onclick = () => { if (splitTargetSpk !== null) autoSplitSpeaker(splitTargetSpk, 3); };
    $('btnSplitAuto4').onclick = () => { if (splitTargetSpk !== null) autoSplitSpeaker(splitTargetSpk, 4); };
    $('btnSplitSensConservative').onclick = () => { if (splitTargetSpk !== null) autoSplitSpeakerByThreshold(splitTargetSpk, 'conservative'); };
    $('btnSplitSensStandard').onclick = () => { if (splitTargetSpk !== null) autoSplitSpeakerByThreshold(splitTargetSpk, 'standard'); };
    $('btnSplitSensSensitive').onclick = () => { if (splitTargetSpk !== null) autoSplitSpeakerByThreshold(splitTargetSpk, 'sensitive'); };
    $('btnSplitSelectedFromSpk').onclick = () => { if (splitTargetSpk !== null) extractSelectedFromSpeaker(splitTargetSpk); };
    window.addEventListener('resize', closeSpeakerMenu);
    $('btnPrevLow').onclick = () => jumpLow(-1);
    $('btnNextLow').onclick = () => jumpLow(1);
    $('btnRecluster').onclick = recluster;
    $('btnRecalib').onclick = recalibrate;
    $('btnReset').onclick = () => {
      if (!confirm('确定恢复到最初的机器识别结果？当前全部手动修改将丢失（可通过撤销找回）。')) return;
      snapshot();
      state = sanitizeState(initialState, initialState.segs);
      activeSpk = null;
      $('onlyMine').checked = false;
      selection.clear();
      save();
      render();
      toast('已恢复初始识别结果');
    };

    $('btnPlayAll').onclick = () => {
      if (audio.paused) {
        stopAt = null;
        playChain = 'all';
        tryPlay();
      } else {
        audio.pause();
      }
    };
    $('seek').oninput = (e) => {
      stopAt = null;
      try { audio.currentTime = Number(e.target.value); } catch (err) { /* ignore */ }
      updatePlayhead();
    };

    if (TL) {
      $('btnToggleTimeline').onclick = toggleTimeline;
      $('btnTlFit').onclick = () => setTimelineZoom(1);
      $('btnTlZoomIn').onclick = () => setTimelineZoom(TL.nextZoom(tl.zoom, 1));
      $('btnTlZoomOut').onclick = () => setTimelineZoom(TL.nextZoom(tl.zoom, -1));
      $('tlZoomSel').onchange = (e) => setTimelineZoom(Number(e.target.value));
      $('tlScroll').addEventListener('scroll', () => { hideBlockTooltip(); closeSpeakerMenu(); }, { passive: true });
      $('tlScroll').addEventListener('wheel', (e) => {
        if (!(e.ctrlKey || e.metaKey) || tl.collapsed) return;
        e.preventDefault();
        setTimelineZoom(TL.nextZoom(tl.zoom, e.deltaY < 0 ? 1 : -1), e.clientX);
      }, { passive: false });
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
          if (tl.collapsed || !state || $('timelinePanel').hidden) return;
          if (tl.resizeRaf) cancelAnimationFrame(tl.resizeRaf);
          tl.resizeRaf = requestAnimationFrame(() => {
            tl.resizeRaf = 0;
            if (!tl.collapsed && state) rebuildTimeline();
          });
        });
        ro.observe($('tlScroll'));
      }
    }
    $('btnPickAudio').onclick = () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'audio/*,.mp3,.m4a,.wav,.ogg,.flac';
      inp.onchange = () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        audio.src = URL.createObjectURL(f);
        audioReady = false;
        audioWarned = false;
        audio.load();
        $('audioState').textContent = '已选择：' + f.name;
        toast('已载入本地音频');
      };
      inp.click();
    };

    audio.addEventListener('loadedmetadata', () => {
      $('seek').max = audio.duration || RAW.duration || 100;
      markAudioReady();
      updatePlayhead();
    });
    audio.addEventListener('canplay', markAudioReady);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('play', () => { $('btnPlayAll').textContent = '⏸ 暂停'; });
    audio.addEventListener('pause', () => { $('btnPlayAll').textContent = '▶ 播放'; });
    audio.addEventListener('ended', () => {
      stopAt = null;
      playingIdx = -1;
      render();
    });
    audio.addEventListener('error', () => {
      if (!audio.src) return;
      audioWarned = true;
      const code = audio.error ? audio.error.code : 0;
      $('audioState').textContent = '音频未加载';
      $('audioState').style.color = '#ffb020';
      showAudioWarn(`音频加载失败（错误码 ${code || '未知'}）。请确认后端 media/${jobId} 可访问且格式受浏览器支持；也可以点击右下角「选择音频…」手动加载本机音频。`, true);
    });

    document.addEventListener('keydown', (e) => {
      if (!state || $('editorLayout').hidden) return;
      if (e.key === 'Escape' && speakerMenuEl) {
        e.preventDefault();
        closeSpeakerMenu();
        return;
      }
      if (e.target.matches('input,textarea,select') || $('dlgExport').open || $('dlgHelp').open || $('dlgSplit').open || $('dlgSpeakers').open) return;
      if (e.key === ' ') {
        e.preventDefault();
        $('btnPlayAll').click();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        undo();
      } else if (e.key === 'Escape') {
        selection.clear();
        render();
      } else if (/^[1-9]$/.test(e.key) && selection.size) {
        const sp = sortedSpeakers()[Number(e.key) - 1];
        if (sp) assignSelected(sp.id);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveSel(e.key === 'ArrowDown' ? 1 : -1);
      }
    });
  }

  // ---------- 启动加载 ----------
  async function fetchResultWithStatus() {
    const encoded = encodeURIComponent(jobId);
    let job = null;
    try {
      job = await apiGet('api/jobs/' + encoded);
      if (job?.createdAt) jobCreatedAt = job.createdAt;
    } catch (e) {
      if (e.status === 404) throw new Error('任务不存在或已被清理（' + jobId + '）');
      // 状态接口异常时，尝试直接读取结果接口
      try {
        return await apiGet('api/jobs/' + encoded + '/result');
      } catch (e2) {
        throw e;
      }
    }

    if (job && job.status === 'failed') {
      throw new Error('任务处理失败：' + (job.error || job.message || '未知错误'));
    }
    if (job && job.status && job.status !== 'ready') {
      showPageState(
        'loading',
        '任务尚未完成',
        `当前状态：${STATUS_LABELS[job.status] || job.status}${job.message ? '\n' + job.message : ''}\n页面将在完成后自动加载标注数据。`,
        true
      );
      await new Promise((resolve, reject) => {
        bootPollTimer = setInterval(async () => {
          try {
            const j = await apiGet('api/jobs/' + encoded);
            if (j?.createdAt) jobCreatedAt = j.createdAt;
            if (j.status === 'ready') {
              clearInterval(bootPollTimer);
              bootPollTimer = null;
              resolve();
            } else if (j.status === 'failed') {
              clearInterval(bootPollTimer);
              bootPollTimer = null;
              reject(new Error('任务处理失败：' + (j.error || j.message || '未知错误')));
            } else {
              $('pageStateMsg').textContent = `当前状态：${STATUS_LABELS[j.status] || j.status}${j.message ? '\n' + j.message : ''}\n页面将在完成后自动加载标注数据。`;
            }
          } catch (e) {
            clearInterval(bootPollTimer);
            bootPollTimer = null;
            reject(e);
          }
        }, 3000);
      });
    }
    return apiGet('api/jobs/' + encoded + '/result');
  }

  async function boot() {
    if (bootPollTimer) {
      clearInterval(bootPollTimer);
      bootPollTimer = null;
    }
    showPageState('loading', '正在加载标注数据…', '正在读取任务信息与离线转写结果。', false);
    try {
      jobId = getJobId();
      if (!jobId || /[\\/]|\.\./.test(jobId) || jobId.length > 128) {
        throw new Error('缺少有效的任务 ID。请从任务管理页点击「打开标注页」进入。');
      }
      STORE_KEY = 'meeting-speaker-annotations-v2:' + jobId;

      const payload = await fetchResultWithStatus();
      if (!payload || typeof payload !== 'object') throw new Error('结果接口返回格式无效');

      const segs = normalizeSegments(payload.segments);
      MG_THR = Number.isFinite(Number(payload.marginThr)) ? Number(payload.marginThr) : 0.08;
      const { speakers, nextId } = buildSpeakersFor(segs, payload.k);
      initialState = { segs, speakers, nextId };
      RAW = {
        jobId: payload.jobId || jobId,
        duration: Number(payload.duration) || segs[segs.length - 1].e,
        k: payload.k,
        filename: payload.filename || payload.meta?.filename || '',
        createdAt: jobCreatedAt || payload.meta?.generatedAt || '',
        meta: payload.meta || null,
        audioUrl: payload.audioUrl || ''
      };

      embInfo = decodeEmb(payload.emb, segs.length);
      if (!embInfo.ok) {
        $('embWarn').hidden = false;
        $('embWarn').textContent = embInfo.reason;
        $('btnRecluster').disabled = true;
        $('btnRecalib').disabled = true;
      } else {
        $('embWarn').hidden = true;
        $('btnRecluster').disabled = false;
        $('btnRecalib').disabled = false;
      }

      history = [];
      selection.clear();
      lastSel = null;
      playingIdx = -1;
      lastPlayedIdx = -1;
      state = sanitizeState(initialState, initialState.segs);

      try {
        const saved = localStorage.getItem(STORE_KEY);
        if (saved) {
          const d = JSON.parse(saved);
          if (!d.jobId || d.jobId === jobId) {
            state = sanitizeState(d, initialState.segs);
            setTimeout(() => toast('已恢复本任务的本地标注'), 300);
          }
        }
      } catch (e) {
        console.warn('本地标注恢复失败，使用初始结果：', e);
      }

      const sel = $('kSel');
      sel.replaceChildren();
      sel.appendChild(new Option('自动·保守 (<0.55)', 'auto:conservative'));
      sel.appendChild(new Option('自动·标准 (<0.70)', 'auto:standard'));
      sel.appendChild(new Option('自动·敏感 (<0.82)', 'auto:sensitive'));
      const sep = new Option('── 手动指定人数 ──', '', true, true);
      sep.disabled = true;
      sel.appendChild(sep);
      for (let k = 2; k <= 12; k++) sel.appendChild(new Option(k + ' 人', String(k)));
      const initK = Number(payload.k);
      sel.value = String(Number.isInteger(initK) && initK >= 2 && initK <= 12 ? initK : Math.min(12, Math.max(2, speakers.length)));

      activeSpk = sortedSpeakers()[0]?.id ?? null;
      $('onlyMine').checked = false;
      loadTimelineUi();
      tl.dirty = true;

      $('pageState').hidden = true;
      $('editorLayout').hidden = false;
      $('playerBar').hidden = false;
      render();

      audioReady = false;
      audioWarned = false;
      $('audioState').textContent = '音频加载中…';
      $('audioState').style.color = '';
      audio.src = resolveAudioUrl(payload.audioUrl);
      audio.load();
      setTimeout(() => {
        if (!audioReady && !audioWarned) {
          audioWarned = true;
          $('audioState').textContent = '音频加载缓慢/未就绪';
          $('audioState').style.color = '#ffb020';
          showAudioWarn('音频尚未就绪。若长时间无法播放，请检查后端 media/' + jobId + ' 是否可访问，或点击「选择音频…」手动加载本机音频。', false);
        }
      }, 6000);
    } catch (e) {
      showPageState('error', '无法打开标注页', e.message || String(e), true);
    }
  }

  bindEvents();
  boot();
})();
