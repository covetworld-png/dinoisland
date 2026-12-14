'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const PF = typeof window !== 'undefined' ? window.ProgressFormat : null;

  const STAGE_ORDER = ['queued', 'decoding', 'transcribing', 'diarizing', 'ready'];
  const ACTIVE_STATUSES = PF ? PF.ACTIVE_STATUSES : new Set(['queued', 'decoding', 'transcribing', 'diarizing']);
  const STATUS_LABELS = PF ? PF.STATUS_LABELS : {
    uploading: '上传中', queued: '排队中', decoding: '解码音频', transcribing: '语音转写',
    diarizing: '声纹预分组', ready: '已完成', failed: '失败', editing: '标注中'
  };
  const SENSITIVITY_LABELS = {
    standard: '标准',
    sensitive: '敏感',
    conservative: '保守'
  };

  const state = {
    health: null,
    healthError: '',
    selectedFile: null,
    uploading: false,
    uploadStartedAt: 0,
    watchedJobId: null,
    watchedJob: null,
    watchedJobAt: 0,
    watchTimer: null,
    tickTimer: null,
    jobsTimer: null,
    jobs: [],
    jobsLoaded: false,
    autoWatchChecked: false
  };

  // ---------- 通用工具 ----------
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
    toast._timer = setTimeout(() => t.classList.remove('show'), isError ? 4200 : 2200);
  }

  function fmtBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function fmtDuration(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n < 0) return '—';
    const total = Math.round(n);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function fmtDateTime(val) {
    if (val === undefined || val === null || val === '') return '—';
    let d;
    if (typeof val === 'number') {
      d = new Date(val < 1e12 ? val * 1000 : val);
    } else {
      d = new Date(val);
    }
    if (Number.isNaN(d.getTime())) return String(val);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function editorUrlFor(job) {
    if (job && typeof job.editorUrl === 'string' && job.editorUrl) {
      // 兼容旧版 /editor/<id> 绝对路径，统一转为相对路径以适配 /mj/ 等子路径部署
      if (job.editorUrl.startsWith('/editor/')) return job.editorUrl.slice(1);
      return job.editorUrl;
    }
    return 'editor/' + encodeURIComponent(job.jobId);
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
      throw new Error('无法连接本地服务（' + url + '），请确认 server/app.py 已启动');
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (e) { data = text; }
    }
    if (!res.ok) {
      throw new Error(extractError(data, `请求失败（HTTP ${res.status}）`));
    }
    return data;
  }

  function summarize(job, nowMs) {
    if (PF) return PF.summarizeJob(job, nowMs);
    return { status: job?.status || 'queued', isActive: false, isReady: job?.status === 'ready', isFailed: job?.status === 'failed' };
  }

  // ---------- 底部环境说明与顶部连接状态 ----------
  async function loadHealth() {
    try {
      const data = await apiGet('api/health');
      state.health = data;
      state.healthError = '';
    } catch (e) {
      state.health = null;
      state.healthError = e.message;
    }
    renderHealth();
  }

  function renderHealth() {
    const body = $('healthBody');
    const pill = $('connPill');
    const hint = $('createHint');
    const dot = $('envDot');
    const summaryText = $('envSummaryText');
    const details = $('envDetails');
    body.replaceChildren();
    details.classList.remove('warn', 'err');
    dot.className = 'health-dot';

    if (state.healthError) {
      pill.dataset.state = 'err';
      pill.textContent = '⚠ 无法连接本地服务 · 查看';
      dot.classList.add('err');
      details.classList.add('err');
      details.open = true;
      summaryText.textContent = '本地服务未连接';
      $('healthUpdated').textContent = '';
      body.appendChild(el('div', 'state-box error', state.healthError + '。请运行 scripts/start.sh 启动本地服务。'));
      hint.textContent = '本地服务未连接，暂时无法创建任务。';
      hint.classList.add('warn');
      $('configDetails').hidden = true;
      return;
    }

    const data = state.health || {};
    const checks = Array.isArray(data.checks) ? data.checks : [];
    const passedCount = checks.filter((c) => c.ok).length;
    const failedCount = checks.length - passedCount;
    const ok = Boolean(data.ok) && failedCount === 0;

    $('healthUpdated').textContent = '检查于 ' + new Date().toLocaleTimeString();
    if (ok) {
      pill.dataset.state = 'ok';
      pill.textContent = '● 本地服务正常';
      dot.classList.add('ok');
      summaryText.textContent = checks.length
        ? `环境正常 · ${passedCount}/${checks.length} 项通过 · 仅本机推理`
        : '本地服务正常 · 仅本机推理';
      hint.textContent = '请选择音频文件。机器仅输出匿名说话人预分组，真实姓名请在标注页人工校对。';
      hint.classList.remove('warn');
    } else {
      pill.dataset.state = 'warn';
      pill.textContent = `⚠ 环境异常（${failedCount || '若干'} 项未通过）· 查看`;
      dot.classList.add('warn');
      details.classList.add('warn');
      details.open = true;
      summaryText.textContent = checks.length
        ? `环境异常 · ${passedCount}/${checks.length} 项通过 · 请检查缺失路径`
        : '环境检查未通过 · 请查看详情';
      hint.textContent = '注意：环境检查未全部通过，可展开底部「环境说明」查看缺失路径；仍可尝试提交，后端会返回具体失败原因。';
      hint.classList.add('warn');
    }

    if (checks.length) {
      const grid = el('div', 'checks-grid');
      checks.forEach((c) => {
        const item = el('div', 'check-item ' + (c.ok ? 'ok' : 'err'));
        item.appendChild(el('span', 'check-icon', c.ok ? '✓' : '✗'));
        const info = el('div');
        info.appendChild(el('div', 'check-name', c.name || '未命名检查项'));
        if (c.message) info.appendChild(el('div', 'check-msg', c.message));
        if (c.path) info.appendChild(el('div', 'check-path', c.path));
        item.appendChild(info);
        grid.appendChild(item);
      });
      body.appendChild(grid);
    } else {
      body.appendChild(el('div', 'state-box', '服务未返回检查项明细。'));
    }

    const cfg = data.config;
    const cfgBox = $('configDetails');
    const cfgGrid = $('configGrid');
    cfgGrid.replaceChildren();
    if (cfg && typeof cfg === 'object' && Object.keys(cfg).length) {
      cfgBox.hidden = false;
      Object.entries(cfg).forEach(([key, val]) => {
        cfgGrid.appendChild(el('dt', '', key));
        const text = val !== null && typeof val === 'object' ? JSON.stringify(val) : String(val);
        cfgGrid.appendChild(el('dd', '', text));
      });
    } else {
      cfgBox.hidden = true;
    }
  }

  // ---------- 文件选择 ----------
  function setFile(file) {
    if (!file) return;
    if (file.size === 0) {
      toast('所选文件为空，请重新选择', true);
      return;
    }
    state.selectedFile = file;
    $('fileName').textContent = file.name;
    $('fileSize').textContent = fmtBytes(file.size) + (file.type ? ' · ' + file.type : '');
    $('dropzoneEmpty').hidden = true;
    $('fileInfo').hidden = false;
    $('dropzone').classList.add('has-file');
    updateStartButton();
  }

  function clearFile() {
    state.selectedFile = null;
    $('fileInput').value = '';
    $('dropzoneEmpty').hidden = false;
    $('fileInfo').hidden = true;
    $('dropzone').classList.remove('has-file');
    updateStartButton();
  }

  function updateStartButton() {
    $('btnStart').disabled = !state.selectedFile || state.uploading;
    $('btnStart').textContent = state.uploading ? '正在上传…' : '开始离线转写';
  }

  // ---------- 上传与任务轮询 ----------
  function uploadAudio(file, k, language, sensitivity) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const qs = new URLSearchParams({
        k: String(k),
        language: String(language),
        sensitivity: String(sensitivity || 'standard')
      });
      xhr.open('POST', 'api/jobs?' + qs.toString());
      xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
      if (file.type) xhr.setRequestHeader('Content-Type', file.type);
      xhr.responseType = 'text';

      $('uploadProgress').hidden = false;
      $('uploadBarFill').style.width = '0%';
      $('uploadProgressText').textContent = `正在上传 0%（0 / ${fmtBytes(file.size)}）`;

      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
        $('uploadBarFill').style.width = pct + '%';
        $('uploadProgressText').textContent = `正在上传 ${pct}%（${fmtBytes(ev.loaded)} / ${fmtBytes(ev.total)}）`;
      };

      xhr.onload = () => {
        let data = null;
        if (xhr.responseText) {
          try { data = JSON.parse(xhr.responseText); } catch (e) { data = xhr.responseText; }
        }
        if (xhr.status >= 200 && xhr.status < 300 && data && typeof data === 'object' && data.jobId) {
          $('uploadBarFill').style.width = '100%';
          resolve(data);
        } else {
          reject(new Error(extractError(data, `上传失败（HTTP ${xhr.status || '网络错误'}）`)));
        }
      };
      xhr.onerror = () => reject(new Error('上传网络错误：无法连接本地服务'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(file);
    });
  }

  function resetActiveCardForUpload(file) {
    $('activeCard').hidden = false;
    $('activeError').hidden = true;
    $('activeActions').hidden = true;
    $('activeLogRow').hidden = true;
    $('stageProgress').hidden = true;
    $('activeStatus').dataset.status = 'active';
    $('activeStatus').textContent = '上传中';
    $('activeFilename').textContent = file.name;
    $('activeJobId').textContent = '';
    $('activeMessage').textContent = '正在将音频二进制发送到本地服务…';
    $('activeTotalTime').textContent = '0 秒';
    $('activeStageTime').textContent = '—';
    $('activeAudioDur').textContent = '—';
    updateStepper('upload', false);
  }

  async function startJob() {
    const file = state.selectedFile;
    if (!file || state.uploading) return;

    stopWatching(false);
    state.uploading = true;
    state.uploadStartedAt = Date.now();
    updateStartButton();
    resetActiveCardForUpload(file);
    startTicker();

    try {
      const k = $('kSelect').value;
      const language = $('langSelect').value;
      const sensitivity = $('sensitivitySelect') ? $('sensitivitySelect').value : 'standard';
      const res = await uploadAudio(file, k, language, sensitivity);
      state.uploading = false;
      updateStartButton();
      $('uploadProgress').hidden = true;
      clearFile();
      toast('任务已创建，开始离线处理');
      watchJob(res.jobId);
      loadJobs();
    } catch (e) {
      state.uploading = false;
      stopTicker();
      updateStartButton();
      $('uploadProgress').hidden = true;
      $('activeStatus').dataset.status = 'failed';
      $('activeStatus').textContent = '创建失败';
      $('activeMessage').textContent = '';
      $('activeError').hidden = false;
      $('activeError').textContent = '上传/创建失败：' + e.message;
      updateStepper('upload', true);
      toast(e.message, true);
      loadHealth();
    }
  }

  function updateStepper(currentStatus, failed) {
    const allSteps = ['upload', ...STAGE_ORDER];
    const items = Array.from($('stepper').children);
    const currentIdx = allSteps.indexOf(currentStatus);

    items.forEach((li) => {
      const idx = allSteps.indexOf(li.dataset.step);
      li.classList.remove('done', 'current', 'failed');
      if (failed) {
        const failIdx = currentIdx >= 0 ? currentIdx : 0;
        if (idx < failIdx) li.classList.add('done');
        else if (idx === failIdx) li.classList.add('failed');
        return;
      }
      if (currentStatus === 'ready') {
        li.classList.add('done');
      } else if (currentIdx >= 0) {
        if (idx < currentIdx) li.classList.add('done');
        else if (idx === currentIdx) li.classList.add('current');
      }
    });
  }

  function startTicker() {
    stopTicker();
    state.tickTimer = setInterval(tickTiming, 1000);
  }

  function stopTicker() {
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  // 两次轮询之间仅本地递增已用时显示，不改动任何进度百分比
  function tickTiming() {
    if (state.uploading) {
      const sec = Math.max(0, (Date.now() - state.uploadStartedAt) / 1000);
      $('activeTotalTime').textContent = PF ? PF.formatDurationCn(sec) : Math.round(sec) + ' 秒';
      return;
    }
    const job = state.watchedJob;
    if (!job || !ACTIVE_STATUSES.has(job.status)) return;
    const drift = Math.max(0, (Date.now() - state.watchedJobAt) / 1000);
    const live = { ...job };
    if (typeof job.elapsedSec === 'number' && Number.isFinite(job.elapsedSec)) live.elapsedSec = job.elapsedSec + drift;
    if (typeof job.stageElapsedSec === 'number' && Number.isFinite(job.stageElapsedSec)) live.stageElapsedSec = job.stageElapsedSec + drift;
    renderActiveTiming(live);
  }

  function stopWatching(hideCard) {
    if (state.watchTimer) {
      clearInterval(state.watchTimer);
      state.watchTimer = null;
    }
    stopTicker();
    state.watchedJobId = null;
    state.watchedJob = null;
    if (hideCard) $('activeCard').hidden = true;
  }

  function watchJob(jobId) {
    stopWatching(false);
    state.watchedJobId = jobId;
    $('activeCard').hidden = false;
    $('uploadProgress').hidden = true;
    pollWatchedJob();
    state.watchTimer = setInterval(pollWatchedJob, 2000);
    startTicker();
  }

  async function pollWatchedJob() {
    const jobId = state.watchedJobId;
    if (!jobId) return;
    try {
      const job = await apiGet('api/jobs/' + encodeURIComponent(jobId));
      if (state.watchedJobId !== jobId) return;
      state.watchedJob = job;
      state.watchedJobAt = Date.now();
      renderActiveJob(job);
      if (job.status === 'ready' || job.status === 'failed') {
        stopWatching(false);
        loadJobs();
      }
    } catch (e) {
      if (state.watchedJobId !== jobId) return;
      $('activeMessage').textContent = '状态查询失败：' + e.message + '（将继续重试）';
    }
  }

  function renderActiveTiming(job) {
    const sum = summarize(job);
    const totalLabel = $('activeTotalTime').previousElementSibling;
    if (totalLabel) totalLabel.textContent = sum.isReady || sum.isFailed ? '总耗时' : '总用时';
    $('activeTotalTime').textContent = sum.totalSec !== null
      ? (PF ? PF.formatDurationCn(sum.totalSec) : Math.round(sum.totalSec) + ' 秒')
      : '—';
    $('activeStageTime').textContent = sum.stageSec !== null
      ? (PF ? PF.formatDurationCn(sum.stageSec) : Math.round(sum.stageSec) + ' 秒')
      : '—';
    $('activeAudioDur').textContent = job.duration ? fmtDuration(job.duration) : '—';
  }

  function renderStageProgress(sum) {
    const box = $('stageProgress');
    if (!sum.isActive) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const prog = sum.progress;
    const bar = $('stageBar');
    const fill = $('stageBarFill');
    const line = $('stageProgressText');
    const hintLine = $('stageHintLine');
    line.replaceChildren();

    if (prog.mode === 'determinate') {
      bar.classList.remove('indeterminate');
      fill.style.width = prog.barWidthPct + '%';
      line.appendChild(el('span', 'pct', prog.percentText));
      if (prog.detailText) line.appendChild(el('span', '', prog.detailText));
      if (prog.counterText) line.appendChild(el('span', 'muted', prog.counterText));
      $('stageHintText').textContent = '';
    } else {
      bar.classList.add('indeterminate');
      fill.style.width = '';
      if (prog.detailText) line.appendChild(el('span', '', prog.detailText));
      if (prog.counterText) line.appendChild(el('span', 'muted', prog.counterText));
      if (!prog.detailText && !prog.counterText) line.appendChild(el('span', 'muted', '正在处理…'));
      $('stageHintText').textContent = prog.hintText;
    }
    $('stageEtaText').textContent = sum.etaText;
    hintLine.hidden = ! $('stageHintText').textContent && !sum.etaText;
  }

  function renderActiveJob(job) {
    const sum = summarize(job);
    const status = sum.status;
    const badge = $('activeStatus');
    badge.dataset.status = sum.isReady ? 'ready' : (sum.isFailed ? 'failed' : (sum.isActive ? 'active' : 'queued'));
    badge.textContent = sum.statusLabel;
    $('activeFilename').textContent = job.filename || '未命名音频';
    $('activeJobId').textContent = job.jobId || '';
    $('activeError').hidden = true;
    $('activeActions').hidden = true;

    renderStageProgress(sum);
    renderActiveTiming(job);

    const msgParts = [];
    if (job.message) msgParts.push(job.message);
    const spkCount = job.speakerCount ?? (typeof job.k === 'number' ? job.k : null);
    if (spkCount) msgParts.push('说话人数：' + spkCount + ' 人');
    if (job.sensitivity && SENSITIVITY_LABELS[job.sensitivity]) {
      msgParts.push('分人灵敏度：' + SENSITIVITY_LABELS[job.sensitivity]);
    }
    if (job.updatedAt) msgParts.push('更新于 ' + fmtDateTime(job.updatedAt));
    $('activeMessage').textContent = msgParts.join(' · ');

    $('activeLogRow').hidden = !sum.logText;
    if (sum.logText) {
      $('activeLogText').textContent = sum.logText;
      $('activeLogText').title = sum.logText;
    }

    if (sum.isReady) {
      updateStepper('ready', false);
      $('btnOpenEditor').href = editorUrlFor(job);
      const readyParts = ['处理完成'];
      if (sum.totalSec !== null) readyParts.push(sum.totalText);
      if (spkCount) readyParts.push(spkCount + ' 位说话人');
      $('activeReadyText').textContent = readyParts.join(' · ');
      $('activeActions').hidden = false;
    } else if (sum.isFailed) {
      updateStepper(sum.stage || status, true);
      $('activeError').hidden = false;
      const head = `失败阶段：${sum.stageLabel}` + (sum.totalSec !== null ? ' · ' + sum.totalText : '');
      $('activeError').textContent = head + '\n' + (job.error || job.message || '未知错误');
    } else {
      updateStepper(sum.stage || status, false);
    }
  }

  // ---------- 历史任务 ----------
  async function loadJobs() {
    $('btnReloadJobs').disabled = true;
    try {
      const data = await apiGet('api/jobs');
      const jobs = Array.isArray(data) ? data : (Array.isArray(data?.jobs) ? data.jobs : []);
      jobs.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
      state.jobs = jobs;
      state.jobsLoaded = true;
      if (!state.autoWatchChecked) {
        state.autoWatchChecked = true;
        const running = jobs.find((j) => ACTIVE_STATUSES.has(j.status));
        if (running && !state.watchedJobId && !state.uploading) {
          watchJob(running.jobId);
        }
      }
      renderJobs();
    } catch (e) {
      if (!state.jobsLoaded) {
        const body = $('jobsBody');
        body.replaceChildren();
        const box = el('div', 'state-box error');
        box.appendChild(el('div', '', '历史任务加载失败：' + e.message));
        const retry = el('button', 'btn small', '重试');
        retry.type = 'button';
        retry.style.marginTop = '8px';
        retry.onclick = loadJobs;
        box.appendChild(retry);
        body.appendChild(box);
      } else {
        toast('刷新历史任务失败：' + e.message, true);
      }
    } finally {
      $('btnReloadJobs').disabled = false;
    }
  }

  function toMillis(val) {
    if (typeof val === 'number') return val < 1e12 ? val * 1000 : val;
    const t = Date.parse(val || '');
    return Number.isNaN(t) ? 0 : t;
  }

  function renderJobs() {
    const body = $('jobsBody');
    const jobs = state.jobs;
    body.replaceChildren();
    $('historyCount').textContent = jobs.length ? `（${jobs.length}）` : '';

    const hasActive = jobs.some((j) => ACTIVE_STATUSES.has(j.status));
    $('historyAutoHint').textContent = hasActive ? '有任务进行中，每 4 秒自动刷新' : '';

    if (state.jobsTimer) {
      clearInterval(state.jobsTimer);
      state.jobsTimer = null;
    }
    if (hasActive) {
      state.jobsTimer = setInterval(loadJobs, 4000);
    }

    if (!jobs.length) {
      body.appendChild(el('div', 'state-box empty', '暂无历史任务。上传音频后，可在此查看进度并打开标注页。'));
      return;
    }

    const wrap = el('div', 'jobs-table-wrap');
    const table = el('table', 'jobs-table');
    const thead = el('thead');
    const headRow = el('tr');
    ['音频文件', '状态 / 进度', '说话人数', '音频时长', '耗时', '创建时间', '操作'].forEach((h) => {
      headRow.appendChild(el('th', '', h));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    jobs.forEach((job) => {
      const tr = el('tr');
      const sum = summarize(job);
      const status = sum.status;

      const tdFile = el('td');
      tdFile.appendChild(el('div', 'job-filename', job.filename || job.jobId || '未命名音频'));
      tdFile.appendChild(el('div', 'muted small mono', job.jobId || ''));
      if (sum.isFailed && (job.error || job.message)) {
        tdFile.appendChild(el('div', 'job-error', job.error || job.message));
      } else if (sum.isActive && (job.message || sum.progress.detailText)) {
        tdFile.appendChild(el('div', 'muted small', job.message || sum.progress.detailText));
      }
      tr.appendChild(tdFile);

      const tdStatus = el('td', 'job-status-cell');
      const badge = el('span', 'status-badge', sum.statusLabel);
      badge.dataset.status = sum.isReady ? 'ready' : (sum.isFailed ? 'failed' : (sum.isActive ? 'active' : 'queued'));
      tdStatus.appendChild(badge);
      if (sum.isActive) {
        tdStatus.appendChild(el('div', 'job-brief', sum.briefText));
        const mini = el('div', 'mini-bar' + (sum.progress.mode === 'indeterminate' ? ' indeterminate' : ''));
        const fill = el('div', 'mini-bar-fill');
        if (sum.progress.mode === 'determinate') fill.style.width = sum.progress.barWidthPct + '%';
        mini.appendChild(fill);
        tdStatus.appendChild(mini);
      } else if (sum.isFailed && sum.totalSec !== null) {
        tdStatus.appendChild(el('div', 'job-brief', `失败于「${sum.stageLabel}」`));
      }
      tr.appendChild(tdStatus);

      const kVal = job.speakerCount ?? job.k;
      const kText = kVal === undefined || kVal === null || kVal === ''
        ? '—'
        : (String(kVal) === 'auto' ? '自动' : kVal + ' 人');
      const tdK = el('td');
      tdK.appendChild(el('div', '', kText));
      if (job.sensitivity && SENSITIVITY_LABELS[job.sensitivity]) {
        const sensEl = el('div', 'muted small', '灵敏度：' + SENSITIVITY_LABELS[job.sensitivity]);
        sensEl.title = '分人灵敏度：' + job.sensitivity;
        tdK.appendChild(sensEl);
      }
      tr.appendChild(tdK);
      tr.appendChild(el('td', '', job.duration ? fmtDuration(job.duration) : '—'));

      const tdElapsed = el('td', 'elapsed-cell');
      tdElapsed.textContent = sum.totalSec !== null
        ? (sum.isActive ? '已用 ' : '总耗时 ') + sum.totalShort
        : '—';
      if (sum.totalText) tdElapsed.title = sum.totalText;
      tr.appendChild(tdElapsed);

      tr.appendChild(el('td', 'small muted', fmtDateTime(job.createdAt)));

      const tdAction = el('td');
      if (sum.isReady) {
        const a = el('a', 'btn primary small', '打开标注页');
        a.href = editorUrlFor(job);
        tdAction.appendChild(a);
      } else if (sum.isActive) {
        const b = el('button', 'btn small', state.watchedJobId === job.jobId ? '正在关注' : '查看进度');
        b.type = 'button';
        b.disabled = state.watchedJobId === job.jobId;
        b.onclick = () => {
          watchJob(job.jobId);
          $('activeCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          renderJobs();
        };
        tdAction.appendChild(b);
      } else {
        tdAction.appendChild(el('span', 'muted small', '—'));
      }
      tr.appendChild(tdAction);

      tbody.appendChild(tr);
    });

    table.appendChild(tbody);
    wrap.appendChild(table);
    body.appendChild(wrap);
  }

  // ---------- 事件绑定与初始化 ----------
  function bindEvents() {
    $('dropzone').addEventListener('click', (e) => {
      if (e.target.closest('#btnClearFile')) return;
      $('fileInput').click();
    });
    $('dropzone').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        $('fileInput').click();
      }
    });
    $('fileInput').addEventListener('change', (e) => {
      setFile(e.target.files && e.target.files[0]);
    });
    $('btnClearFile').addEventListener('click', (e) => {
      e.stopPropagation();
      clearFile();
    });

    ['dragenter', 'dragover'].forEach((ev) => {
      $('dropzone').addEventListener(ev, (e) => {
        e.preventDefault();
        $('dropzone').classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      $('dropzone').addEventListener(ev, (e) => {
        e.preventDefault();
        $('dropzone').classList.remove('dragover');
      });
    });
    $('dropzone').addEventListener('drop', (e) => {
      const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
      if (files.length > 1) toast('一次仅处理一个音频，已选择第一个文件');
      if (files[0]) setFile(files[0]);
    });

    $('btnStart').addEventListener('click', startJob);
    $('btnStopWatch').addEventListener('click', () => {
      stopWatching(true);
      toast('已停止页面关注，后台任务仍会继续运行');
      renderJobs();
    });
    $('btnReloadJobs').addEventListener('click', loadJobs);
    $('btnRefreshAll').addEventListener('click', () => {
      loadHealth();
      loadJobs();
      if (state.watchedJobId) pollWatchedJob();
    });
  }

  bindEvents();
  updateStartButton();
  loadHealth();
  loadJobs();
  setInterval(loadHealth, 20000);
})();
