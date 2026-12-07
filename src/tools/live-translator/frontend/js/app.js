/* 004-16 直播翻译台前端逻辑（单页，无构建）
 * 状态：localStorage lt_token(身份) / lt_room(房间) / lt_history(个人历史) / lt_admin(管理员token)
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var LS_TOKEN = 'lt_token', LS_ROOM = 'lt_room', LS_HISTORY = 'lt_history', LS_ADMIN = 'lt_admin';
  var LANG_NAMES = { vi: '越南语', id: '印尼语', th: '泰语', pt: '葡萄牙语', es: '西班牙语', ms: '马来西亚语', en: '英语', zh: '中文' };
  var LANG_ORDER = ['vi', 'id', 'th', 'pt', 'es', 'ms', 'en'];
  var ROLE_NAMES = { escort: '陪玩', commander: '指挥', mentor: '导师', admin: '管理员' };
  var tonesMap = { polite: '礼貌', friendly: '亲切', lively: '活泼' };  // 启动后由 /api/tones 刷新
  var toneKeys = ['plain', 'polite', 'friendly', 'lively'];

  // 内联 SVG 图标（替换 emoji）
  var ICONS = {
    check: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    x: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    copy: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
  };

  var state = {
    token: localStorage.getItem(LS_TOKEN) || '',
    user: null,
    room: JSON.parse(localStorage.getItem(LS_ROOM) || 'null'),
    adminToken: localStorage.getItem(LS_ADMIN) || '',
    lastSince: '',
    msgTimers: [],
    lastResult: '',
    lastSource: null,
    lastBack: '',
    lastProfanity: false,
    lastTerms: [],
    lang: 'vi',
    tone: '',   // 空=跟随语气栏第一项（管理员可在管理面板置顶「普通」）
    dir: 'from_zh',
    engine: 'deepseek',   // 左栏主引擎：deepseek | qwen
    cmp: 'off',           // 对比：off | other 双模型 | polish 双语润色
    pendingCol: 'main',   // 将采用哪栏提交：main | cmp
    pending: null,        // 被采用栏的 {result, back, profanity, terms}
    lastMain: null,       // 左栏最新数据
    cmpResult: '',
    lastCmp: null
  };

  function engineName(e) { return e === 'qwen' ? '千问 MT' : 'DeepSeek'; }

  // 右栏标题：双模型=另一引擎名；双语=当前主引擎润色版
  function cmpTitle() {
    if (state.cmp === 'polish') return engineName(state.engine) + ' 润色版 · 双语';
    if (state.cmp === 'other') return engineName(state.engine === 'qwen' ? 'deepseek' : 'qwen') + ' · 对比';
    return '对比译文';
  }

  var tonesRetry = 0;
  function loadTones() {
    return api('api/tones').then(function (d) {
      tonesRetry = 0;
      toneKeys = d.tones.map(function (t) {
        tonesMap[t.key] = t.name;
        return t.key;
      });
      renderToneChips();
    }).catch(function () {
      tonesRetry += 1;
      if (tonesRetry <= 5) setTimeout(loadTones, 2000);   // 失败静默重试，最多 5 次
    });
  }

  /* ---------- 芯片式选择（语言/语气，点按即选） ---------- */

  function renderLangChips(roomLangs) {
    var box = $('lang-chips');
    var langs = (roomLangs && roomLangs.length ? roomLangs : LANG_ORDER);
    if (langs.indexOf(state.lang) < 0) state.lang = langs[0];
    box.innerHTML = '';
    langs.forEach(function (code) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip' + (code === state.lang ? ' active' : '');
      chip.textContent = LANG_NAMES[code] || code;
      chip.addEventListener('click', function () {
        state.lang = code;
        renderLangChips(roomLangs);
        renderPresets();                                 // 侧栏角色译文按语言刷新
        translateNow({ silent: true, force: true });   // 换语言立即重译
      });
      box.appendChild(chip);
    });
  }

  function renderToneChips() {
    var box = $('tone-chips');
    if (!box) return;
    if (toneKeys.indexOf(state.tone) < 0) state.tone = toneKeys[0];
    box.innerHTML = '';
    toneKeys.forEach(function (key) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      var col = toneColor(key);   // 每个语气固定一种颜色（按 key 哈希，顺序变化不变色）
      chip.style.borderColor = col.c;
      if (key === state.tone) {
        chip.classList.add('active');
        chip.style.background = col.c;
        chip.style.color = col.t;
        chip.style.fontWeight = '700';
      } else {
        chip.style.background = 'transparent';
        chip.style.color = col.c;
      }
      chip.textContent = tonesMap[key] || key;
      chip.addEventListener('click', function () {
        state.tone = key;
        renderToneChips();
        translateNow({ silent: true, force: true });   // 换语气立即重译
      });
      box.appendChild(chip);
    });
  }

  /* 语气配色板： border/填充色 + 填充时的文字对比色（深浅色主题通用） */
  var TONE_COLORS = [
    { c: '#6cb6ff', t: '#06121f' }, { c: '#ffd166', t: '#241c00' },
    { c: '#3fb68b', t: '#06110d' }, { c: '#b48ce8', t: '#150a24' },
    { c: '#e8833f', t: '#1f0e02' }, { c: '#e56b9a', t: '#23060f' },
    { c: '#5ad0d0', t: '#06302f' }, { c: '#a3be4c', t: '#1e2605' }
  ];
  function toneColor(key) {
    var h = 0;
    for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return TONE_COLORS[h % TONE_COLORS.length];
  }

  /* ---------- 注册页文案随审批开关联动 ---------- */

  function refreshAuthMode() {
    return api('api/settings').then(function (d) {
      state.approvalOff = !d.approval_enabled;
      if (state.approvalOff) {
        $('auth-title').textContent = '创建昵称，开始使用';
        $('auth-desc').textContent = '昵称即账号：输入 2-8 个汉字即可直接使用，本浏览器会永久记住登录态。';
        $('reg-note-wrap').classList.add('hidden');
        $('btn-register').textContent = '开始使用';
      } else {
        $('auth-title').textContent = '申请使用资格';
        $('auth-desc').textContent = '昵称即账号，需审批通过后使用：陪玩由指挥或导师审批，指挥由导师审批，导师由管理员审批。本浏览器会永久记住登录态。';
        $('reg-note-wrap').classList.remove('hidden');
        $('btn-register').textContent = '提交申请';
      }
      toggleCommanderSelect();
    }).catch(function () {});
  }

  /* ---------- 开房页：语言预设（多选，默认全不选） ---------- */

  var roomPreset = null;   // {exists, langs} 口令查前结果
  var lookupTimer = null;

  function renderRoomLangChips() {
    var box = $('room-lang-chips');
    box.innerHTML = '';
    LANG_ORDER.forEach(function (code) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';   // 默认全不选，由开房人按需勾选
      chip.dataset.lang = code;
      chip.textContent = LANG_NAMES[code] || code;
      chip.addEventListener('click', function () {
        chip.classList.toggle('active');
      });
      box.appendChild(chip);
    });
  }

  function updateRoomLangArea() {
    var box = $('room-lang-chips');
    var hint = $('room-lang-hint');
    if (roomPreset && roomPreset.exists && roomPreset.langs) {
      box.innerHTML = roomPreset.langs.map(function (code) {
        return '<span class="chip active locked">' + esc(LANG_NAMES[code] || code) + '</span>';
      }).join('');
      hint.textContent = '该房间已由房主预设语言，遵循房主设置，不可修改';
    } else if (roomPreset && roomPreset.exists) {
      box.innerHTML = '';
      hint.textContent = '该房间未预设语言（旧房间），进入后可用全部语言';
    } else {
      renderRoomLangChips();
      hint.textContent = '你是开房人：按需勾选，至少一种';
    }
  }

  function lookupRoomPreset() {
    var pass = $('room-pass').value.trim();
    if (pass.length < 4) {
      roomPreset = null;
      updateRoomLangArea();
      return;
    }
    api('api/rooms/lookup?token=' + encodeURIComponent(state.token) +
        '&passphrase=' + encodeURIComponent(pass)).then(function (d) {
      if ($('room-pass').value.trim() !== pass) return;  // 输入已变，丢弃
      roomPreset = d;
      updateRoomLangArea();
    }).catch(function () {});
  }

  function selectedRoomLangs() {
    return Array.prototype.map.call(
      document.querySelectorAll('#room-lang-chips .chip.active'),
      function (c) { return c.dataset.lang; });
  }

  function applyThemeIcon() {
    var light = document.documentElement.dataset.theme === 'light';
    document.querySelector('.icon-sun').classList.toggle('hidden', !light);
    document.querySelector('.icon-moon').classList.toggle('hidden', light);
  }

  function toggleTheme() {
    var next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('lt_theme', next); } catch (e) {}
    applyThemeIcon();
  }

  /* ---------- 基础工具 ---------- */

  function api(path, opts) {
    opts = opts || {};
    opts.headers = { 'Content-Type': 'application/json' };
    if (opts.body) opts.body = JSON.stringify(opts.body);
    return fetch(path, opts).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error(data.error || ('请求失败 ' + r.status));
        return data;
      });
    });
  }

  function toast(msg, isError) {
    var el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    $('toasts').appendChild(el);
    setTimeout(function () { el.remove(); }, 2600);
  }

  function copyText(text) {
    // HTTP 环境（非安全上下文）navigator.clipboard 不可用：
    // 优先 execCommand 兜底（页面聚焦时可靠），失败再试 clipboard API。
    // 复制用的临时 textarea 会抢焦点：操作前后保存/恢复输入框焦点与光标。
    var prevActive = document.activeElement;
    var prevStart = prevActive && 'selectionStart' in prevActive ? prevActive.selectionStart : null;
    var prevEnd = prevActive && 'selectionEnd' in prevActive ? prevActive.selectionEnd : null;
    var restoreFocus = function () {
      if (prevActive && prevActive.id === 't-input' && document.body.contains(prevActive)) {
        prevActive.focus();
        if (prevStart !== null) {
          try { prevActive.setSelectionRange(prevStart, prevEnd); } catch (e) {}
        }
      }
    };
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      ta.remove();
      restoreFocus();
      if (ok) return Promise.resolve();
    } catch (e) { /* fallthrough */ }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { restoreFocus(); });
    }
    return Promise.reject(new Error('当前浏览器不支持自动复制'));
  }

  var TIP_SELECTOR = '.pt-main, .pt-badge, .char-main b, .char-trans';
  var tipEl = null;
  function hideTip() { if (tipEl) tipEl.style.display = 'none'; }
  function ensureTip() {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.className = 'ui-tip';
      document.body.appendChild(tipEl);
    }
    return tipEl;
  }
  function isClipped(el) {
    return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
  }
  // 事件委托：mouseover 即时出提示，无延迟；只有截断元素才触发
  document.addEventListener('mouseover', function (e) {
    var t = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (!t || !isClipped(t)) { hideTip(); return; }
    var tip = ensureTip();
    tip.textContent = t.textContent;   // line-clamp 只裁视觉，DOM 文本完整
    tip.style.display = 'block';
    var r = t.getBoundingClientRect();
    var tw = tip.offsetWidth, th = tip.offsetHeight;
    var x = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - 8));
    var y = r.top - th - 8;
    if (y < 8) y = r.bottom + 8;   // 上方放不下放下方
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  });
  document.addEventListener('mouseout', function (e) {
    var t = e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (t) hideTip();
  });
  window.addEventListener('scroll', hideTip, true);
  document.addEventListener('click', hideTip);

  /* 模型判定标签：群体蔑称/敏感/性脏话=红「侮辱」（严厉打击）；个体贬损/羞辱/威胁/粗俗=黄「敏感」 */
  function profTagOf(m) {
    if (!m.profanity) return '';
    var red = (m.prof_category === '群体蔑称' || m.prof_category === '敏感' || m.prof_category === '性脏话');
    return '<span class="msg-tag sev-tag' + (red ? ' hot' : '') + '">' +
      (red ? '模型判定侮辱' : '模型判定敏感') + '</span>';
  }

  function esc(s) {
    var d = document.createElement('div');
    d.textContent = s == null ? '' : String(s);
    return d.innerHTML;
  }

  function clearTimers() {
    state.msgTimers.forEach(clearInterval);
    state.msgTimers = [];
  }
  function every(fn, ms) { state.msgTimers.push(setInterval(fn, ms)); }

  /* ---------- 视图切换 ---------- */

  var VIEWS = ['view-auth', 'view-pending', 'view-room', 'view-main', 'view-offline'];
  function show(view) {
    VIEWS.forEach(function (v) { $(v).classList.toggle('hidden', v !== view); });
    $('topbar').classList.toggle('hidden', view === 'view-auth');
  }

  function renderTopbar() {
    if (!state.user) return;
    var u = state.user;
    $('tb-user').innerHTML = esc(u.nickname) +
      '<span class="role-tag role-' + u.role + '">' + (ROLE_NAMES[u.role] || u.role) + '</span>';
    var canReview = (u.role === 'commander' || u.role === 'mentor') && u.status === 'approved';
    $('btn-inbox').classList.toggle('hidden', !canReview);
    $('btn-admin').classList.toggle('hidden', u.role !== 'admin');
    $('btn-glossary').classList.toggle('hidden', u.role !== 'admin');
    $('btn-rename').classList.toggle('hidden', u.role === 'admin' || u.status !== 'approved');
    $('btn-tones').classList.toggle('hidden', u.status !== 'approved');
    $('btn-demo').classList.toggle('hidden', u.status !== 'approved');
    if (state.room && u.status === 'approved') {
      $('tb-room').textContent = state.room.name;
      $('tb-room').classList.remove('hidden');
      $('btn-switch-room').classList.remove('hidden');
    } else {
      $('tb-room').classList.add('hidden');
      $('btn-switch-room').classList.add('hidden');
    }
  }

  /* ---------- 身份流程 ---------- */

  function boot() {
    clearTimers();
    if (!state.token) {
      show('view-auth'); loadCommanders(); refreshAuthMode();
      return;
    }
    api('api/me?token=' + encodeURIComponent(state.token)).then(function (d) {
      state.user = d.user;
      if (d.user.must_rename) { showMustRename(); return; }   // 强制改名：全站封锁，只放行改名
      if (d.user.status === 'approved') {
        renderTopbar();
        if (state.room) { enterMain(); } else { show('view-room'); }
      } else {
        showPending();
        every(pollMe, 8000);
      }
    }).catch(function (e) {
      if (e instanceof TypeError) {
        // 网络/服务不可达（含部署重启窗口）：保留登录态，给重试入口
        show('view-offline');
      } else {
        // 401：token 已被轮换或过期，才清理
        localStorage.removeItem(LS_TOKEN);
        state.token = '';
        show('view-auth');
        loadCommanders();
      }
    });
  }

  /* ---------- 强制改名弹窗（不可关闭） ---------- */

  function showMustRename() {
    renderTopbar();
    show('view-room');           // 底视图兜底（内容仍被 overlay 遮蔽）
    $('mr-name').value = '';
    $('overlay-must-rename').classList.remove('hidden');
  }

  $('mr-save').addEventListener('click', function () {
    var name = $('mr-name').value.trim();
    if (!/^[\u4e00-\u9fff]{2,8}$/.test(name)) { toast('昵称需为 2-8 个汉字', true); return; }
    $('mr-save').disabled = true;
    api('api/me/nickname', { method: 'PUT', body: { token: state.token, nickname: name } })
      .then(function (d) {
        state.user = d.user;
        $('overlay-must-rename').classList.add('hidden');
        toast('昵称已更新：' + d.user.nickname);
        boot();
      })
      .catch(function (e) { toast(e.message, true); })
      .finally(function () { $('mr-save').disabled = false; });
  });

  function pollMe() {
    api('api/me?token=' + encodeURIComponent(state.token)).then(function (d) {
      state.user = d.user;
      if (d.user.status === 'approved') {
        toast('审批已通过，可以开始使用了');
        boot();
      } else if (d.user.status === 'rejected') {
        showPending();
      }
    }).catch(function () { /* 网络波动忽略 */ });
  }

  function showPending() {
    show('view-pending');
    $('pending-nickname').textContent = state.user ? state.user.nickname : '';
    var rejected = state.user && state.user.status === 'rejected';
    $('pending-status').textContent = rejected ? '申请被驳回' : '状态轮询中，通过后自动进入……';
    $('pending-reason').classList.toggle('hidden', !rejected || !state.user.reject_reason);
    if (rejected) $('pending-reason').textContent = '驳回原因：' + state.user.reject_reason;
    $('btn-reapply').classList.toggle('hidden', !rejected);
  }

  function loadCommanders() {
    api('api/commanders').then(function (d) {
      var sel = $('reg-commander');
      sel.innerHTML = '<option value="mentor">由导师审批（任一导师）</option>' +
        d.commanders.map(function (c) {
          return '<option value="' + c.id + '">指挥：' + esc(c.nickname) + '</option>';
        }).join('');
    }).catch(function () {});
  }

  function toggleCommanderSelect() {
    var role = document.querySelector('input[name=role]:checked').value;
    $('reg-commander-wrap').classList.toggle('hidden',
      role !== 'escort' || state.approvalOff === true);
  }

  /* ---------- 房间 ---------- */

  function joinRoomWithPassphrase(pass, presetExists, token) {
    var body = { token: token || state.token, passphrase: pass };
    if (presetExists) {
      body.langs = undefined;   // 已存在房间：遵循房主预设，不带 langs
    } else {
      var langs = selectedRoomLangs();
      if (!langs.length) { toast('请至少选择一种本房间支持的语言', true); return Promise.resolve(); }
      body.langs = langs;
    }
    return api('api/rooms/join', {
      method: 'POST',
      body: body
    }).then(function (d) {
      state.room = { room_id: d.room_id, name: d.room_name, langs: d.langs };
      localStorage.setItem(LS_ROOM, JSON.stringify(state.room));
      state.lastSince = '';
      renderTopbar();
      enterMain();
      toast('已进入 ' + d.room_name);
    });
  }

  function joinRoom() {
    var pass = $('room-pass').value.trim();
    if (pass.length < 4) { toast('口令至少 4 位', true); return; }
    joinRoomWithPassphrase(pass, roomPreset && roomPreset.exists)
      .catch(function (e) { toast(e.message, true); });
  }

  function enterMain() {
    show('view-main');
    $('room-messages').innerHTML = '';
    $('t-input').value = '';                    // 防浏览器表单恢复带入旧内容
    if (state.token) refreshMyTonesChips();     // 兜底：登录/恢复后进主界面必拉个人语气
    renderLangChips(state.room ? state.room.langs : null);
    renderToneChips();
    setResultState('empty');
    roomPresets = [];
    renderPresets([]);
    pollMessages();                       // 立即拉一次
    every(pollMessages, 2000);            // 房间共享历史 2s 轮询
    every(pollBadge, 15000);              // 收件箱角标 15s
    pollBadge();
  }

  function leaveRoom() {
    state.room = null;
    localStorage.removeItem(LS_ROOM);
    clearTimers();
    renderTopbar();
    show('view-room');
  }

  /* ---------- 房间消息 ---------- */

  function pollMessages() {
    if (!state.room) return;
    var url = 'api/rooms/' + state.room.room_id + '/messages?token=' +
      encodeURIComponent(state.token) + '&since=' + encodeURIComponent(state.lastSince);
    api(url).then(function (d) {
      $('room-poll-status').textContent = '· 实时同步中';
      d.messages.forEach(appendMessage);
      if (d.messages.length) {
        state.lastSince = d.messages[d.messages.length - 1].created_at;
      }
      if (d.langs && state.room && !state.room.langs) {
        // 旧房间本地无预设数据：从轮询收敛语言空间
        state.room.langs = d.langs;
        localStorage.setItem(LS_ROOM, JSON.stringify(state.room));
        renderLangChips(d.langs);
      }
      if (d.presets) renderPresets(d.presets);
      renderOnline(d.online || []);
    }).catch(function () {
      $('room-poll-status').textContent = '· 同步中断，重试中';
    });
  }

  function renderOnline(online) {
    var el = $('room-online');
    if (!online.length) {
      el.textContent = '';
      return;
    }
    el.textContent = '· 在线：' + online.join('、') + '（' + online.length + '人）';
  }

  function appendMessage(m) {
    var list = $('room-messages');
    if (list.querySelector('[data-mid="' + m.id + '"]')) return;
    var own = state.user && m.user_nickname === state.user.nickname;
    var div = document.createElement('div');
    div.className = 'msg' + (own ? ' own' : '') + (m.target_lang === 'zh' ? ' m-zh' : '');
    div.dataset.mid = m.id;
    // 分级警示标签（按 tier·nature 去重，别发红色）
    var sevTags = [];
    (m.sensitive || []).forEach(function (s) {
      var tag = s.tier + '·' + s.nature;
      if (sevTags.indexOf(tag) < 0) sevTags.push(tag);
    });
    div.innerHTML =
      '<div class="msg-head"><span class="msg-nick">' + esc(m.user_nickname) + '</span>' +
      '<span class="msg-tag">' + esc(LANG_NAMES[m.target_lang] || m.target_lang) + '</span>' +
      '<span class="msg-tag">' + esc(tonesMap[m.tone] || m.tone) + '</span>' +
      sevTags.map(function (tag) {
        return '<span class="msg-tag sev-tag' + (tag.indexOf('别发') === 0 ? ' hot' : '') + '">' + esc(tag) + '</span>';
      }).join('') +
      (m.profanity && !sevTags.length ? profTagOf(m) : '') +
      (m.target_lang === 'zh' ? '<span class="msg-tag dir-tag">译回中文</span>' : '') +
      '<span>' + esc(m.created_at) + '</span>' +
      '<button class="msg-copy">' + ICONS.copy + ' 复制译文</button></div>' +
      '<div class="msg-result">' + esc(m.result_text) + '</div>' +
      '<div class="msg-sub"><span class="lbl">原文</span> ' + esc(m.source_text) +
      (m.back_text ? ' <button class="msg-back-toggle" type="button">回译 ▾</button>' : '') + '</div>' +
      (m.back_text ? '<div class="msg-back hidden">' + esc(m.back_text) + '</div>' : '');
    var backToggle = div.querySelector('.msg-back-toggle');
    if (backToggle) {
      backToggle.addEventListener('click', function () {
        var back = div.querySelector('.msg-back');
        var show = back.classList.toggle('hidden');
        backToggle.textContent = show ? '回译 ▾' : '回译 ▴';
      });
    }
    div.querySelector('.msg-copy').addEventListener('click', function () {
      copyText(m.result_text).then(function () { toast('已复制'); })
        .catch(function () { toast('复制失败', true); });
    });
    list.insertBefore(div, list.firstChild);   // 倒序：最新记录在最上面
  }

  /* ---------- 翻译 ---------- */

  /* ---------- 翻译：停顿自动翻译（谷歌式）+ 回车存房间 ---------- */

  var debounceTimer = null, retryTimer = null, translateSeq = 0;

  function currentInput() { return $('t-input').value.trim(); }

  var DOTS_HTML = '<span class="t-dots"><i>·</i><i>·</i><i>·</i></span>';

  function setResultState(mode) {
    var textEl = $('t-result-text');
    if (mode === 'loading') {
      textEl.innerHTML = DOTS_HTML;
      textEl.className = '';
    } else if (mode === 'empty') {
      textEl.innerHTML = '译文将显示在这里';
      textEl.className = 't-placeholder';
      $('t-status').textContent = '';
    }
    if (mode !== 'done') {
      $('t-back').classList.add('hidden');
      $('t-warn').classList.add('hidden');
      $('t-terms').classList.add('hidden');
      // 对比栏同步复位
      $('c-btn-copy').disabled = true;
      if (state.cmp !== 'off') {
        $('c-result-text').innerHTML = mode === 'loading' ? DOTS_HTML : '对比译文将显示在这里';
        $('c-result-text').className = mode === 'loading' ? '' : 't-placeholder';
        $('c-back').classList.add('hidden');
        $('c-warn').classList.add('hidden');
        $('c-terms').classList.add('hidden');
      }
    }
    var hasResult = mode === 'done';
    $('btn-copy').disabled = !hasResult;
  }

  function recLang() { return state.dir === 'to_zh' ? 'zh' : state.lang; }  // 记录用目标语言

  function langAllowed() {
    // 房间预设约束：中→外限制目标语，外→中限制源语言
    if (state.room && state.room.langs &&
        state.room.langs.indexOf(state.lang) < 0) {
      $('t-status').textContent = '该房间未开启「' + (LANG_NAMES[state.lang] || state.lang) +
        '」，请换语言或联系开房人';
      return false;
    }
    return true;
  }

  function applyDirUI() {
    var toZh = state.dir === 'to_zh';
    $('lang-label').textContent = toZh ? '译自' : '译成';
    $('tone-chips').closest('.pick-row').classList.toggle('hidden', toZh);
    $('dir-from-zh').classList.toggle('active', !toZh);
    $('dir-to-zh').classList.toggle('active', toZh);
    $('t-result').classList.toggle('dir-to-zh', toZh);
    $('t-back').classList.toggle('dir-to-zh', toZh);
    $('c-result').classList.toggle('dir-to-zh', toZh);
    $('c-back').classList.toggle('dir-to-zh', toZh);
    $('t-input').classList.toggle('dir-to-zh', toZh);   // 输入框方向色标
    $('t-input').setAttribute('placeholder', toZh
      ? '输入外语（如越南语），停顿翻译成中文'
      : '输入中文，停顿实时预览；回车 = 复制 + 存入房间');
    translateNow({ silent: true, force: true });
  }

  function renderResult(text, d, statusMsg) {
    state.lastSource = text;
    state.lastResult = d.result;
    state.lastBack = d.back;
    state.lastProfanity = d.profanity;
    state.lastTerms = d.terms || [];
    state.lastSensitive = d.sensitive || [];
    state.lastMain = { result: d.result, back: d.back, profanity: d.profanity,
                       prof_category: d.prof_category || null,
                       terms: d.terms, sensitive: d.sensitive || [] };
    $('main-title').textContent = engineName(state.engine) + ' · 主译文';
    $('t-status').textContent = statusMsg;
    $('t-result-text').textContent = d.result;
    $('t-result-text').className = '';
    $('btn-copy').disabled = false;
    adoptCol('main', true);   // 新译文到达，默认采用左栏
    if (d.back) {
      $('t-back-text').textContent = d.back;
      $('t-back').classList.remove('hidden');
    } else {
      $('t-back').classList.add('hidden');
    }
    // 敏感警告：定级只看译文（实际发送的内容）；原文命中降级为参考提示，
    // 软化后译文干净即回琥珀黄「可发」，不再红
    var warnLines = [];
    if (d.reason) warnLines.push('模型判定：' + d.reason);
    var resHits = [], srcHits = [];
    (d.sensitive || []).forEach(function (m) {
      (m.where === 'result' ? resHits : srcHits).push(m);
    });
    resHits.forEach(function (m) {
      warnLines.push('译文命中「' + m.word + '」(' + m.tier + '·' + m.nature + ')');
    });
    srcHits.forEach(function (m) {
      warnLines.push(resHits.length
        ? '原文「' + m.word + '」(' + m.nature + ')，已带入译文'
        : '原文含「' + m.word + '」(' + m.nature + ')，当前译文未带入，可发');
    });
    if (!resHits.length && !srcHits.length && d.profanity) warnLines.push('模型判定译文含侮辱/敏感表达');
    var worst = 0;   // 0 = 译文干净，仅原文参考
    if (resHits.length) worst = 1;
    resHits.forEach(function (m) {
      if (m.tier === '别发') worst = 2;
    });
    if (d.profanity) {
      // 模型判侮辱：群体蔑称/敏感/性脏话升红（严厉打击）；个体贬损/羞辱/威胁/粗俗为黄（特定场景可接受）
      var pcat = d.prof_category || '';
      worst = Math.max(worst, (pcat === '群体蔑称' || pcat === '敏感' || pcat === '性脏话') ? 2 : 1);
    }
    var canSoften = false, hardBlock = false;
    (resHits.length ? resHits : srcHits).forEach(function (m) {
      if (m.nature !== '敏感词') canSoften = true;
      else hardBlock = true;
    });
    if (d.profanity) canSoften = true;   // 模型判侮辱也允许软化重译
    if (hardBlock && resHits.length) warnLines.push('敏感词内容软化无效，请删除或整句重写');
    var sevNames = { 0: '可发', 1: '软化后发', 2: '别发' };
    $('t-warn-text').textContent = (warnLines.length ? sevNames[worst] + '：' : '') + warnLines.join('；');
    $('t-warn').className = 't-warn sev-' + worst + (warnLines.length ? '' : ' hidden');
    // 译文已干净（仅原文参考）时不再提供软化：没有可软化的对象
    $('btn-soften').classList.toggle('hidden', !warnLines.length || !canSoften || worst === 0);
    if (d.terms && d.terms.length) {
      $('t-terms-list').innerHTML = d.terms.map(function (t) {
        return '<span class="term-chip">' + esc(t.src) + '<b>⇄</b>' + esc(t.dst) + '</span>';
      }).join('');
      $('t-terms').classList.remove('hidden');
    } else {
      $('t-terms').classList.add('hidden');
    }
    saveHistory(text, state.pending.result, recLang(), state.tone, state.pending.back, state.pending.profanity);
    renderCmp(d.cmp !== undefined ? d.cmp : state.lastCmp);
  }

  // 采用某栏作为提交对象：点击译文框即采用；回车/复制/房间历史一律走被采用栏
  function adoptCol(col, silent) {
    var d = col === 'cmp' ? state.lastCmp : state.lastMain;
    if (!d || d.error || !d.result) return;
    state.pendingCol = col;
    state.pending = { result: d.result, back: d.back, profanity: d.profanity,
                      prof_category: d.prof_category || null, terms: d.terms };
    $('main-col').classList.toggle('adopted', col === 'main');
    $('cmp-col').classList.toggle('adopted', col === 'cmp');
    $('main-adopt').textContent = col === 'main' ? '✓ 将提交' : '点击译文采用';
    $('cmp-adopt').textContent = col === 'cmp' ? '✓ 将提交' : '点击译文采用';
    $('main-adopt').classList.toggle('on', col === 'main');
    $('cmp-adopt').classList.toggle('on', col === 'cmp');
  }

  // 对比栏渲染：主请求内第二引擎结果；哪栏进历史由「采用」决定
  function renderCmp(c) {
    if (state.cmp === 'off') return;
    $('cmp-title').textContent = cmpTitle();
    if (!c) {
      $('c-result-text').textContent = '对比译文将显示在这里';
      $('c-result-text').className = 't-placeholder';
      $('c-btn-copy').disabled = true;
      return;
    }
    if (c.error) {
      state.lastCmp = null;
      $('c-result-text').textContent = '对比失败：' + c.error;
      $('c-result-text').className = 't-placeholder';
      $('c-btn-copy').disabled = true;
      $('c-back').classList.add('hidden');
      return;
    }
    state.cmpResult = c.result;
    state.lastCmp = c;
    // 新结果到达：右栏采用状态失效，重置回左栏
    adoptCol('main', true);
    $('c-result-text').textContent = c.result;
    $('c-result-text').className = '';
    $('c-btn-copy').disabled = false;
    if (c.back) {
      $('c-back-text').textContent = c.back;
      $('c-back').classList.remove('hidden');
    } else {
      $('c-back').classList.add('hidden');
    }
    // 对比栏敏感明细：同样只看译文命中定级
    var cLines = [];
    if (c.reason) cLines.push('模型判定：' + c.reason);
    var cRes = [], cSrc = [];
    (c.sensitive || []).forEach(function (m) {
      (m.where === 'result' ? cRes : cSrc).push(m);
    });
    cRes.forEach(function (m) {
      cLines.push('译文命中「' + m.word + '」(' + m.tier + '·' + m.nature + ')');
    });
    cSrc.forEach(function (m) {
      cLines.push('原文「' + m.word + '」(' + m.nature + ')');
    });
    if (!cRes.length && !cSrc.length && c.profanity) cLines.push('模型判定译文含粗俗/敏感表达');
    var cWorst = cRes.length || c.profanity ? 1 : 0;
    cRes.forEach(function (m) {
      if (m.tier === '别发') cWorst = 2;
    });
    var cSevNames = { 0: '可发', 1: '软化后发', 2: '别发' };
    $('c-warn-text').textContent = (cLines.length ? cSevNames[cWorst] + '：' : '') + cLines.join('；');
    $('c-warn').className = 't-warn sev-' + cWorst + (cLines.length ? '' : ' hidden');
    if (c.terms && c.terms.length) {
      $('c-terms-list').innerHTML = c.terms.map(function (t) {
        return '<span class="term-chip">' + esc(t.src) + '<b>⇄</b>' + esc(t.dst) + '</span>';
      }).join('');
      $('c-terms').classList.remove('hidden');
    } else {
      $('c-terms').classList.add('hidden');
    }
  }

  // 换委婉说法重译：命中敏感词或模型判定时，一键软化译文
  function softenRetranslate() {
    var text = currentInput();
    if (!text) return;
    setResultState('loading');
    var seq = ++translateSeq;
    var attempt = function (tried) {
      $('t-status').textContent = '换委婉说法重译中…';
      api('api/translate', {
        method: 'POST',
        body: { token: state.token, text: text, target_lang: state.lang, tone: state.tone,
                direction: state.dir, engine: state.engine, compare: state.cmp, soften: true,
                room_id: state.room ? state.room.room_id : undefined }
      }).then(function (d) {
        if (seq !== translateSeq) return;
        renderResult(text, d, '已换委婉说法');
      }).catch(function (e) {
        if (seq !== translateSeq) return;
        // 与主翻译一致的限流重试：间隔 ≥1.1s，最多 3 次
        if (e.message && e.message.indexOf('太频繁') >= 0 && tried < 3) {
          $('t-status').textContent = '软化排队中…';
          clearTimeout(retryTimer);
          retryTimer = setTimeout(function () { attempt(tried + 1); }, 1100);
        } else {
          $('t-status').textContent = '软化重译失败：' + e.message;
          setResultState('empty');
        }
      });
    };
    attempt(0);
  }

  function translateNow(opts) {
    opts = opts || {};
    var text = currentInput();
    if (!text) {
      state.lastSource = null;
      setResultState('empty');
      return;
    }
    if (!opts.force && text === state.lastSource && state.lastResult) return;  // 无变化
    if (!langAllowed()) return;
    setResultState('loading');
    $('t-status').textContent = '翻译中…';
    var seq = ++translateSeq;   // 序号守卫：丢弃过期响应，保证界面是最新输入的完整译文
    var reqPromise = api('api/translate', {
      method: 'POST',
      body: { token: state.token, text: text, target_lang: state.lang, tone: state.tone, direction: state.dir, engine: state.engine, compare: state.cmp,
              room_id: state.room ? state.room.room_id : undefined }
    });
    // 记录进行中请求：回车发送时若同文本可直接复用，不重复翻译
    state.inflight = { text: text, promise: reqPromise };
    reqPromise.then(function (d) {
      if (state.inflight && state.inflight.promise === reqPromise) state.inflight = null;
      if (seq !== translateSeq) return;  // 已有更新的请求
      renderResult(text, d, state.dir === 'to_zh' ? '实时预览 · 回车复制并存入房间' : '实时预览 · 回车复制并存入房间');
    }).catch(function (e) {
      if (state.inflight && state.inflight.promise === reqPromise) state.inflight = null;
      if (seq !== translateSeq) return;  // 过期请求的错误不再处理
      if (e.message && e.message.indexOf('太频繁') >= 0) {
        // 限流重试：间隔必须 ≥1.1s（限流窗口 1s），最多 3 次，避免无限 429 死循环
        clearTimeout(retryTimer);
        var tried = (opts._retry || 0) + 1;
        if (tried <= 3) {
          retryTimer = setTimeout(function () {
            translateNow({ silent: true, force: true, _retry: tried });
          }, 1100);
          $('t-status').textContent = '翻译排队中…';
        } else {
          $('t-status').textContent = '翻译繁忙，请稍候再输入';
          setResultState('empty');   // 清掉三点，避免 perpetual loading
        }
      } else {
        $('t-status').textContent = '翻译失败：' + e.message;
        setResultState('empty');     // 出错也清三点
      }
    });
  }

  function scheduleAutoTranslate() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { translateNow({ silent: true }); }, 400);
  }

  /* ---------- 回车/复制按钮 = 发送：复制 + 存房间 + 清空 ---------- */

  function clearAfterSend(msg) {
    $('t-input').value = '';
    state.lastSource = null;
    $('t-status').textContent = msg;
    setResultState('empty');
    $('t-input').focus();
  }

  // 双击译文框：先采用该栏，再走统一提交流程（复制 + 存房间 + 清空）
  function dblSubmit(col) {
    var text = currentInput();
    if (!text || text !== state.lastSource || !state.lastResult) return;  // 无当前译文不动作
    adoptCol(col);
    if (!state.pending) return;
    sendCurrent();   // 缓存命中分支直接提交被采用栏
  }

  function sendCurrent() {
    var text = currentInput();
    if (!text) return;
    if (!langAllowed()) return;
    var commit = function (d) {
      saveHistory(text, d.result, recLang(), state.tone, d.back, d.profanity);
      copyText(d.result).then(function () {
        $('t-status').textContent = '已复制并存入房间记录';
      }).catch(function (e) {
        $('t-status').textContent = '存入房间成功，但复制失败：' + e.message;
      });
      if (!state.room) {
        clearAfterSend('已复制（未进入房间，不共享）');
        return;
      }
      api('api/rooms/' + state.room.room_id + '/messages', {
        method: 'POST',
        body: {
          token: state.token,
          source_text: text, result_text: d.result,
          back_text: d.back || undefined, profanity: d.profanity,
          prof_category: d.prof_category || undefined,
          tone: state.tone, target_lang: recLang()
        }
      }).then(function (r) {
        appendMessage(r.message);
        if (r.presets) roomPresets = r.presets;   // 名称译文学习结果随响应下发
        clearAfterSend('已复制并存入房间记录');
        renderPresets();
      }).catch(function (e) {
        toast('房间记录保存失败：' + e.message, true);
      });
    };
    if (text === state.lastSource && state.pending) {
      commit(state.pending);   // 提交被「采用」的那栏（可能为右栏）
    } else if (state.inflight && state.inflight.text === text) {
      // 同文本预览请求进行中：直接复用其响应，不重复翻译（省一次完整请求）
      $('t-status').textContent = '翻译中…完成后自动复制并存入房间';
      state.inflight.promise.then(commit).catch(function (e) { toast(e.message, true); });
    } else {
      $('t-status').textContent = '翻译中…完成后自动复制并存入房间';
      api('api/translate', {
        method: 'POST',
        body: { token: state.token, text: text, target_lang: state.lang, tone: state.tone, direction: state.dir, engine: state.engine }
      }).then(commit).catch(function (e) { toast(e.message, true); });
    }
  }

  /* ---------- 收件箱 ---------- */

  function reviewerToken() {
    return (state.user && state.user.role === 'admin' && state.adminToken) ? state.adminToken : state.token;
  }

  function pollBadge() {
    if (!state.user) return;
    var canReview = (state.user.role === 'commander' || state.user.role === 'mentor') &&
      state.user.status === 'approved' || state.user.role === 'admin';
    if (!canReview) return;
    var token = reviewerToken();
    if (!token) return;
    api('api/applications/pending-count?token=' + encodeURIComponent(token))
      .then(function (d) {
        var b = $('inbox-badge');
        b.textContent = d.count;
        b.classList.toggle('hidden', !d.count);
        var ab = $('admin-app-badge');
        if (ab) { ab.textContent = d.count; ab.classList.toggle('hidden', !d.count); }
      }).catch(function () {});
  }

  function openInbox() {
    $('overlay-inbox').classList.remove('hidden');
    loadInbox($('inbox-list'), false);
  }

  function loadInbox(container, isAdminView) {
    container.innerHTML = '<div class="empty">加载中…</div>';
    api('api/applications?token=' + encodeURIComponent(reviewerToken()))
      .then(function (d) {
        if (!d.applications.length) {
          container.innerHTML = '<div class="empty">暂无待审批申请</div>';
          return;
        }
        container.innerHTML = '';
        d.applications.forEach(function (a) {
          var div = document.createElement('div');
          div.className = 'app-item';
          div.innerHTML =
            '<div class="app-head"><input class="app-nick-input" maxlength="8" value="' +
              esc(a.nickname).replace(/"/g, '&quot;') + '" title="通过前可修改昵称">' +
            '<span class="muted">申请成为「' + (ROLE_NAMES[a.apply_role] || a.apply_role) + '」 · ' +
            esc(a.created_at) + '</span></div>' +
            (a.note ? '<div class="muted">备注：' + esc(a.note) + '</div>' : '') +
            '<div class="app-actions">' +
            '<button class="approve">' + ICONS.check + ' 通过</button>' +
            '<button class="reject">' + ICONS.x + ' 驳回</button></div>';
          div.querySelector('.approve').addEventListener('click', function () {
            var newNick = div.querySelector('.app-nick-input').value.trim();
            decideApp(a.id, 'approve', null, container, isAdminView,
              newNick && newNick !== a.nickname ? newNick : null);
          });
          div.querySelector('.reject').addEventListener('click', function () {
            var reason = window.prompt('请输入驳回原因（必填）：');
            if (reason === null) return;
            if (!reason.trim()) { toast('驳回必须填写原因', true); return; }
            decideApp(a.id, 'reject', reason.trim(), container, isAdminView);
          });
          container.appendChild(div);
        });
      })
      .catch(function (e) { container.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  function decideApp(id, action, reason, container, isAdminView, newNickname) {
    api('api/applications/' + id + '/decide', {
      method: 'POST',
      body: { token: reviewerToken(), action: action, reason: reason,
              new_nickname: newNickname || undefined }
    }).then(function (d) {
      toast(d.message || (action === 'approve' ? '已通过' : '已驳回'));
      pollBadge();
      loadInbox(container, isAdminView);
    }).catch(function (e) { toast(e.message, true); });
  }

  /* ---------- 管理面板 ---------- */

  function openAdmin() {
    $('overlay-admin').classList.remove('hidden');
    if (state.adminToken) {
      $('admin-login-wrap').classList.add('hidden');
      $('admin-main').classList.remove('hidden');
      loadSettings();
      loadAdminRooms();
      loadInbox($('admin-apps'), true);
    } else {
      $('admin-login-wrap').classList.remove('hidden');
      $('admin-main').classList.add('hidden');
    }
  }

  function loadSettings() {
    api('api/settings').then(function (d) {
      $('approval-toggle').checked = d.approval_enabled;
      $('approval-hint').textContent = d.approval_enabled
        ? '已开启：昵称需审批后使用'
        : '已关闭：任何人输入昵称即可直接使用';
      // 翻译渠道下拉：默认配置 + config.local.py 定义的档案
      var sel = $('ds-profile');
      var opts = '<option value="">默认配置（config.local.py）</option>';
      (d.deepseek_profiles || []).forEach(function (p) {
        opts += '<option value="' + esc(p.key) + '">' + esc(p.label) + '</option>';
      });
      sel.innerHTML = opts;
      sel.value = d.deepseek_profile || '';
    }).catch(function () {});
  }

  function bindSettings() {
    $('approval-toggle').addEventListener('change', function () {
      var enabled = $('approval-toggle').checked;
      api('api/admin/settings', {
        method: 'PUT',
        body: { token: state.adminToken, approval_enabled: enabled }
      }).then(function (d) {
        toast(d.message);
        loadSettings();
      }).catch(function (e) {
        toast(e.message, true);
        $('approval-toggle').checked = !enabled;
      });
    });
    $('ds-profile').addEventListener('change', function () {
      var prof = $('ds-profile').value;
      api('api/admin/settings', {
        method: 'PUT',
        body: { token: state.adminToken, approval_enabled: $('approval-toggle').checked,
                deepseek_profile: prof }
      }).then(function (d) {
        toast(d.message);
      }).catch(function (e) {
        toast(e.message, true);
        loadSettings();
      });
    });
  }

  function adminLogin() {
    api('api/admin/login', {
      method: 'POST',
      body: { username: $('admin-username').value.trim(), password: $('admin-password').value }
    }).then(function (d) {
      state.adminToken = d.admin_token;
      localStorage.setItem(LS_ADMIN, d.admin_token);
      state.token = d.admin_token;              // 刷新后 boot() 可恢复登录态
      localStorage.setItem(LS_TOKEN, d.admin_token);
      state.user = { role: 'admin', nickname: d.username, status: 'approved' };
      toast('管理员登录成功');
      openAdmin();
      renderTopbar();
      pollBadge();
    }).catch(function (e) { toast(e.message, true); });
  }

  function loadAdminRooms() {
    var box = $('admin-rooms');
    box.innerHTML = '<div class="empty">加载中…</div>';
    api('api/admin/rooms?token=' + encodeURIComponent(state.adminToken))
      .then(function (d) {
        if (!d.rooms.length) { box.innerHTML = '<div class="empty">暂无房间</div>'; return; }
        box.innerHTML = '';
        d.rooms.forEach(function (r) {
          var div = document.createElement('div');
          div.className = 'room-item';
          var usersLine = (r.users || []).map(function (u) {
            return esc(u.nickname) + '（' + u.msg_count + '条·最近' + esc(u.last_active).slice(11, 16) + '）';
          }).join('、');
          div.innerHTML = '<div><div>' + esc(r.name) + '</div>' +
            '<div class="room-users">创建者：' + esc(r.creator || '未知') + ' · 参与者：' + (usersLine || '暂无') + '</div></div>' +
            '<div class="room-item-ops"><span class="muted">' + esc(r.created_at) + ' · ' + r.message_count + ' 条记录</span>' +
            '<button class="chip ar-enter" type="button">进入房间</button>' +
            '<button class="chip ar-del danger-chip" type="button">删除</button></div>';
          div.querySelector('.ar-enter').addEventListener('click', function (e) {
            e.stopPropagation();
            // 房间名即口令；管理员以 adminToken 伪用户身份入房
            joinRoomWithPassphrase(r.name, true, state.adminToken || state.token)
              .then(function () { $('overlay-admin').classList.add('hidden'); })
              .catch(function (err) { toast(err.message, true); });
          });
          div.querySelector('.ar-del').addEventListener('click', function (e) {
            e.stopPropagation();
            if (!confirm('删除房间「' + r.name + '」？房内 ' + r.message_count +
                ' 条记录、预设与留痕将一并删除，不可恢复。')) return;
            api('api/admin/rooms/' + r.id, { method: 'DELETE', body: { token: state.adminToken } })
              .then(function () { toast('已删除房间：' + r.name); loadAdminRooms(); })
              .catch(function (err) { toast(err.message, true); });
          });
          div.addEventListener('click', function () { loadAdminRoomMsgs(r.id, r.name); });
          box.appendChild(div);
        });
      })
      .catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  function loadAdminRoomMsgs(rid, name) {
    $('admin-rooms').classList.add('hidden');
    var box = $('admin-room-msgs');
    box.classList.remove('hidden');
    box.innerHTML = '<div class="adm-msg-bar"><button class="back-btn small">← 返回房间列表</button>' +
      '<button class="chip" type="button" id="ar-enter-room">进入房间</button>' +
      '<button class="chip danger-chip" type="button" id="ar-del-room">删除房间</button></div>' +
      '<div class="empty">加载中…</div>';
    box.querySelector('.back-btn').addEventListener('click', function () {
      box.classList.add('hidden');
      $('admin-rooms').classList.remove('hidden');
    });
    // 详情页直达入房（与列表行按钮同款：房间名即口令，管理员伪用户身份）
    box.querySelector('#ar-enter-room').addEventListener('click', function () {
      joinRoomWithPassphrase(name, true, state.adminToken || state.token)
        .then(function () { $('overlay-admin').classList.add('hidden'); })
        .catch(function (err) { toast(err.message, true); });
    });
    // 详情页删房：级联删除后返回列表
    box.querySelector('#ar-del-room').addEventListener('click', function () {
      if (!confirm('删除房间「' + name + '」？房内记录、预设与留痕将一并删除，不可恢复。')) return;
      api('api/admin/rooms/' + rid, { method: 'DELETE', body: { token: state.adminToken } })
        .then(function () {
          toast('已删除房间：' + name);
          box.classList.add('hidden');
          loadAdminRooms();
          $('admin-rooms').classList.remove('hidden');
        })
        .catch(function (err) { toast(err.message, true); });
    });
    api('api/admin/rooms/' + rid + '/messages?token=' + encodeURIComponent(state.adminToken))
      .then(function (d) {
        box.querySelector('.empty').remove();
        if (!d.messages.length) {
          box.insertAdjacentHTML('beforeend', '<div class="empty">该房间暂无记录</div>');
          return;
        }
        d.messages.forEach(function (m) { appendMsgTo(box, m); });
      })
      .catch(function (e) { box.insertAdjacentHTML('beforeend', '<div class="empty">' + esc(e.message) + '</div>'); });
  }

  function appendMsgTo(container, m) {
    var div = document.createElement('div');
    div.className = 'msg' + (m.target_lang === 'zh' ? ' m-zh' : '');
    // 分级警示标签（与房间记录同款：别发红、粗话黄；模型判定不抬级）
    var sevTags = [];
    (m.sensitive || []).forEach(function (s) {
      var tag = s.tier + '·' + s.nature;
      if (sevTags.indexOf(tag) < 0) sevTags.push(tag);
    });
    div.innerHTML =
      '<div class="msg-head"><span class="msg-nick">' + esc(m.user_nickname) + '</span>' +
      '<span class="msg-tag">' + esc(LANG_NAMES[m.target_lang] || m.target_lang) + '</span>' +
      '<span class="msg-tag">' + esc(tonesMap[m.tone] || m.tone) + '</span>' +
      sevTags.map(function (tag) {
        return '<span class="msg-tag sev-tag' + (tag.indexOf('别发') === 0 ? ' hot' : '') + '">' + esc(tag) + '</span>';
      }).join('') +
      (m.profanity && !sevTags.length ? profTagOf(m) : '') +
      '<span>' + esc(m.created_at) + '</span></div>' +
      '<div class="msg-result">' + esc(m.result_text) + '</div>' +
      '<div class="msg-sub"><span class="lbl">原文</span> ' + esc(m.source_text) +
      (m.back_text ? ' <button class="msg-back-toggle" type="button">回译 ▾</button>' : '') + '</div>' +
      (m.back_text ? '<div class="msg-back hidden">' + esc(m.back_text) + '</div>' : '');
    var bt = div.querySelector('.msg-back-toggle');
    if (bt) {
      bt.addEventListener('click', function () {
        var back = div.querySelector('.msg-back');
        var show = back.classList.toggle('hidden');
        bt.textContent = show ? '回译 ▾' : '回译 ▴';
      });
    }
    container.appendChild(div);
  }

  /* ---------- 复制留痕（管理端审计） ---------- */

  function logCopyUsage(col) {
    var d = col === 'cmp' ? state.lastCmp : state.lastMain;
    if (!d || !d.result) return;
    api('api/translate-log', {
      method: 'POST',
      body: { token: state.token,
              room_id: state.room ? state.room.room_id : null,
              source_text: state.lastSource || '',
              result_text: d.result, back_text: d.back || '',
              profanity: !!d.profanity, sensitive: d.sensitive || [],
              tone: state.tone, target_lang: state.lang,
              engine: state.engine, col: col }
    }).catch(function () { /* 留痕失败静默，不影响复制本身 */ });
  }


  /* ---------- 用量统计（管理端） ---------- */

  function loadAdminUsage() {
    var box = $('admin-usage');
    box.innerHTML = '<div class="empty">加载中…</div>';
    api('api/admin/usage?token=' + encodeURIComponent(state.adminToken) + '&days=14')
      .then(function (d) {
        if (!d.usage.length) { box.innerHTML = '<div class="empty">暂无用量数据</div>'; return; }
        var daySum = {}, total = 0;
        d.usage.forEach(function (r) {
          daySum[r.day] = (daySum[r.day] || 0) + r.calls;
          total += r.calls;
        });
        var html = '<div class="usage-day-sum">' + Object.keys(daySum).sort().reverse()
          .map(function (day) {
            return '<div class="usage-day-row"><b>' + esc(day) + '</b><span>共 ' +
              daySum[day] + ' 次</span></div>';
          }).join('') +
          '<div class="usage-day-row usage-total"><b>合计</b><span>' + total + ' 次</span></div></div>';
        html += '<table class="usage-table"><thead><tr><th>日期</th><th>用户</th><th>引擎</th><th>次数</th></tr></thead><tbody>';
        d.usage.forEach(function (r) {
          html += '<tr><td>' + esc(r.day) + '</td><td>' + esc(r.user_nickname) +
            '</td><td>' + esc(r.engine) + '</td><td>' + r.calls + '</td></tr>';
        });
        html += '</tbody></table>';
        box.innerHTML = html;
      })
      .catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  /* ---------- 性能监测（每次翻译埋点，慢请求归因） ---------- */

  var perfDays = 7;
  function loadAdminPerf() {
    var box = $('admin-perf');
    box.innerHTML = '<div class="empty">加载中…</div>';
    api('api/admin/perf?token=' + encodeURIComponent(state.adminToken) + '&days=' + perfDays)
      .then(function (d) {
        var p = d.perf;
        if (!p.total) { box.innerHTML = '<div class="empty">暂无性能数据</div>'; return; }
        var html = '<div class="usage-day-sum">' +
          '<div class="usage-day-row"><b>总请求</b><span>' + p.total + ' 次</span></div>' +
          '<div class="usage-day-row"><b>平均耗时</b><span>' + p.avg_ms + ' ms</span></div>' +
          '<div class="usage-day-row"><b>P90 / 最大</b><span>' + p.p90_ms + ' / ' + p.max_ms + ' ms</span></div>' +
          '<div class="usage-day-row"><b>慢请求(>3s)</b><span>' + p.slow_n + ' 次（' + p.slow_pct + '%）</span></div>' +
          '<div class="usage-day-row"><b>缓存命中率</b><span>' + p.cache_pct + '%</span></div>' +
          '<div class="usage-day-row"><b>混合句占比</b><span>' + Math.round(1000 * p.mixed_n / p.total) / 10 + '%</span></div>' +
          '</div>';
        if (p.reasons.length) {
          html += '<p class="muted small-text" style="margin-top:10px">慢请求归因：</p><div class="usage-day-sum">' +
            p.reasons.map(function (r) {
              return '<div class="usage-day-row"><b>' + esc(r.reason) + '</b><span>' + r.n + ' 次</span></div>';
            }).join('') + '</div>';
        }
        html += '<p class="muted small-text" style="margin-top:10px">按天趋势：</p>' +
          '<table class="usage-table"><thead><tr><th>日期</th><th>请求</th><th>平均ms</th><th>慢</th><th>缓存%</th></tr></thead><tbody>' +
          p.by_day.map(function (b) {
            return '<tr><td>' + esc(b.day) + '</td><td>' + b.n + '</td><td>' +
              Math.round(b.ms / b.n) + '</td><td>' + b.slow + '</td><td>' +
              Math.round(1000 * b.cache / b.n) / 10 + '</td></tr>';
          }).join('') + '</tbody></table>';
        if (p.daily && p.daily.length) {
          html += '<p class="muted small-text" style="margin-top:10px">每日汇总（长期，cron 生成）：</p>' +
            '<table class="usage-table"><thead><tr><th>日期</th><th>请求</th><th>平均ms</th><th>P90</th><th>最大</th><th>慢</th><th>缓存%</th></tr></thead><tbody>' +
            p.daily.map(function (r) {
              return '<tr><td>' + esc(r.day) + '</td><td>' + r.total + '</td><td>' + r.avg_ms +
                '</td><td>' + r.p90_ms + '</td><td>' + r.max_ms + '</td><td>' + r.slow_n +
                '</td><td>' + (r.total ? Math.round(1000 * r.cache_hits / r.total) / 10 : 0) + '</td></tr>';
            }).join('') + '</tbody></table>';
        }
        if (p.slow_list.length) {
          html += '<p class="muted small-text" style="margin-top:10px">最近慢请求（TOP 50）：</p>' +
            '<table class="usage-table"><thead><tr><th>时间</th><th>耗时ms</th><th>归因</th><th>段数</th><th>引擎ms</th><th>原文头</th></tr></thead><tbody>' +
            p.slow_list.map(function (r) {
              return '<tr><td>' + esc((r.created_at || '').slice(5, 19)) + '</td><td>' + r.total_ms +
                '</td><td>' + esc(r.reason) + '</td><td>' + r.seg_count + '</td><td>' + r.engine_ms +
                '</td><td class="small-text">' + esc(r.source_head || '') + '</td></tr>';
            }).join('') + '</tbody></table>';
        }
        box.innerHTML = html;
      })
      .catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  /* ---------- 房间翻译留痕（每次翻译都记录，含预览） ---------- */

  var atraceKind = '';
  function loadAdminTraces() {
    var sel = $('atrace-room');
    var roomId = sel.value;
    if (!sel.options.length) {
      // 首次：加载房间下拉
      api('api/admin/rooms?token=' + encodeURIComponent(state.adminToken))
        .then(function (d) {
          sel.innerHTML = d.rooms.map(function (r) {
            return '<option value="' + r.id + '">' + esc(r.name) + '（' + r.message_count + '条记录）</option>';
          }).join('') || '<option value="">暂无房间</option>';
          loadAdminTraces();
        })
        .catch(function (e) { $('admin-traces').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
      return;
    }
    var box = $('admin-traces');
    if (!roomId) { box.innerHTML = '<div class="empty">选择房间后显示留痕</div>'; return; }
    box.innerHTML = '<div class="empty">加载中…</div>';
    var qs = 'token=' + encodeURIComponent(state.adminToken) +
      '&room_id=' + roomId + '&limit=200' +
      '&kind=' + encodeURIComponent(atraceKind) +
      '&sensitive_only=' + ($('atrace-sensitive').checked ? '1' : '0');
    // 并行拉取该房已发送消息：命中（人+原文+译文）的留痕行标「已发送」
    Promise.all([
      api('api/admin/translate-logs?' + qs),
      api('api/admin/rooms/' + roomId + '/messages?token=' + encodeURIComponent(state.adminToken))
    ]).then(function (results) {
      var d = results[0];
      var sentKeys = {};
      (results[1].messages || []).forEach(function (m) {
        sentKeys[m.user_nickname + '|' + m.source_text + '|' + m.result_text] = true;
      });
      if (!d.logs.length) { box.innerHTML = '<div class="empty">该房间暂无翻译留痕</div>'; return; }
      box.innerHTML = '';
      d.logs.forEach(function (m) {
        var div = document.createElement('div');
        div.className = 'msg';
        // 状态标记：已发送(绿) > 复制(黄) > 预览(灰)，三色区分
        var sent = sentKeys[m.user_nickname + '|' + m.source_text + '|' + m.result_text];
        var kindTag = sent
          ? '<span class="msg-tag sent-tag">已发送</span>'
          : (m.kind === 'preview'
            ? '<span class="msg-tag">预览</span>'
            : '<span class="msg-tag sev-tag">复制</span>');
        var hits = (m.sensitive || []).filter(function (s) { return s.where === 'result'; });
        var sensTags = hits.map(function (s) {
          return '<span class="msg-tag sev-tag' + (s.tier === '别发' ? ' hot' : '') + '">' +
            esc(s.tier + '·' + s.nature) + '</span>';
        }).join('');
        div.innerHTML =
          '<div class="msg-head"><span class="msg-nick">' + esc(m.user_nickname) + '</span>' +
          kindTag +
          '<span class="msg-tag">' + esc(LANG_NAMES[m.target_lang] || m.target_lang) + '</span>' +
          (m.col === 'cmp' ? '<span class="msg-tag">对比栏</span>' : '') +
          (m.profanity ? profTagOf(m) : '') +
          sensTags +
          '<span>' + esc(m.created_at) + '</span></div>' +
          '<div class="msg-result">' + esc(m.result_text) + '</div>' +
          '<div class="msg-sub"><span class="lbl">原文</span> ' + esc(m.source_text) +
          (m.back_text ? ' <button class="msg-back-toggle" type="button">回译 ▾</button>' : '') + '</div>' +
          (m.back_text ? '<div class="msg-back hidden">' + esc(m.back_text) + '</div>' : '');
        var bt = div.querySelector('.msg-back-toggle');
        if (bt) {
          bt.addEventListener('click', function () {
            var back = div.querySelector('.msg-back');
            var show = back.classList.toggle('hidden');
            bt.textContent = show ? '回译 ▾' : '回译 ▴';
          });
        }
        box.appendChild(div);
      });
    }).catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }
  $('atrace-room').addEventListener('change', loadAdminTraces);
  $('atrace-sensitive').addEventListener('change', loadAdminTraces);
  document.querySelectorAll('[data-tkind]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      atraceKind = btn.getAttribute('data-tkind');
      document.querySelectorAll('[data-tkind]').forEach(function (x) {
        x.classList.toggle('active', x === btn);
      });
      loadAdminTraces();
    });
  });

  document.querySelectorAll('[data-pdays]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      perfDays = parseInt(btn.getAttribute('data-pdays'), 10) || 7;
      document.querySelectorAll('[data-pdays]').forEach(function (x) {
        x.classList.toggle('active', x === btn);
      });
      loadAdminPerf();
    });
  });

  /* ---------- 用户管理（强制改名） ---------- */

  function loadAdminUsers() {
    var box = $('admin-users');
    box.innerHTML = '<div class="empty">加载中…</div>';
    api('api/admin/users?token=' + encodeURIComponent(state.adminToken))
      .then(function (d) {
        if (!d.users.length) { box.innerHTML = '<div class="empty">暂无用户</div>'; return; }
        var html = '<table class="usage-table"><thead><tr><th>ID</th><th>昵称</th><th>角色</th><th>状态</th><th>注册时间</th><th>操作</th></tr></thead><tbody>';
        d.users.forEach(function (u) {
          html += '<tr><td>' + u.id + '</td><td>' + esc(u.nickname) +
            (u.must_rename ? ' <span class="msg-tag sev-tag hot">待改名</span>' : '') + '</td><td>' +
            esc(ROLE_NAMES[u.role] || u.role) + '</td><td>' + esc(u.status) + '</td><td>' +
            esc(u.created_at) + '</td><td><button class="chip" data-uid="' + u.id +
            '" data-on="' + (u.must_rename ? 0 : 1) + '" type="button">' +
            (u.must_rename ? '解除要求' : '要求改名') + '</button></td></tr>';
        });
        html += '</tbody></table>';
        box.innerHTML = html;
        Array.prototype.forEach.call(box.querySelectorAll('button[data-uid]'), function (btn) {
          btn.addEventListener('click', function () {
            var uid = btn.getAttribute('data-uid'), on = btn.getAttribute('data-on') === '1';
            api('api/admin/users/' + uid + '/force-rename', {
              method: 'POST', body: { token: state.adminToken, on: on }
            }).then(function (r) {
              toast(r.message);
              loadAdminUsers();
            }).catch(function (e) { toast(e.message, true); });
          });
        });
      })
      .catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  /* ---------- 语气预设（管理端编辑） ---------- */

  function loadToneEditor() {
    var box = $('admin-tones');
    box.innerHTML = '<div class="empty">加载中…</div>';
    api('api/tones').then(function (d) {
      box.innerHTML = '<p class="muted">全局默认语气（所有人可用）。名称与描述保存后立即生效；描述会作为语气要求发给翻译模型。</p>' +
        '<div class="app-item"><input class="tone-name" id="at-new-name" maxlength="20" placeholder="新语气名称，如：狡黠">' +
        '<textarea class="tone-desc" id="at-new-desc" rows="2" maxlength="200" placeholder="描述：这种语气的口吻、用词特点、适用场景"></textarea>' +
        '<div class="app-actions"><button id="at-new-ai">AI 填写</button>' +
        '<button class="approve" id="at-new-add">新增语气</button></div></div>';
      $('at-new-ai').addEventListener('click', function () {
        var btn = $('at-new-ai');
        var keyword = $('at-new-name').value.trim();
        if (!keyword) { toast('先填语气名称', true); return; }
        btn.disabled = true;
        api('api/tones/ai-desc', {
          method: 'POST',
          body: { token: state.adminToken, keyword: keyword }
        }).then(function (r) {
          $('at-new-desc').value = r.desc;
          toast('已填入描述，确认后点新增');
        }).catch(function (e) { toast(e.message, true); })
          .finally(function () { btn.disabled = false; });
      });
      $('at-new-add').addEventListener('click', function () {
        var name = $('at-new-name').value.trim();
        var desc = $('at-new-desc').value.trim();
        if (!name || !desc) { toast('填名称和描述', true); return; }
        api('api/admin/tones', {
          method: 'POST',
          body: { token: state.adminToken, name: name, desc: desc }
        }).then(function () {
          toast('已新增语气');
          loadToneEditor();
          loadTones();
        }).catch(function (e) { toast(e.message, true); });
      });
      d.tones.forEach(function (t) {
        var div = document.createElement('div');
        div.className = 'app-item';
        div.innerHTML =
          '<label class="muted">标识：' + esc(t.key) + '</label>' +
          '<input class="tone-name" maxlength="20" value="' + esc(t.name).replace(/"/g, '&quot;') + '">' +
          '<textarea class="tone-desc" rows="2" maxlength="200">' + esc(t.desc) + '</textarea>' +
          '<div class="app-actions"><button class="tone-ai">AI 填写</button>' +
          '<button class="approve tone-save">保存</button></div>';
        div.querySelector('.tone-ai').addEventListener('click', function () {
          var btn = div.querySelector('.tone-ai');
          var keyword = div.querySelector('.tone-name').value.trim();
          if (!keyword) { toast('请先填写语气名称', true); return; }
          btn.disabled = true;
          btn.textContent = '生成中…';
          api('api/admin/tones/ai-desc', {
            method: 'POST',
            body: { token: state.adminToken, keyword: keyword }
          }).then(function (d) {
            div.querySelector('.tone-desc').value = d.desc;
            toast('已填入描述，确认后点保存');
          }).catch(function (e) { toast(e.message, true); })
            .finally(function () {
              btn.disabled = false;
              btn.textContent = 'AI 填写';
            });
        });
        div.querySelector('.tone-save').addEventListener('click', function () {
          api('api/admin/tones/' + t.key, {
            method: 'PUT',
            body: { token: state.adminToken,
                    name: div.querySelector('.tone-name').value.trim(),
                    desc: div.querySelector('.tone-desc').value.trim() }
          }).then(function () {
            toast('已保存，即时生效');
            loadTones();
          }).catch(function (e) { toast(e.message, true); });
        });
        box.appendChild(div);
      });
    }).catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

    /* ---------- 房间快捷预设（人名/前缀，点击插入输入框） ---------- */

  var roomPresets = [];

  function insertAtCursor(text) {
    var el = $('t-input');
    var start = el.selectionStart != null ? el.selectionStart : el.value.length;
    var end = el.selectionEnd != null ? el.selectionEnd : start;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    var pos = start + text.length;
    el.setSelectionRange(pos, pos);
    el.focus();
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  var presetsEditing = false;

  // 预设插入文本：中→外方向且该名字已学过当前语言译文时，插译文；否则插原名
  function presetInsertText(p) {
    if (state.dir === 'from_zh' && p.meta && p.meta.translations) {
      var t = p.meta.translations[state.lang];
      if (t) return t;
    }
    return p.value;
  }

  // 预设插入模块字典：指令含尾随空格变体；最长优先匹配
  function presetModuleCandidates() {
    var out = [];
    roomPresets.forEach(function (p) {
      if (p.kind === 'cmd') {
        out.push(p.value + ' ');
        out.push(p.value);
      } else {
        out.push(presetInsertText(p));
      }
    });
    return out.filter(Boolean).sort(function (a, b) { return b.length - a.length; });
  }

  function matchModuleBefore(value, pos) {
    var cands = presetModuleCandidates();
    for (var i = 0; i < cands.length; i++) {
      if (value.slice(pos - cands[i].length, pos) === cands[i]) return cands[i];
    }
    return null;
  }

  function matchModuleAfter(value, pos) {
    var cands = presetModuleCandidates();
    for (var i = 0; i < cands.length; i++) {
      if (value.slice(pos, pos + cands[i].length) === cands[i]) return cands[i];
    }
    return null;
  }

  function renderPresets(presets) {
    roomPresets = presets || roomPresets || [];
    renderSideChars();
    var row = $('preset-row');
    if (!state.room) { row.classList.add('hidden'); return; }
    row.classList.remove('hidden');
    $('btn-preset-edit').classList.toggle('active', presetsEditing);
    $('preset-hint').textContent = presetsEditing
      ? '编辑模式：点击彩色按钮可删除该预设'
      : '快捷插入：点按钮插入输入框';
    var box = $('presets-all');
    box.innerHTML = '';
    ['cmd', 'name', 'guild', 'server', 'prefix'].forEach(function (kind) {
      roomPresets.filter(function (p) { return p.kind === kind; }).forEach(function (p) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'preset-btn pk-' + kind + (presetsEditing ? ' editing' : '');
        var display = esc(p.value);
        if (!presetsEditing && kind !== 'cmd') {
          var learned = presetInsertText(p);   // 已学译文（中→外方向）为主文本
          display = '<span class="pt-main">' + esc(learned) + '</span>' +
            (learned !== p.value ? '<span class="pt-badge">' + esc(p.value) + '</span>' : '');
        } else if (presetsEditing) {
          display = '<span class="pt-main">' + esc(p.value) + '</span>';
        }
        btn.innerHTML = '<i>' + esc(PRESET_LABELS[kind]) + '</i>' + display;
        btn.title = presetsEditing ? '点击删除该预设' : '';   // 悬停全文走 .ui-tip 速查，原生 title 有延迟且重叠
        btn.addEventListener('click', function (e) {
          if (presetsEditing) {
            if (!confirm('删除预设「' + p.value + '」？')) return;
            api('api/rooms/' + state.room.room_id + '/presets/' + p.id, {
              method: 'DELETE',
              body: { token: state.token }
            }).then(function () {
              roomPresets = roomPresets.filter(function (x) { return x.id !== p.id; });
              renderPresets();
            }).catch(function (err) { toast(err.message, true); });
          } else if (p.kind === 'cmd') {
            insertAtCursor(p.value + ' ');
          } else if (p.kind === 'name') {
            insertAtCursor(presetInsertText(p));
          } else {
            insertAtCursor(presetInsertText(p));
          }
        });
        box.appendChild(btn);
      });
    });
  }

  var PRESET_LABELS = { name: '人名', guild: '军团名', server: '服务器名', prefix: '前缀', cmd: '指令' };

  /* ---------- 房间角色（侧栏）：已创建角色的管理与历史视图 ---------- */

  function renderSideChars() {
    var box = $('side-chars');
    if (!box) return;
    if (!state.room) {
      box.innerHTML = '<div class="side-chars-empty muted">进入房间后显示已创建角色</div>';
      return;
    }
    var chars = roomPresets.filter(function (p) { return p.kind === 'name'; });
    if (!chars.length) {
      box.innerHTML = '<div class="side-chars-empty muted">暂无角色，点输入区「+人名」创建</div>';
      return;
    }
    box.innerHTML = '';
    var ICON_EDIT = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>';
    var ICON_TRASH = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    var ICON_COPY = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    chars.forEach(function (p) {
      var item = document.createElement('div');
      item.className = 'char-item';
      var trans = (p.meta && p.meta.translations) ? p.meta.translations[state.lang] : '';
      var cmdRow = function (cmd) {
        return '<div class="char-cmd copyable" data-cmd="' + esc(cmd) + '" title="点击复制指令">' +
          '<span>' + esc(cmd) + '</span>' + ICON_COPY + '</div>';
      };
      item.innerHTML =
        '<div class="char-main"><b>' + esc(p.value) + '</b>' +
        (trans ? '<span class="char-trans">' + esc(trans) + '</span>' : '') +
        '<span class="char-ops"><button type="button" data-act="edit" title="编辑">' + ICON_EDIT + '</button>' +
        '<button type="button" class="danger" data-act="del" title="删除">' + ICON_TRASH + '</button></span></div>' +
        (p.meta && p.meta.pf ? cmdRow(p.meta.pf) : '') +
        (p.meta && p.meta.skin ? cmdRow(p.meta.skin) : '');
      Array.prototype.forEach.call(item.querySelectorAll('.char-cmd.copyable'), function (el) {
        el.addEventListener('click', function () {
          var cmd = el.getAttribute('data-cmd');
          copyText(cmd).then(function () { toast('已复制指令：' + cmd); })
            .catch(function () { toast('复制失败，请手动选择', true); });
        });
      });
      item.querySelector('[data-act="edit"]').addEventListener('click', function () {
        openCharForm(p);
      });
      item.querySelector('[data-act="del"]').addEventListener('click', function () {
        if (!confirm('删除角色「' + p.value + '」及其 PF/Skin 指令？')) return;
        api('api/rooms/' + state.room.room_id + '/presets/' + p.id, {
          method: 'DELETE', body: { token: state.token }
        }).then(function () {
          roomPresets = roomPresets.filter(function (x) { return x.id !== p.id; });
          renderPresets();
          toast('已删除角色：' + p.value);
        }).catch(function (e) { toast(e.message, true); });
      });
      box.appendChild(item);
    });
  }

  /* ---------- 角色创建/编辑浮层（名称 + PF/Skin 指令 + 已确认译文） ---------- */

  var charEditingId = null;
  var charFormKind = 'name';
  var charPreviewTimer = null, lastAutoTrans = '';

  // 浮层内预翻译：名称停顿后自动译出填入译文框（不覆盖手动填写），保存前可确认可改
  function scheduleCharPreview() {
    clearTimeout(charPreviewTimer);
    charPreviewTimer = setTimeout(function () {
      var name = $('char-name').value.trim();
      if (!name || name.length < 2 || !state.room) return;
      var cur = $('char-trans').value.trim();
      if (cur && cur !== lastAutoTrans) return;   // 手填内容不覆盖
      api('api/translate', {
        method: 'POST',
        body: { token: state.token, text: name, target_lang: state.lang,
                tone: state.tone, direction: state.dir }
      }).then(function (d) {
        if (!d || !d.result) return;
        lastAutoTrans = d.result;
        $('char-trans').value = d.result;
      }).catch(function () {});
    }, 800);
  }
  var WRAP_SYMBOLS = [
    { label: '无', open: '', close: '' },
    { label: '【】', open: '【', close: '】' },
    { label: '〔〕', open: '〔', close: '〕' },
    { label: '「」', open: '「', close: '」' },
    { label: '『』', open: '『', close: '』' },
    { label: '[]', open: '[', close: ']' }
  ];

  // 符号点选：剥掉已有包裹后重新包裹名称；同步裹住已预译值并重新预译
  function applyWrapSymbol(open, close) {
    var name = $('char-name').value.trim();
    WRAP_SYMBOLS.forEach(function (s) {
      if (s.open && name.length > s.open.length + s.close.length &&
          name.charAt(0) === s.open &&
          name.charAt(name.length - 1) === s.close) {
        name = name.slice(s.open.length, name.length - s.close.length);
      }
    });
    $('char-name').value = open ? open + name + close : name;
    // 译文框里还是自动预译值时，同步剥旧裹新；随后重新预译拿模型含括号版本
    var cur = $('char-trans').value.trim();
    if (cur && cur === lastAutoTrans) {
      WRAP_SYMBOLS.forEach(function (s) {
        if (s.open && cur.length > s.open.length + s.close.length &&
            cur.charAt(0) === s.open &&
            cur.charAt(cur.length - 1) === s.close) {
          cur = cur.slice(s.open.length, cur.length - s.close.length);
        }
      });
      $('char-trans').value = open ? open + cur + close : cur;
      lastAutoTrans = $('char-trans').value;
    }
    $('char-name').dispatchEvent(new Event('input'));   // 编程式改值需手动唤起预译
  }

  function openCharForm(p, kind) {
    charEditingId = p ? p.id : null;
    charFormKind = kind || (p ? p.kind : 'name');
    $('char-form-title').textContent = (p ? '编辑' : '新建') + PRESET_LABELS[charFormKind];
    $('char-pf-skin').classList.toggle('hidden', charFormKind !== 'name');
    $('char-name').value = p ? p.value : '';
    $('char-pf').value = (p && p.meta && p.meta.pf) || '';
    $('char-skin').value = (p && p.meta && p.meta.skin) || '';
    $('char-trans-label').textContent = '已确认译文（当前译成：' +
      (LANG_NAMES[state.lang] || state.lang) + '）';
    $('char-trans').value = (p && p.meta && p.meta.translations)
      ? (p.meta.translations[state.lang] || '') : '';
    lastAutoTrans = $('char-trans').value.trim();   // 预填/手填内容不被自动翻译覆盖
    if (!p) scheduleCharPreview();                   // 新建即自动预译
    var others = [];
    if (p && p.meta && p.meta.translations) {
      Object.keys(p.meta.translations).forEach(function (l) {
        if (l !== state.lang) others.push((LANG_NAMES[l] || l) + '：' + p.meta.translations[l]);
      });
    }
    $('char-trans-list').textContent = others.length ? '其他语言：' + others.join('；') : '';
    $('overlay-char').classList.remove('hidden');
    setTimeout(function () { $('char-name').focus(); }, 50);
  }

  function saveChar() {
    var value = $('char-name').value.trim();
    if (!value) { toast('请填写名称', true); return; }
    var pf = $('char-pf').value.trim();
    var skin = $('char-skin').value.trim();
    if (pf && pf[0] !== '/') { toast('PF 指令须为 / 开头的完整指令', true); return; }
    if (skin && skin[0] !== '/') { toast('Skin 指令须为 / 开头的完整指令', true); return; }
    var editing = charEditingId !== null
      ? roomPresets.find(function (x) { return x.id === charEditingId; }) : null;
    var translations = (editing && editing.meta && editing.meta.translations)
      ? JSON.parse(JSON.stringify(editing.meta.translations)) : {};
    var trans = $('char-trans').value.trim();
    if (trans) translations[state.lang] = trans;
    else delete translations[state.lang];
    var meta = { pf: pf, skin: skin, translations: translations };
    var done = function () {
      $('overlay-char').classList.add('hidden');
      editing.value = value;
      editing.meta = meta;
      renderPresets();
      toast('已保存：' + value);
    };
    if (editing) {
      api('api/rooms/' + state.room.room_id + '/presets/' + editing.id, {
        method: 'PUT',
        body: { token: state.token, value: value, meta: meta, target_lang: state.lang }
      }).then(function (r) {
        if (r && r.meta) meta = r.meta;
        done();
      }).catch(function (e) { toast(e.message, true); });
    } else {
      api('api/rooms/' + state.room.room_id + '/presets', {
        method: 'POST',
        body: { token: state.token, kind: charFormKind, value: value, meta: meta, target_lang: state.lang }
      }).then(function (r) {
        if (r && r.meta) meta = r.meta;
        roomPresets.push({ id: r.id, kind: charFormKind, value: value, meta: meta });
        $('overlay-char').classList.add('hidden');
        renderPresets();
        toast('已保存：' + value);
      }).catch(function (e) { toast(e.message, true); });
    }
  }

  function addPreset(kind) {
    var label = PRESET_LABELS[kind] || kind;
    var value = window.prompt('输入要预设的' + label + '（点击插入输入框）：');
    if (value === null) return;
    value = value.trim();
    if (!value) return;
    api('api/rooms/' + state.room.room_id + '/presets', {
      method: 'POST',
      body: { token: state.token, kind: kind, value: value }
    }).then(function (r) {
      roomPresets.push({ id: r.id, kind: kind, value: value });
      renderPresets();
      toast('已添加' + label + '：' + value);
    }).catch(function (e) { toast(e.message, true); });
  }

/* ---------- 我的语气预设（个人） ---------- */

  var TONE_SVG_EDIT = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>';
  var TONE_SVG_TRASH = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

  function openMyTones() {
    $('overlay-tones').classList.remove('hidden');
    var isAdminUser = state.user && state.user.role === 'admin';
    $('tones-title').textContent = (state.room && !isAdminUser)
      ? '语气预设（房间 + 我的）' : '我的语气预设';
    var box = $('my-tones');
    box.innerHTML = '<div class="empty">加载中…</div>';
    // 与语气栏同一数据源：房内拉「全局+个人+房间」，房外拉「全局+个人」
    var url = state.room
      ? 'api/rooms/' + state.room.room_id + '/tones?token=' + encodeURIComponent(state.token)
      : 'api/my-tones?token=' + encodeURIComponent(state.token);
    api(url).then(function (d) {
      box.innerHTML = '';
      var note = document.createElement('p');
      note.className = 'muted small-text';
      var isAdminUser = state.user && state.user.role === 'admin';
      note.textContent = isAdminUser
        ? '管理员：这里新增/修改的语气直接保存为全局语气，房间内所有人可用。'
        : (state.room
          ? '「房间」语气：本房间所有人可见可用；「我的」语气：仅自己可见。'
          : '新增或修改后自动出现在输入框上方的语气栏，点选即生效。');
      box.appendChild(note);

      /* 新增区 */
      var addDiv = document.createElement('div');
      addDiv.className = 'tone-add';
      addDiv.innerHTML =
        '<div class="tone-add-title">新增语气</div>' +
        '<input id="mt-new-name" maxlength="20" placeholder="语气名称，如：豪迈">' +
        '<textarea id="mt-new-desc" rows="2" maxlength="200" placeholder="描述口吻、用词特点与适用场景，可点 AI 填写"></textarea>' +
        '<div class="app-actions"><button id="mt-new-ai" type="button">AI 填写</button>' +
        '<button class="approve" id="mt-new-add" type="button">新增语气</button></div>';
      box.appendChild(addDiv);
      // 房内非管理员：可选保存范围（房间共享 or 个人私有）
      var toneScope = 'mine';
      if (state.room && !isAdminUser) {
        toneScope = 'room';
        var scopeRow = document.createElement('div');
        scopeRow.className = 'chip-row';
        scopeRow.style.margin = '6px 0';
        scopeRow.innerHTML =
          '<button type="button" class="chip active" data-scope="room">存到房间（大家可用）</button>' +
          '<button type="button" class="chip" data-scope="mine">存为我的（仅自己）</button>';
        Array.prototype.forEach.call(scopeRow.querySelectorAll('.chip'), function (c) {
          c.addEventListener('click', function () {
            toneScope = c.getAttribute('data-scope');
            Array.prototype.forEach.call(scopeRow.querySelectorAll('.chip'), function (x) {
              x.classList.toggle('active', x === c);
            });
          });
        });
        addDiv.insertBefore(scopeRow, addDiv.querySelector('.app-actions'));
      }
      $('mt-new-ai').addEventListener('click', function () {
        var btn = $('mt-new-ai');
        var keyword = $('mt-new-name').value.trim();
        if (!keyword) { toast('先填语气名称', true); return; }
        btn.disabled = true;
        api('api/tones/ai-desc', {
          method: 'POST',
          body: { token: state.token, keyword: keyword }
        }).then(function (r) {
          $('mt-new-desc').value = r.desc;
          toast('已填入描述，确认后点新增');
        }).catch(function (e) { toast(e.message, true); })
          .finally(function () { btn.disabled = false; });
      });
      $('mt-new-add').addEventListener('click', function () {
        var name = $('mt-new-name').value.trim();
        var desc = $('mt-new-desc').value.trim();
        if (!name || !desc) { toast('填名称和描述', true); return; }
        var key = (toneScope === 'room' ? 'rt_' : 'my_') + Math.random().toString(36).slice(2, 8);
        upsertMyTone(key, name, desc, { select: true, scope: toneScope, create: true });   // 新增后自动选中上栏
      });

      /* 已有语气：查看态列表，编辑时行内展开 */
      var list = document.createElement('div');
      list.className = 'tone-list';
      box.appendChild(list);
      d.tones.forEach(function (t) {
        var row = document.createElement('div');
        row.className = 'tone-row';
        renderToneView(row, t);
        list.appendChild(row);
      });
    }).catch(function (e) { box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }

  function renderToneView(row, t) {
    var editable = t.room || t.custom;
    row.innerHTML =
      '<div class="tone-info">' +
      '<div class="tone-title"><b>' + esc(t.name) + '</b>' +
      '<span class="msg-tag">' + (t.room ? '房间' : (t.custom ? '我的' : '默认')) + '</span></div>' +
      '<div class="tone-desc-view">' + esc(t.desc) + '</div></div>' +
      '<div class="char-ops">' +
      (editable ? '<button type="button" data-act="edit" title="编辑">' + TONE_SVG_EDIT + '</button>' : '') +
      (editable ? '<button type="button" class="danger" data-act="del" title="删除">' + TONE_SVG_TRASH + '</button>' : '') +
      '</div>';
    row.querySelector('[data-act="edit"]') && row.querySelector('[data-act="edit"]').addEventListener('click', function () {
      renderToneEdit(row, t);
    });
    var delBtn = row.querySelector('[data-act="del"]');
    if (delBtn) {
      delBtn.addEventListener('click', function () {
        if (!confirm('删除自定义语气「' + t.name + '」？')) return;
        deleteMyTone(t);
      });
    }
  }

  function renderToneEdit(row, t) {
    row.innerHTML =
      '<div class="tone-edit">' +
      '<input class="tone-name" maxlength="20" value="' + esc(t.name).replace(/"/g, '&quot;') + '">' +
      '<textarea class="tone-desc" rows="2" maxlength="200">' + esc(t.desc) + '</textarea>' +
      '<div class="app-actions"><button type="button" class="tone-ai">AI 填写</button>' +
      '<button type="button" class="approve tone-save">保存修改</button>' +
      '<button type="button" class="tone-cancel">取消</button></div></div>';
    row.querySelector('.tone-ai').addEventListener('click', function () {
      var btnAi = row.querySelector('.tone-ai');
      var keyword = row.querySelector('.tone-name').value.trim();
      if (!keyword) { toast('请先填写语气名称', true); return; }
      btnAi.disabled = true;
      api('api/tones/ai-desc', {
        method: 'POST',
        body: { token: state.token, keyword: keyword }
      }).then(function (r) {
        row.querySelector('.tone-desc').value = r.desc;
        toast('已填入描述，确认后点保存修改');
      }).catch(function (e) { toast(e.message, true); })
        .finally(function () { btnAi.disabled = false; });
    });
    row.querySelector('.tone-save').addEventListener('click', function () {
      upsertMyTone(t.key,
        row.querySelector('.tone-name').value.trim(),
        row.querySelector('.tone-desc').value.trim(),
        t.room ? { scope: 'room' } : undefined);
    });
    row.querySelector('.tone-cancel').addEventListener('click', function () {
      renderToneView(row, t);
    });
  }

  // 合并式保存：后端 PUT 为整体替换，先取已有自定义语气合并目标条目后再提交
  // 管理员直通全局语气表（伪用户 id=0 无个人语气存储；管理员的语气本就应全员可用）
  function upsertMyTone(key, name, desc, opts) {
    // 房间语气优先判定（含管理员在房内管理房间语气），rt_ 键绝不进全局/个人通道
    if ((opts && opts.scope === 'room') || key.indexOf('rt_') === 0) {
      if (!state.room) { toast('进入房间后才能管理房间语气', true); return; }
      var base = 'api/rooms/' + state.room.room_id + '/tones';
      var req2 = opts && opts.create
        ? api(base, { method: 'POST', body: { token: state.token, name: name, desc: desc } })
        : api(base + '/' + key, { method: 'PUT', body: { token: state.token, name: name, desc: desc } });
      req2.then(function (r) {
        toast(opts && opts.select ? '已保存为房间语气，本房间所有人可用' : '已保存');
        if (opts && opts.select && r.key) state.tone = r.key;
        openMyTones();
        refreshMyTonesChips();
        if (opts && opts.select) translateNow({ silent: true, force: true });
      }).catch(function (e) { toast(e.message, true); });
      return;
    }
    if (state.user && state.user.role === 'admin') {
      var isNew = key.indexOf('my_') === 0;   // 面板新增生成 my_ 前缀；全局语气编辑沿用其 key
      var req = isNew
        ? api('api/admin/tones', { method: 'POST',
            body: { token: state.token, name: name, desc: desc } })
        : api('api/admin/tones/' + key, { method: 'PUT',
            body: { token: state.token, name: name, desc: desc } });
      req.then(function (r) {
        toast(opts && opts.select ? '已新增为全局语气，房间内所有人可用' : '已保存，翻译即时生效');
        if (opts && opts.select && r.key) state.tone = r.key;   // 新增即选用
        openMyTones();
        refreshMyTonesChips();
        if (opts && opts.select) translateNow({ silent: true, force: true });
      }).catch(function (e) { toast(e.message, true); });
      return;
    }
    api('api/my-tones?token=' + encodeURIComponent(state.token)).then(function (d) {
      var tones = d.tones.filter(function (t) { return t.custom; })
        .map(function (t) { return { key: t.key, name: t.name, desc: t.desc }; });
      var hit = tones.find(function (t) { return t.key === key; });
      if (hit) { hit.name = name; hit.desc = desc; }
      else tones.push({ key: key, name: name, desc: desc });
      return api('api/my-tones', {
        method: 'PUT',
        body: { token: state.token, tones: tones }
      });
    }).then(function () {
      toast(opts && opts.select ? '已新增，上方语气栏已选中' : '已保存，翻译即时生效');
      if (opts && opts.select) state.tone = key;   // 新增即选用
      openMyTones();          // 刷新面板
      refreshMyTonesChips();  // 更新输入框上方语气栏
      if (opts && opts.select) translateNow({ silent: true, force: true });
    }).catch(function (e) { toast(e.message, true); });
  }

  function deleteMyTone(t) {
    if (t.key.indexOf('rt_') === 0 && state.room) {
      api('api/rooms/' + state.room.room_id + '/tones/' + t.key,
          { method: 'DELETE', body: { token: state.token } })
        .then(function () {
          if (state.tone === t.key) state.tone = '';
          toast('已删除房间语气：' + t.name);
          openMyTones();
          refreshMyTonesChips();
        }).catch(function (e) { toast(e.message, true); });
      return;
    }
    if (state.user && state.user.role === 'admin') {
      api('api/admin/tones/' + t.key, { method: 'DELETE', body: { token: state.token } })
        .then(function () {
          if (state.tone === t.key) state.tone = '';
          toast('已删除全局语气：' + t.name);
          openMyTones();
          refreshMyTonesChips();
        }).catch(function (e) { toast(e.message, true); });
      return;
    }
    api('api/my-tones?token=' + encodeURIComponent(state.token)).then(function (d) {
      var tones = d.tones.filter(function (x) { return x.custom && x.key !== t.key; })
        .map(function (x) { return { key: x.key, name: x.name, desc: x.desc }; });
      return api('api/my-tones', {
        method: 'PUT',
        body: { token: state.token, tones: tones }
      });
    }).then(function () {
      if (state.tone === t.key) state.tone = '';
      toast('已删除：' + t.name);
      openMyTones();
      refreshMyTonesChips();
    }).catch(function (e) { toast(e.message, true); });
  }

  var myTonesRetry = 0;
  function refreshMyTonesChips() {
    // 在房间：拉「全局+个人+房间」合并集；未进房：拉「全局+个人」
    var url = state.room
      ? 'api/rooms/' + state.room.room_id + '/tones?token=' + encodeURIComponent(state.token)
      : 'api/my-tones?token=' + encodeURIComponent(state.token);
    api(url).then(function (d) {
      myTonesRetry = 0;
      toneKeys = d.tones.map(function (t) {
        tonesMap[t.key] = t.name;
        return t.key;
      });
      renderToneChips();
    }).catch(function () {
      if (!state.token) return;
      myTonesRetry += 1;
      if (myTonesRetry <= 5) setTimeout(refreshMyTonesChips, 2000);   // 失败静默重试
    });
  }

  /* ---------- 新手演示模式：随时可进、非强制；引擎与步骤配置分离 ----------
     改版维护只动 DEMO_STEPS（anchor/body），引擎不用动；锚点缺失时步骤卡居中兜底不卡死。 */

  var DEMO_ROOM_PASS = '新手演示2026';
  var demoState = { active: false, idx: 0 };

  var DEMO_STEPS = [
    { title: '欢迎来到直播翻译台', anchor: null,
      body: '跟着高亮走一遍全部功能，约 2 分钟。可自由操作，随时点「退出演示」。' },
    { title: '① 创建房间', anchor: 'btn-switch-room',
      body: '房间名就是口令，输口令即进。本演示已带你进入演示房间。' },
    { title: '① 创建角色', anchor: 'side-chars',
      body: '右侧栏管理已创建的角色：名字、译文、PF/Skin 皮肤指令（点指令行即复制），✎ 编辑、🗑 删除。' },
    { title: '① 创建角色（浮层）', anchor: 'btn-preset-add-name',
      body: '点「+人名」创建（军团/服务器/前缀同理）：填名称、选符号、译文自动预填可改、PF/Skin 绑指令。保存后点下方彩色按钮，即可把名字插进输入框。',
      onEnter: function () { openCharForm(null, 'name'); } },
    { title: '② 翻译与插入', anchor: 'preset-row',
      body: '彩色按钮点击即插入（人名/军团插译文，指令带空格）；输入停顿 1 秒自动出预览。',
      onEnter: function () { $('overlay-char').classList.add('hidden'); } },
    { title: '③ 复制译文', anchor: 't-result',
      body: '点译文框右下角的「复制并发送」：复制译文并存入房间记录；或双击译文框，一步到位。' },
    { title: '④ 编辑语气', anchor: 'btn-tones',
      body: '顶栏「语气」新增你自己的口吻，保存后出现在上方语气栏。' },
    { title: '⑤ 何时用双模型/双语', anchor: 'cmp-row',
      body: '日常聊天单引擎即可。公告、通知等重要内容开双模型对照挑选；译文生硬开双语润色。点译文框选哪栏，双击复制。' },
    { title: '⑥ 敏感词处理', anchor: 't-warn',
      body: '「我去」这类口头禅直译可能变成脏话，系统会标出原因；点「换委婉说法重译」软化后再发。已填入示例。',
      onEnter: function () {
        $('t-input').value = '我去，这个boss也太肉了';
        state.lastSource = null;
        translateNow({ silent: true, force: true });
      } },
    { title: '演示结束', anchor: null,
      body: '可留在演示房练习。顶栏「演示」随时重看。' }
  ];

  function ensureDemoDom() {
    if ($('demo-overlay')) return;
    var ov = document.createElement('div');
    ov.id = 'demo-overlay';
    ov.innerHTML = '<div id="demo-hole"></div>' +
      '<div id="demo-card">' +
      '<div id="demo-card-title"></div>' +
      '<div id="demo-card-body"></div>' +
      '<div id="demo-card-foot">' +
      '<button id="demo-prev" type="button">上一步</button>' +
      '<span id="demo-progress"></span>' +
      '<button id="demo-next" type="button">下一步</button>' +
      '<button id="demo-quit" type="button">退出演示</button>' +
      '</div></div>';
    document.body.appendChild(ov);
    $('demo-prev').addEventListener('click', function () { showDemoStep(demoState.idx - 1); });
    $('demo-next').addEventListener('click', function () { showDemoStep(demoState.idx + 1); });
    $('demo-quit').addEventListener('click', endDemo);
    window.addEventListener('resize', function () {
      if (demoState.active) positionDemoCard(DEMO_STEPS[demoState.idx]);
    });
  }

  // 演示数据种子：幂等，已有即跳过
  function seedDemoPresets() {
    if (!state.room) return;
    var seeds = [
      { kind: 'cmd', value: '/ann' },
      { kind: 'name', value: '雷霆战龙' },
      { kind: 'guild', value: '【演示军团】' },
      { kind: 'prefix', value: '【翻译】' }
    ];
    seeds.forEach(function (s) {
      if (roomPresets.some(function (p) { return p.kind === s.kind && p.value === s.value; })) return;
      api('api/rooms/' + state.room.room_id + '/presets', {
        method: 'POST',
        body: { token: state.token, kind: s.kind, value: s.value, target_lang: state.lang }
      }).then(function (r) {
        roomPresets.push({ id: r.id, kind: s.kind, value: s.value, meta: r.meta || {} });
        renderPresets();
      }).catch(function () {});
    });
  }

  function startDemo() {
    ensureDemoDom();
    var kick = state.room ? Promise.resolve() :
      joinRoomWithPassphrase(DEMO_ROOM_PASS, true);
    kick.then(function () {
      seedDemoPresets();
      demoState.active = true;
      showDemoStep(0);
    }).catch(function (e) { toast(e.message, true); });
  }

  function positionDemoCard(step) {
    var hole = $('demo-hole'), card = $('demo-card');
    var el = step && step.anchor ? $(step.anchor) : null;
    if (el) {
      var r = el.getBoundingClientRect();
      hole.style.display = 'block';
      hole.style.top = (r.top - 6) + 'px';
      hole.style.left = (r.left - 6) + 'px';
      hole.style.width = (r.width + 12) + 'px';
      hole.style.height = (r.height + 12) + 'px';
      card.style.transform = '';
      card.style.top = Math.min(r.bottom + 12, window.innerHeight - 190) + 'px';
      card.style.left = Math.min(Math.max(8, r.left), window.innerWidth - 360) + 'px';
    } else {
      hole.style.display = 'none';   // 锚点缺失/纯讲解：居中兜底
      card.style.top = '50%';
      card.style.left = '50%';
      card.style.transform = 'translate(-50%, -50%)';
    }
  }

  function showDemoStep(i) {
    if (i < 0) i = 0;
    if (i >= DEMO_STEPS.length) { endDemo(); return; }
    demoState.idx = i;
    var step = DEMO_STEPS[i];
    $('demo-overlay').classList.add('on');
    if (step.anchor && $(step.anchor)) {
      $(step.anchor).scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    $('demo-card-title').textContent = step.title;
    $('demo-card-body').textContent = step.body;
    $('demo-progress').textContent = (i + 1) + ' / ' + DEMO_STEPS.length;
    $('demo-prev').disabled = i === 0;
    $('demo-next').textContent = i === DEMO_STEPS.length - 1 ? '完成' : '下一步';
    positionDemoCard(step);
    if (step.onEnter) { try { step.onEnter(); } catch (e) {} }
  }

  function endDemo() {
    demoState.active = false;
    var ov = $('demo-overlay');
    if (ov) ov.classList.remove('on');
    $('overlay-char').classList.add('hidden');
    toast('已退出演示，顶栏「演示」可随时重看');
  }

  /* ---------- 个人历史（本机） ---------- */

  function getHistory() {
    try { return JSON.parse(localStorage.getItem(LS_HISTORY) || '[]'); }
    catch (e) { return []; }
  }

  function saveHistory(src, result, lang, tone, back, profanity) {
    var h = getHistory();
    h.unshift({ src: src, result: result, lang: lang, tone: tone,
                back: back || '', profanity: !!profanity,
                user: state.user ? state.user.nickname : '',
                room: state.room ? state.room.name : '',
                at: new Date().toLocaleString() });
    localStorage.setItem(LS_HISTORY, JSON.stringify(h.slice(0, 100)));
  }

  function openHistory() {
    $('overlay-history').classList.remove('hidden');
    var box = $('history-list');
    var h = getHistory();
    if (!h.length) { box.innerHTML = '<div class="empty">本机暂无翻译记录</div>'; return; }
    box.innerHTML = '';
    h.forEach(function (item) {
      var div = document.createElement('div');
      div.className = 'msg' + (item.lang === 'zh' ? ' m-zh' : '');
      div.innerHTML =
        '<div class="msg-head"><span class="msg-tag">' + esc(LANG_NAMES[item.lang] || item.lang) + '</span>' +
        '<span class="msg-tag">' + esc(tonesMap[item.tone] || item.tone) + '</span>' +
        (item.profanity ? profTagOf(item) : '') +
        (item.lang === 'zh' ? '<span class="msg-tag dir-tag">译回中文</span>' : '') +
        (item.user ? '<span class="msg-tag">' + esc(item.user) + '</span>' : '') +
        (item.room ? '<span class="msg-tag">' + esc(item.room) + '</span>' : '') +
        '<span>' + esc(item.at) + '</span>' +
        '<button class="msg-copy">' + ICONS.copy + ' 复制译文</button></div>' +
        '<div class="msg-result">' + esc(item.result) + '</div>' +
        '<div class="msg-sub"><span class="lbl">原文</span> ' + esc(item.src) +
        (item.back ? ' <button class="msg-back-toggle" type="button">回译 ▾</button>' : '') + '</div>' +
        (item.back ? '<div class="msg-back hidden">' + esc(item.back) + '</div>' : '');
      var hbt = div.querySelector('.msg-back-toggle');
      if (hbt) {
        hbt.addEventListener('click', function () {
          var back = div.querySelector('.msg-back');
          var show = back.classList.toggle('hidden');
          hbt.textContent = show ? '回译 ▾' : '回译 ▴';
        });
      }
      div.querySelector('.msg-copy').addEventListener('click', function () {
        copyText(item.result).then(function () { toast('已复制'); })
          .catch(function () { toast('复制失败', true); });
      });
      box.appendChild(div);
    });
  }

  /* ---------- 事件绑定 ---------- */

  function bind() {
    // 注册
    document.querySelectorAll('input[name=role]').forEach(function (r) {
      r.addEventListener('change', toggleCommanderSelect);
    });
    $('btn-register').addEventListener('click', function () {
      var role = document.querySelector('input[name=role]:checked').value;
      var nickname = $('reg-nickname').value.trim();
      if (!/[\u4e00-\u9fff]{2,8}/.test(nickname) || !/^([\u4e00-\u9fff]{2,8})$/.test(nickname)) {
        toast('昵称需为 2-8 个汉字（例如：狗蛋）', true);
        return;
      }
      var body = { nickname: nickname, role: role, note: $('reg-note').value.trim() };
      if (role === 'escort') body.commander_id = parseInt($('reg-commander').value, 10) || null;
      api('api/register', { method: 'POST', body: body })
        .then(function (d) {
          state.token = d.token;
          localStorage.setItem(LS_TOKEN, d.token);
          toast(d.message || '申请已提交');
          boot();
        })
        .catch(function (e) { toast(e.message, true); });
    });
    $('btn-admin-entry').addEventListener('click', openAdmin);

    // 等待审批
    $('btn-reapply').addEventListener('click', function () {
      show('view-auth');
      loadCommanders();
      refreshAuthMode();
    });
    $('btn-pending-logout').addEventListener('click', logout);
    $('btn-retry').addEventListener('click', boot);

    // 房间
    $('btn-join-room').addEventListener('click', joinRoom);
    $('room-pass').addEventListener('input', function () {
      clearTimeout(lookupTimer);
      lookupTimer = setTimeout(lookupRoomPreset, 400);
    });
    $('room-pass').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') joinRoom();
    });

    // 翻译：输入即显示加载三点并停顿自动翻译；回车存房间；Ctrl+回车立即翻译
    $('t-input').addEventListener('input', function () {
      var text = currentInput();
      if (!text) { clearTimeout(debounceTimer); setResultState('empty'); state.lastSource = null; return; }
      if (text !== state.lastSource) setResultState('loading');
      scheduleAutoTranslate();
    });
    $('t-input').addEventListener('keydown', function (e) {
      if (e.key === 'Backspace' && !e.isComposing) {
        // 模块回退：光标贴快捷插入片段末尾时整块删除，不逐字
        var ta = e.target, pos = ta.selectionStart;
        if (pos === ta.selectionEnd && pos > 0) {
          var mod = matchModuleBefore(ta.value, pos);
          if (mod) {
            e.preventDefault();
            ta.value = ta.value.slice(0, pos - mod.length) + ta.value.slice(pos);
            ta.setSelectionRange(pos - mod.length, pos - mod.length);
            ta.dispatchEvent(new Event('input'));
          }
        }
      } else if (e.key === 'Delete' && !e.isComposing) {
        var ta2 = e.target, pos2 = ta2.selectionStart;
        if (pos2 === ta2.selectionEnd) {
          var mod2 = matchModuleAfter(ta2.value, pos2);
          if (mod2) {
            e.preventDefault();
            ta2.value = ta2.value.slice(0, pos2) + ta2.value.slice(pos2 + mod2.length);
            ta2.setSelectionRange(pos2, pos2);
            ta2.dispatchEvent(new Event('input'));
          }
        }
      } else if (e.key === 'Enter') {
        if (e.isComposing) return;   // 中文输入法选字回车，不触发
        e.preventDefault();
        clearTimeout(debounceTimer);
        if (e.ctrlKey || e.metaKey) { translateNow({ silent: false, force: true }); }
        else { sendCurrent(); }
      }
    });
    // 复制=发送：与回车同一流程（复制译文+存入房间+清空），单独发送按钮已取消
    $('btn-copy').addEventListener('click', function () {
      sendCurrent();
    });
    $('c-btn-copy').addEventListener('click', function () {
      copyText(state.cmpResult || '').then(function () { logCopyUsage('cmp'); toast('已复制对比译文'); $('t-input').focus(); })
        .catch(function () { toast('复制失败，请手动选择复制', true); });
    });
    // 对比模式开关：切换后若有输入立即重译
    Array.prototype.forEach.call(document.querySelectorAll('#cmp-row .chip'), function (btn) {
      btn.addEventListener('click', function () {
        var mode = btn.getAttribute('data-cmp');
        if (mode === state.cmp) return;
        state.cmp = mode;
        Array.prototype.forEach.call(document.querySelectorAll('#cmp-row .chip'), function (b) {
          b.classList.toggle('active', b === btn);
        });
        $('cmp-col').classList.toggle('hidden', mode === 'off');
        $('main-head').classList.toggle('hidden', mode === 'off');
        state.lastSource = null;
        translateNow({ silent: true, force: true });
      });
    });
    // 引擎开关：左栏主引擎切换；双模型下右栏自动变为另一引擎
    Array.prototype.forEach.call(document.querySelectorAll('#engine-row .chip'), function (btn) {
      btn.addEventListener('click', function () {
        var e = btn.getAttribute('data-engine');
        if (e === state.engine) return;
        state.engine = e;
        Array.prototype.forEach.call(document.querySelectorAll('#engine-row .chip'), function (b) {
          b.classList.toggle('active', b === btn);
        });
        state.lastSource = null;
        state.lastCmp = null;
        translateNow({ silent: true, force: true });
      });
    });
    // 采用：点击译文框即选中该栏作为提交内容
    $('t-result').addEventListener('click', function () { adoptCol('main'); });
    $('c-result').addEventListener('click', function () { adoptCol('cmp'); });
    // 双击译文框 = 采用该栏并直接提交（复制 + 存房间 + 清空）
    $('t-result').addEventListener('dblclick', function () { dblSubmit('main'); });
    $('c-result').addEventListener('dblclick', function () { dblSubmit('cmp'); });
    $('btn-soften').addEventListener('click', softenRetranslate);
    $('dir-from-zh').addEventListener('click', function () {
      if (state.dir === 'from_zh') return;
      state.dir = 'from_zh';
      state.lastSource = null;
      applyDirUI();
    });
    $('dir-to-zh').addEventListener('click', function () {
      if (state.dir === 'to_zh') return;
      state.dir = 'to_zh';
      state.lastSource = null;
      applyDirUI();
    });

    // 顶栏
    $('btn-inbox').addEventListener('click', openInbox);
    $('btn-history').addEventListener('click', openHistory);
    $('btn-admin').addEventListener('click', openAdmin);
    $('btn-glossary').addEventListener('click', function () {
      window.open('/glossary/admin', '_blank');   // 不带尾斜杠：服务路由 strict_slashes，/glossary/admin/ 会 404
    });
    // 自助改昵称：顶栏「改名」，保留 id/token/审批状态
    $('btn-rename').addEventListener('click', function () {
      var cur = state.user ? state.user.nickname : '';
      var name = window.prompt('修改昵称（2-8 个汉字）：', cur);
      if (name === null) return;
      name = name.trim();
      if (!name || name === cur) return;
      api('api/me/nickname', { method: 'PUT', body: { token: state.token, nickname: name } })
        .then(function (d) {
          state.user = d.user;
          renderTopbar();
          toast('昵称已修改为：' + d.user.nickname);
        }).catch(function (e) { toast(e.message, true); });
    });
    $('btn-switch-room').addEventListener('click', leaveRoom);
    $('btn-logout').addEventListener('click', logout);
    $('btn-theme').addEventListener('click', toggleTheme);
    $('btn-tones').addEventListener('click', openMyTones);
    $('btn-demo').addEventListener('click', startDemo);
    $('btn-preset-add-name').addEventListener('click', function () { openCharForm(null, 'name'); });
    $('btn-preset-add-guild').addEventListener('click', function () { openCharForm(null, 'guild'); });
    $('btn-preset-add-server').addEventListener('click', function () { openCharForm(null, 'server'); });
    $('btn-preset-add-prefix').addEventListener('click', function () { openCharForm(null, 'prefix'); });
    // 角色浮层：名称输入停顿自动预翻译，保存前可预览可改
    $('char-name').addEventListener('input', scheduleCharPreview);
    $('btn-char-save').addEventListener('click', saveChar);
    // 符号点选包裹
    Array.prototype.forEach.call(document.querySelectorAll('#char-symbols .chip'), function (btn) {
      btn.addEventListener('click', function () {
        applyWrapSymbol(btn.getAttribute('data-open'), btn.getAttribute('data-close'));
      });
    });
    $('btn-preset-add-cmd').addEventListener('click', function () { addPreset('cmd'); });
    $('btn-preset-edit').addEventListener('click', function () {
      presetsEditing = !presetsEditing;
      renderPresets();
    });
    applyThemeIcon();

    // 弹层关闭
    document.querySelectorAll('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () { $(btn.dataset.close).classList.add('hidden'); });
    });
    // 显示/隐藏密码（眼睛图标切换）
    document.querySelectorAll('.pass-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var input = $(btn.dataset.target);
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.querySelector('.icon-eye').classList.toggle('hidden', show);
        btn.querySelector('.icon-eye-off').classList.toggle('hidden', !show);
      });
    });
    document.querySelectorAll('.overlay').forEach(function (ov) {
      ov.addEventListener('click', function (e) { if (e.target === ov) ov.classList.add('hidden'); });
    });

    // 管理面板
    $('btn-admin-do-login').addEventListener('click', adminLogin);
    bindSettings();
    document.querySelectorAll('.admin-tabs .tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        document.querySelectorAll('.admin-tabs .tab').forEach(function (t) { t.classList.remove('active'); });
        tab.classList.add('active');
        $('admin-tab-rooms').classList.toggle('hidden', tab.dataset.tab !== 'rooms');
        $('admin-tab-apps').classList.toggle('hidden', tab.dataset.tab !== 'apps');
        $('admin-tab-tones').classList.toggle('hidden', tab.dataset.tab !== 'tones');
        $('admin-tab-usage').classList.toggle('hidden', tab.dataset.tab !== 'usage');
        $('admin-tab-users').classList.toggle('hidden', tab.dataset.tab !== 'users');
        $('admin-tab-traces').classList.toggle('hidden', tab.dataset.tab !== 'traces');
        $('admin-tab-perf').classList.toggle('hidden', tab.dataset.tab !== 'perf');
        if (tab.dataset.tab === 'tones') loadToneEditor();
        if (tab.dataset.tab === 'usage') loadAdminUsage();
        if (tab.dataset.tab === 'users') loadAdminUsers();
        if (tab.dataset.tab === 'traces') loadAdminTraces();
        if (tab.dataset.tab === 'perf') loadAdminPerf();
      });
    });
  }

  function logout() {
    state.token = '';
    state.user = null;
    state.room = null;
    clearTimers();
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_ROOM);
    show('view-auth');
    loadCommanders();
    refreshAuthMode();
  }

  document.addEventListener('DOMContentLoaded', function () {
    bind();
    toggleCommanderSelect();
    renderRoomLangChips();
    // 语气栏单源：有身份走 /my-tones（默认+个人合并），无身份才退全局 /tones
    if (state.token) refreshMyTonesChips(); else loadTones();
    boot();
  });
})();
