// ============================================================
// Analytics SDK v2（官网版）— 自包含埋点模块
// 依据：docs/analytics-sdk-spec.md（003-xx 道具管理 analytics.js 改造）
// 差异点：page 由 init 传入；ext 仅保留 ua(60)/referer(40)/url(路径) + 业务字段；
//        ur l 去域名；不用 sendBeacon；失败入 localStorage buffer。
// 接入：<script src="assets/js/analytics.js"></script>
//       window.Analytics.init(endpoint, 'index')
//       window.Analytics.setContext({ game_uid, site, lang, theme, logged_in })
// ============================================================
(function () {
  'use strict';

  var BUFFER_KEY = 'analytics_buffer_v1';
  var SESSION_KEY = 'analytics_session_id';
  var MAX_BUFFER = 50;

  function generate16DigitId() {
    var id = '';
    for (var i = 0; i < 16; i++) id += Math.floor(Math.random() * 10);
    return id;
  }

  function setSessionStorage(key, value) {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(key, typeof value === 'object' ? JSON.stringify(value) : value);
        return true;
      }
    } catch (e) {}
    return false;
  }

  function getSessionStorage(key) {
    try {
      if (typeof sessionStorage !== 'undefined') {
        var value = sessionStorage.getItem(key);
        try { return JSON.parse(value); } catch (e) { return value; }
      }
    } catch (e) {}
    return null;
  }

  var Analytics = {
    _endpoint: '',
    _page: '',
    _buffer: [],
    _sessionId: null,
    _context: {},
    _traceMeta: {},

    init(endpoint, page) {
      this._endpoint = endpoint || '';
      this._page = page || 'page';
      this._sessionId = this.getSessionId();
      this.flushBuffer();
      this.track('page_view', { load_time_ms: Math.round(performance.now()) });
    },

    setContext(ctx) {
      this._context = Object.assign({}, this._context, ctx);
    },

    _getUrlParam(name) {
      if (typeof window === 'undefined' || !window.location) return '';
      try {
        if (typeof URLSearchParams !== 'undefined') {
          return new URLSearchParams(window.location.search).get(name) || '';
        }
      } catch (e) {}
      var search = window.location.search || '';
      var match = search.match(new RegExp('[?&]' + name + '=([^&]*)'));
      return match ? decodeURIComponent(match[1]) : '';
    },

    _getAccessId() {
      var aid = getSessionStorage('accessid');
      if (!aid) { aid = generate16DigitId(); setSessionStorage('accessid', aid); }
      return aid;
    },

    getSessionId() {
      var sid = null;
      try { sid = localStorage.getItem(SESSION_KEY); } catch (e) {}
      if (!sid) { sid = getSessionStorage(SESSION_KEY); if (sid) { try { localStorage.setItem(SESSION_KEY, sid); } catch (e) {} } }
      if (!sid) {
        sid = 'sess_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        try { localStorage.setItem(SESSION_KEY, sid); } catch (e) {}
      }
      return sid;
    },

    _makeTraceId() {
      return 'trace_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    },

    _buildPayload(event, params, traceId) {
      var ctx = this._context || {};
      var ua = (typeof navigator !== 'undefined' ? navigator.userAgent : '').slice(0, 60);
      var referer = (typeof document !== 'undefined' ? (document.referrer || '') : '').slice(0, 40);
      var url = '';
      try {
        var urlObj = new URL(window.location.href);
        url = urlObj.pathname + urlObj.search;   // 去域名只留路径
      } catch (e) { url = (window.location.pathname || ''); }
      var ext = Object.assign({
        ua: ua,
        referer: referer,
        url: url
      }, params || {});
      // ext 长度红线 250：超出截断为合法 JSON；仍失败则降级为空对象（宁丢字段不挂流程）
      var extStr = JSON.stringify(ext);
      if (extStr.length > 250) {
        var cut = extStr.substring(0, 247) + '"…"';
        try { ext = JSON.parse(cut); } catch (e) { ext = {}; }
      }
      var payload = {
        page: this._page,
        accessid: this._getAccessId(),
        source: this._getUrlParam('source'),
        anchor: this._getUrlParam('anchor'),
        channel: this._getUrlParam('channel'),
        event: event,
        session_id: this._sessionId,
        trace_id: traceId || null,
        game_uid: ctx.game_uid != null ? String(ctx.game_uid) : null,
        server_id: ctx.server_id || null,
        create_time: Date.now(),
        ext: JSON.stringify(ext)
      };
      return payload;
    },

    track(event, params) {
      this.send(this._buildPayload(event, params));
    },

    startTrace(action, extraParams) {
      var traceId = this._makeTraceId();
      this._traceMeta[traceId] = { startTime: Date.now(), action: action };
      this.send(this._buildPayload('trace_start', Object.assign({ action: action }, extraParams || {}), traceId));
      return traceId;
    },

    traceStep(traceId, event, params) {
      if (!traceId) { this.track(event, params); return; }
      this.send(this._buildPayload(event, params, traceId));
    },

    endTrace(traceId, result, params) {
      if (!traceId) return;
      var meta = this._traceMeta[traceId];
      var duration = meta ? (Date.now() - meta.startTime) : null;
      this.send(this._buildPayload('trace_end', Object.assign({ result: result, duration_ms: duration }, params || {}), traceId));
      delete this._traceMeta[traceId];
    },

    send(payload) {
      if (window.console) console.log('send [Analytics]', payload.event, payload.ext);
      if (!this._endpoint) return;   // 上报地址未配置 → 仅控制台（预留后端地址后自动上报）
      try {
        fetch(this._endpoint, {
          method: 'POST',
          body: JSON.stringify(payload),
          keepalive: true,
          headers: { 'Content-Type': 'application/json' }
        }).catch(function () { this._pushToBuffer(payload); }.bind(this));
      } catch (e) {
        this._pushToBuffer(payload);
      }
    },

    _pushToBuffer(payload) {
      try {
        var buf = JSON.parse(localStorage.getItem(BUFFER_KEY) || '[]');
        buf.push(payload);
        if (buf.length > MAX_BUFFER) buf = buf.slice(-MAX_BUFFER);
        localStorage.setItem(BUFFER_KEY, JSON.stringify(buf));
      } catch (e) {}
    },

    flushBuffer() {
      try {
        var buf = JSON.parse(localStorage.getItem(BUFFER_KEY) || '[]');
        if (!buf.length) return;
        localStorage.removeItem(BUFFER_KEY);
        buf.forEach(function (p) { this.send(p); }.bind(this));
      } catch (e) {}
    }
  };

  window.Analytics = Analytics;
})();
