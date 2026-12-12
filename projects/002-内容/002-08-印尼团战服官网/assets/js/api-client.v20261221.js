/* ============================================================
 * DKL API Client v1 — 用户端 API 封装（认证仅 AuthToken 头，原样票据）
 * 依据：reference/openapi.json（test 环境 https://test.userapi.dinoraid.com/v1）
 * 依赖：core.js（DKL.store / DKL.state）
 * 接入：DKL.api.login(...) 等；成功登录后 DKL.state.auth = {token, username}
 * ============================================================ */
(function () {
  'use strict';

  var DKL = window.DKL;
  if (!DKL) { if (window.console) console.error('[api] core.js 未加载'); return; }
  var store = DKL.store;

  var TOKEN_KEY = 'dkl_token';
  var USER_KEY = 'dkl_user';
  var apiUrl = (window.apiUrl || 'https://test.userapi.dinoraid.com/v1').replace(/\/$/, '');

  /* ---------- 工具 ---------- */
  function genIdem() {
    return 'o_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  /* ---------- 请求 ---------- */
  var TIMEOUT_MS = 10000;   // 全局超时：弱网/挂起时不无限等待
  function req(method, path, body, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (DKL.state.lang) headers['Accept-Language'] = DKL.state.lang;  // 商品文案随语言
    var token = opts.token != null ? opts.token : store.get(TOKEN_KEY, '');
    if (token) {
      // 认证头仅 AuthToken，值原样（不加 Bearer，也不发 Authorization）
      headers.AuthToken = token;
    }
    if (opts.headers) Object.keys(opts.headers).forEach(function (k) { headers[k] = opts.headers[k]; });

    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeout || TIMEOUT_MS) : null;
    var p = fetch(apiUrl + path, {
      method: method,
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        // 401 统一清会话；页面脚本按 opts.on401 处理跳转。
        // 仅当本次请求前确有本地 token（被动过期）时弹全局提示，避免首次进入/主动退出误报。
        if (res.status === 401 && opts.auto401 !== false) {
          var hadToken = !!api.getToken();
          api.logoutLocal();
          if (hadToken && window.DKL && DKL.sessionExpiredNotice) {
            try { DKL.sessionExpiredNotice(); } catch (e) { /* 提示条失败不影响流程 */ }
          }
          if (opts.on401) opts.on401(res, data);
        }
        return { status: res.status, ok: res.ok, data: data };
      });
    });
    if (timer) {
      p.then(function () { clearTimeout(timer); }, function () { clearTimeout(timer); });
    }
    return p;
  }

  /* ---------- 错误文案（服务端 localizedMessage 直接展示） ---------- */
  function errMessage(r) {
    if (!r || !r.data) return null;
    var d = r.data;
    if (d.metadata && d.metadata.localizedMessage) return d.metadata.localizedMessage;
    if (d.error && d.error.details && d.error.details.length) {
      for (var i = 0; i < d.error.details.length; i++) {
        var m = d.error.details[i].metadata;
        if (m && m.localizedMessage) return m.localizedMessage;
      }
    }
    if (d.error && d.error.message) return d.error.message;
    return null;
  }

  /* ---------- 会话 ---------- */
  /* 游戏账号 ID：API 字段为 userId（integer，如 13234120），兼容历史 gameUid */
  function normGameUid(o) {
    if (!o) return null;
    var v = o.userId != null ? o.userId
      : (o.gameUid != null ? o.gameUid
      : (o.userGameInfo && o.userGameInfo.gameUid != null ? o.userGameInfo.gameUid : null));
    return (v === null || v === '' || typeof v === 'undefined') ? null : v;
  }
  function restoreSession() {
    var t = store.get(TOKEN_KEY, '');
    var u = store.getJSON(USER_KEY, null);
    if (t) DKL.state.auth = { token: t, username: u ? u.username : '', gameUid: u ? normGameUid(u) : null };
    return DKL.state.auth || null;
  }
  function setSession(s) {
    var username = (s.user && s.user.username) || s.username || '';
    var gameUid = normGameUid(s.user || s);
    store.set(TOKEN_KEY, s.token);
    store.setJSON(USER_KEY, { username: username, gameUid: gameUid });
    DKL.state.auth = { token: s.token, username: username, gameUid: gameUid };
    if (typeof DKL.renderAuth === 'function') DKL.renderAuth(DKL.state.auth);
    return DKL.state.auth;
  }
  function logoutLocal() {
    store.del(TOKEN_KEY); store.del(USER_KEY);
    DKL.state.auth = null;
    if (typeof DKL.renderAuth === 'function') DKL.renderAuth(null);
  }

  /* ---------- 接口 ---------- */
  var api = {
    // 认证
    login: function (username, password) {
      return req('POST', '/login', { username: username, password: password }, { auto401: false })
        .then(function (r) {
          if (r.ok && r.data && r.data.token) setSession({ token: r.data.token, username: username, userId: r.data.userId });
          return r;
        });
    },
    checkLogin: function () {
      return req('GET', '/checkLogin', null, { auto401: false });
    },
    logout: function () {
      /* 主动注销：无论服务端成败，清本地会话后强制刷新，彻底重置页面登录态 */
      var reset = function (r) {
        logoutLocal();
        if (typeof location !== 'undefined' && location.reload) location.reload();
        return r;
      };
      return req('POST', '/logout', null, {}).then(reset, reset);
    },
    register: function (body) {
      return req('POST', '/register', body, { auto401: false });
    },
    checkUsername: function (username) {
      return req('GET', '/checkUsername?username=' + encodeURIComponent(username), null, { auto401: false });
    },
    sendPhoneCodeRegister: function (body) {
      // 注册用途：必传 phone + countryCode（purpose 已拆到接口名，不再传）
      return req('POST', '/sendPhoneCodeRegister', body, { auto401: false });
    },
    sendPhoneCodeChgPwd: function () {
      // 改密用途：需登录（AuthToken），无请求参数（号码取库、国家取账号自己的）
      return req('POST', '/sendPhoneCodeChgPwd', null, {});
    },
    sendPhoneCodeFindPwd: function (body) {
      // 找回密码用途：必传 username + phone + countryCode（免登）
      return req('POST', '/sendPhoneCodeFindPwd', body, { auto401: false });
    },
    getUserInfo: function () {
      return req('GET', '/getUserInfo', null, {});
    },
    changePassword: function (body, opts) {
      /* opts.token：忘记密码场景传 resetToken（放 AuthToken 头）；缺省用登录会话 token */
      return req('POST', '/changePassword', body, { token: opts && opts.token });
    },

    // 充值链路
    getProducts: function (countryCode) {
      // countryCode 必传（不允许为空）：商品目录/币种/渠道均按该国家返回
      return req('GET', '/getProducts?countryCode=' + encodeURIComponent(countryCode == null ? '' : countryCode), null, { auto401: false });
    },
    getServers: function () {
      return req('GET', '/getServers', null, { auto401: false });
    },
    getDownloadLinks: function () {
      // 下载入口（免登录）；国家口径由服务端按部署国家/会话判定，不传 countryCode
      return req('GET', '/getDownloadLinks', null, { auto401: false });
    },
    createOrder: function (body, idemKey) {
      // Idempotency-Key：同键重试原样 201；未消费并发 → 409 REQUEST_IN_PROGRESS
      return req('POST', '/createOrder', body, {
        headers: { 'Idempotency-Key': idemKey || genIdem() }
      });
    },
    checkStatus: function (orderId) {
      return req('GET', '/checkStatus/' + encodeURIComponent(orderId), null, {});
    },
    myOrders: function (pageToken) {
      var q = pageToken ? '?pageToken=' + encodeURIComponent(pageToken) : '';
      return req('GET', '/myOrders' + q, null, {});
    },

    // 会话 / 工具
    restoreSession: restoreSession,
    setSession: setSession,
    logoutLocal: logoutLocal,
    getToken: function () { return store.get(TOKEN_KEY, ''); },
    getUser: function () { return store.getJSON(USER_KEY, null); },
    errMessage: errMessage,
    genIdem: genIdem,
    apiUrl: apiUrl
  };

  DKL.api = api;
  api.restoreSession();

  /* 会话真实性校验：本地 token 可能已失效（过期/被后端清除）。
   * 用 checkLogin（OpenAPI 指定用途，返回 userId/username，不含 token）。
   * 401 → 清会话；网络/CORS/其他服务端错误 → 保留本地会话，避免后端抖动误伤。
   * 注意：getUserInfo 当前后端路由异常（返回 ORDER_NOT_FOUND），不可用于校验。 */
  if (DKL.state.auth) {
    api.checkLogin().then(function (r) {
      if (r.ok && r.data) {
        var s = r.data;
        var username = s.username || DKL.state.auth.username || '';
        var gameUid = normGameUid(s);
        DKL.state.auth = { token: DKL.state.auth.token, username: username, gameUid: gameUid };
        store.setJSON(USER_KEY, { username: username, gameUid: gameUid });
        if (typeof DKL.renderAuth === 'function') DKL.renderAuth(DKL.state.auth);
      } else if (r.status === 401) {
        api.logoutLocal();
        if (window.DKL && DKL.sessionExpiredNotice) {
          try { DKL.sessionExpiredNotice(); } catch (e) { /* 提示条失败不影响流程 */ }
        }
      }
    }).catch(function () { /* 网络失败：保持本地会话 */ });
  }
})();
