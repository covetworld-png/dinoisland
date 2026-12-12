/* ============================================================
 * DKL Core v1 — 官网全站公共内核（站点/i18n/主题/导航/页脚/菜单）
 * 依赖：无。被所有页面在 <head> 中同步加载。
 * 页面接入：DKL.onReady(cb) 注册页面逻辑；DKL.regI18n(pageDict) 合并页面文案。
 * ============================================================ */
(function () {
  'use strict';

  /* ---------- 设计预览条开关（默认关闭；?preview=1 或 ?pv=1 开启） ---------- */
  try {
    var pvq = new URLSearchParams(location.search);
    var pvOn = pvq.get('preview') || pvq.get('pv');
    if (pvOn && pvOn !== '0' && pvOn !== 'false') document.documentElement.classList.add('pv-on');
  } catch (e) {}

  /* ---------- 本地存储封装 ---------- */
  var store = {
    get: function (k, d) { try { return localStorage.getItem(k) || d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} },
    getJSON: function (k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } },
    setJSON: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };

  /* ---------- HTML 转义（API 数据渲染前必用） ---------- */
  var escMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return escMap[c]; });
  }

  /* ---------- 站点常量（全站唯一事实源） ---------- */
  var SITES = {
    vn: {
      brand: 'ĐẢO KHỦNG LONG', domain: 'daokhunglong.vn', dialCode: '84',
      currency: 'VND', langs: ['vi', 'zh', 'en'], defaultLang: 'vi',
      country: 'VN',
      links: [{ key: 'footer.link.recruit', url: 'https://www.dinoraid.com/talent/recruitment.html' }],
      note: ''
    },
    id: {
      brand: 'DINOSAUR ISLAND', domain: 'dinoraid.com', dialCode: '62',
      currency: 'IDR', langs: ['id', 'zh', 'en'], defaultLang: 'id',
      country: 'ID',
      links: [
        { key: 'footer.link.vnsite',   url: 'https://daokhunglong.vn' },
        { key: 'footer.link.recruit2', url: 'https://www.dinoraid.com/talent/recruitment-v2.html' }
      ],
      note: '⚠️ IDR 价格 / 品牌名为占位示例'
    }
  };
  var LANG_NAMES = { vi: 'Tiếng Việt', id: 'Bahasa Indonesia', zh: '中文', en: 'English' };
  var SITE_META = { vn: { flag: '🇻🇳', code: 'VN' }, id: { flag: '🇮🇩', code: 'ID' } };

  /* ---------- 全站公共文案（导航/页脚/用户菜单/浮动件/空态） ---------- */
  var CORE_I18N = {
    zh: {
      'nav.home': '回到首页', 'nav.intro': '游戏介绍', 'nav.orders': '订单列表',
      'user.account': '登录账号', 'user.gameid': '游戏账号', 'user.center': '个人中心',
      'uc.verify': '认证手机', 'uc.change': '修改密码', 'uc.logout': '退出登录',
      'guest.login': '登录', 'guest.register': '注册',
      'site.vn': '越南站', 'site.id': '印尼站',
      'float.qr': '客服', 'float.download': '下载游戏',
      'footer.tagline': '恐龙岛 · 充值中心', 'footer.links': '友情链接',
      'footer.link.recruit': '主播招聘', 'footer.link.recruit2': '主播招聘', 'footer.link.vnsite': '越南官网',
      'empty.default': '暂无内容，敬请期待', 'empty.filter': '没有匹配的结果', 'empty.filter.clear': '清除筛选',
      'empty.product': '暂无可售商品，请稍后再试', 'empty.server': '暂无可选区服', 'empty.order': '暂无订单', 'empty.order.cta': '去充值',
      'state.loading': '加载中…', 'state.error': '加载失败，请重试', 'state.retry': '重试',
      'session.expired': '登录已过期，请重新登录'
    },
    vi: {
      'nav.home': 'Trang chủ', 'nav.intro': 'Giới thiệu game', 'nav.orders': 'Đơn hàng',
      'user.account': 'Tài khoản', 'user.gameid': 'ID Game', 'user.center': 'Cá nhân',
      'uc.verify': 'Xác minh SĐT', 'uc.change': 'Đổi mật khẩu', 'uc.logout': 'Đăng xuất',
      'guest.login': 'Đăng nhập', 'guest.register': 'Đăng ký',
      'site.vn': 'Việt Nam', 'site.id': 'Indonesia',
      'float.qr': 'CSKH', 'float.download': 'Tải game',
      'footer.tagline': 'Đảo Khủng Long · Trung tâm nạp tiền', 'footer.links': 'Liên kết',
      'footer.link.recruit': 'Tuyển dụng streamer', 'footer.link.recruit2': 'Tuyển dụng streamer', 'footer.link.vnsite': 'Website Việt Nam',
      'empty.default': 'Chưa có nội dung, xin chờ đợi', 'empty.filter': 'Không có kết quả phù hợp', 'empty.filter.clear': 'Xóa bộ lọc',
      'empty.product': 'Hiện chưa có gói nạp, vui lòng thử lại sau', 'empty.server': 'Chưa có máy chủ khả dụng', 'empty.order': 'Chưa có đơn hàng', 'empty.order.cta': 'Đi nạp',
      'state.loading': 'Đang tải…', 'state.error': 'Tải không thành công, thử lại', 'state.retry': 'Thử lại',
      'session.expired': 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại'
    },
    en: {
      'nav.home': 'Home', 'nav.intro': 'Game Intro', 'nav.orders': 'Orders',
      'user.account': 'Account', 'user.gameid': 'Game ID', 'user.center': 'Profile',
      'uc.verify': 'Verify phone', 'uc.change': 'Change password', 'uc.logout': 'Log out',
      'guest.login': 'Sign in', 'guest.register': 'Sign up',
      'site.vn': 'Vietnam', 'site.id': 'Indonesia',
      'float.qr': 'Support', 'float.download': 'Download',
      'footer.tagline': 'Dinosaur Island · Top-Up Center', 'footer.links': 'Links',
      'footer.link.recruit': 'Anchor Recruitment', 'footer.link.recruit2': 'Anchor Recruitment', 'footer.link.vnsite': 'Vietnam Official Site',
      'empty.default': 'No content yet', 'empty.filter': 'No matching results', 'empty.filter.clear': 'Clear filter',
      'empty.product': 'No products available, please try later', 'empty.server': 'No server available', 'empty.order': 'No orders yet', 'empty.order.cta': 'Top up',
      'state.loading': 'Loading…', 'state.error': 'Failed to load, please retry', 'state.retry': 'Retry',
      'session.expired': 'Session expired, please sign in again'
    },
    id: {
      'nav.home': 'Beranda', 'nav.intro': 'Pengenalan Game', 'nav.orders': 'Pesanan',
      'user.account': 'Akun', 'user.gameid': 'ID Game', 'user.center': 'Profil',
      'uc.verify': 'Verifikasi HP', 'uc.change': 'Ganti sandi', 'uc.logout': 'Keluar',
      'guest.login': 'Masuk', 'guest.register': 'Daftar',
      'site.vn': 'Vietnam', 'site.id': 'Indonesia',
      'float.qr': 'CS', 'float.download': 'Unduh',
      'footer.tagline': 'Dinosaur Island · Pusat Top Up', 'footer.links': 'Tautan',
      'footer.link.recruit': 'Rekrut Streamer', 'footer.link.recruit2': 'Rekrut Streamer', 'footer.link.vnsite': 'Situs Vietnam',
      'empty.default': 'Belum ada konten, mohon tunggu', 'empty.filter': 'Tidak ada hasil yang cocok', 'empty.filter.clear': 'Hapus filter',
      'empty.product': 'Belum ada paket top up, coba lagi nanti', 'empty.server': 'Belum ada server tersedia', 'empty.order': 'Belum ada pesanan', 'empty.order.cta': 'Top up',
      'state.loading': 'Memuat…', 'state.error': 'Gagal memuat, coba lagi', 'state.retry': 'Coba lagi',
      'session.expired': 'Sesi login telah berakhir, silakan masuk lagi'
    }
  };

  /* ---------- 状态：site / lang / theme / 预览参数 ---------- */
  var params = new URLSearchParams(location.search);
  var pvStore = store.getJSON('dkl_pv_lang_theme', {});
  var defaultTheme = (function () {
    try { return store.get('dkl_pv_theme', null) || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'); }
    catch (e) { return 'dark'; }
  })();
  var state = {
    site: params.get('site') || pvStore.site || 'vn',
    lang: params.get('lang') || pvStore.lang || 'vi',
    theme: params.get('theme') || pvStore.theme || defaultTheme,
    // 页面级预览参数：由各页读取，core 只做存取
    pv: {
      tiers: store.get('dkl_pv_tiers', null),
      promo: store.get('dkl_pv_promo', null),
      sheen: store.get('dkl_pv_sheen', null),
      // 登录态演示：仅本次会话内存生效（不读 localStorage 残留，避免未登录显示假登录态）
      auth: null
    }
  };
  if (state.site !== 'vn' && state.site !== 'id') state.site = 'vn';
  // 语言必须属于当前站点白名单（服务端按站点限定语言，禁止跨站语言错配）
  if (SITES[state.site].langs.indexOf(state.lang) < 0) state.lang = SITES[state.site].defaultLang;
  if (state.theme !== 'light' && state.theme !== 'dark') state.theme = 'dark';

  /* ---------- i18n 合并 ---------- */
  var pageDicts = [];
  function regI18n(dict) { pageDicts.push(dict); }
  function t(key) {
    if (key == null) return '';
    var d = CORE_I18N[state.lang] || {};
    if (d[key] != null) return d[key];
    for (var i = 0; i < pageDicts.length; i++) {
      var pd = pageDicts[i][state.lang];
      if (pd && pd[key] != null) return pd[key];
      var pdEn = pageDicts[i].en;
      if (pdEn && pdEn[key] != null) return pdEn[key];
    }
    return key;
  }

  /* ---------- DOM 工具 ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  /* ---------- 应用主题（含首屏防闪烁：core.js 在 head 同步执行） ---------- */
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    $$('.pv-btn[data-theme]').forEach(function (b) { b.classList.toggle('on', b.dataset.theme === state.theme); });
    $$('.pv-btn[data-pv-theme]').forEach(function (b) { b.classList.toggle('on', b.dataset.pvTheme === state.theme); });
    $$('.pv-btn[data-pv-site]').forEach(function (b) { b.classList.toggle('on', b.dataset.pvSite === state.site); });
    $$('.pv-btn[data-pv-lang]').forEach(function (b) { b.classList.toggle('on', b.dataset.pvLang === state.lang); });
  }

  /* ---------- 应用 i18n ---------- */
  function applyI18n() {
    document.documentElement.lang = state.lang;
    $$('[data-i18n]').forEach(function (el) { el.textContent = t(el.dataset.i18n); });
    $$('[data-i18n-ph]').forEach(function (el) { el.setAttribute('placeholder', t(el.dataset.i18nPh)); });
  }

  /* ---------- 品牌 ---------- */
  function renderBrand() {
    var s = SITES[state.site];
    var b = $('#brand'); if (b) b.textContent = s.brand;
    var bf = $('#brand-foot'); if (bf) bf.textContent = s.brand;
    var bc = $('#brand-copy'); if (bc) bc.textContent = s.brand;
    var fd = $('#foot-domain'); if (fd) fd.textContent = s.domain;
    var sf = $('#site-flag'); if (sf) sf.textContent = SITE_META[state.site].flag;
    var sl = $('#site-label'); if (sl) sl.textContent = SITE_META[state.site].code;
  }

  /* ---------- 页脚链接 ---------- */
  function renderFooterLinks() {
    var el = $('#footer-links');
    if (!el) return;
    el.innerHTML = SITES[state.site].links.map(function (l) {
      return '<a href="' + esc(l.url) + '" target="_blank" rel="noopener">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/></svg>' +
        esc(t(l.key)) + '</a>';
    }).join('');
  }

  /* ---------- 语言菜单 ---------- */
  function renderLangMenu() {
    var menu = $('#lang-menu');
    if (!menu) return;
    menu.innerHTML = SITES[state.site].langs.map(function (l) {
      return '<button data-lang="' + l + '" class="' + (l === state.lang ? 'on' : '') + '">' +
        '<span>' + LANG_NAMES[l] + '</span><span>' + (l === state.lang ? '✓' : '') + '</span></button>';
    }).join('');
    $('#lang-cur').textContent = state.lang.toUpperCase();
    menu.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () { setLang(b.dataset.lang); });
    });
  }

  /* ---------- 站点菜单 ---------- */
  function renderSiteMenu() {
    var menu = $('#site-menu');
    if (!menu) return;
    menu.innerHTML = ['vn', 'id'].map(function (s) {
      return '<button data-site="' + s + '" class="' + (s === state.site ? 'on' : '') + '">' +
        '<span><span class="cc">' + SITE_META[s].flag + '</span>' + t('site.' + s) + '</span>' +
        '<span>' + (s === state.site ? '✓' : '') + '</span></button>';
    }).join('');
    menu.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () { setSite(b.dataset.site); });
    });
  }

  /* ---------- 导航链接带 ?site=&lang= ---------- */
  function syncNavLinks() {
    $$('.nav-orders').forEach(function (a) {
      var u = new URL(a.getAttribute('href'), location.href);
      u.searchParams.set('site', state.site);
      u.searchParams.set('lang', state.lang);
      a.href = u.pathname + u.search + u.hash;
    });
    $$('a[href]').forEach(function (a) {
      if (a.classList.contains('nav-orders')) return;
      var h = a.getAttribute('href') || '';
      if (/\.html(?:$|[?#])/.test(h) && !/^https?:/.test(h) && !/^#/.test(h)) {
        var u = new URL(h, location.href);
        if (u.origin === location.origin) {
          u.searchParams.set('site', state.site);
          u.searchParams.set('lang', state.lang);
          a.href = u.pathname + u.search + u.hash;
        }
      }
    });
  }

  /* ---------- 官网首页链接按站点域名（VN→daokhunglong.vn；其余→dinoraid.com） ---------- */
  function syncDomainLinks() {
    var home = (state.site === 'vn' ? 'https://' : 'https://www.') + SITES[state.site].domain + '/';
    $$('a[href*="daokhunglong.vn"], a[href*="dinoraid.com"]').forEach(function (a) {
      if (a.closest('.foot-links-row')) return;      // 友链保持原样
      if (a.href.indexOf('/talent/') >= 0) return;   // 招聘链接保持原样
      if (a.href === home) return;
      a.href = home;
    });
  }

  /* ---------- 登录态渲染（guest/user 切换） ---------- */
  /* authMode: 'guest' | 'user'（真实 token 存在时由 api-client 覆写为 user） */
  function renderAuth(user) {
    var ui = $('#user-info'), gl = $('#guest-links');
    var loggedIn = !!user;
    if (ui) ui.hidden = !loggedIn;
    if (gl) gl.hidden = !!loggedIn;
    if (loggedIn && ui) {
      var n = ui.querySelector('.ui-account b'); if (n) n.textContent = esc(user.username || '');
      var g = ui.querySelector('.ui-extra b'); if (g && user.gameUid != null) g.textContent = esc(String(user.gameUid));
    }
  }

  /* ---------- 状态切换（存参 + 刷新） ---------- */
  function saveState() {
    store.setJSON('dkl_pv_lang_theme', { lang: state.lang, theme: state.theme, site: state.site });
  }
  function setLang(l) {
    if (SITES[state.site].langs.indexOf(l) < 0) l = SITES[state.site].defaultLang;
    state.lang = l; saveState(); refreshAll();
  }
  function setSite(s) {
    state.site = s;
    if (SITES[s].langs.indexOf(state.lang) < 0) state.lang = SITES[s].defaultLang;
    saveState(); refreshAll();
  }
  function setTheme(th) {
    state.theme = th; store.set('dkl_pv_theme', th); saveState();
    applyTheme(); refreshThemeIcons();
  }

  /* ---------- 主题图标 ---------- */
  var SUN_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  var MOON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  function refreshThemeIcons() {
    var bt = $('#theme-btn');
    if (bt) bt.innerHTML = state.theme === 'dark' ? SUN_SVG : MOON_SVG;
  }

  /* ---------- 菜单开关（lang/site/uc 下拉） ---------- */
  function bindMenus() {
    var langBtn = $('#lang-btn'), langMenu = $('#lang-menu');
    var siteBtn = $('#site-btn'), siteMenu = $('#site-menu');
    var ucBtn = $('#uc-btn'), ucMenu = $('#uc-menu');
    function closeAll(except) {
      if (langMenu && langMenu !== except) langMenu.classList.remove('open');
      if (siteMenu && siteMenu !== except) siteMenu.classList.remove('open');
      if (ucMenu && ucMenu !== except) ucMenu.classList.remove('open');
    }
    if (langBtn && langMenu) langBtn.addEventListener('click', function (e) { e.stopPropagation(); closeAll(langMenu); langMenu.classList.toggle('open'); });
    if (siteBtn && siteMenu) siteBtn.addEventListener('click', function (e) { e.stopPropagation(); closeAll(siteMenu); siteMenu.classList.toggle('open'); });
    if (ucBtn && ucMenu) ucBtn.addEventListener('click', function (e) { e.stopPropagation(); closeAll(ucMenu); ucMenu.classList.toggle('open'); });
    document.addEventListener('click', closeAll);
  }

  /* ---------- 主题按钮 ---------- */
  function bindThemeBtn() {
    var bt = $('#theme-btn');
    if (bt) bt.addEventListener('click', function () { setTheme(state.theme === 'dark' ? 'light' : 'dark'); });
  }

  /* ---------- 通用 PV 按钮（data-pv-site / data-pv-lang / data-pv-theme） ---------- */
  function bindPvButtons() {
    $$('.pv-btn[data-pv-site]').forEach(function (b) {
      b.addEventListener('click', function () { setSite(b.dataset.pvSite); });
    });
    $$('.pv-btn[data-pv-lang]').forEach(function (b) {
      b.addEventListener('click', function () { setLang(b.dataset.pvLang); });
    });
    $$('.pv-btn[data-pv-theme]').forEach(function (b) {
      b.addEventListener('click', function () { setTheme(b.dataset.pvTheme); });
    });
    $$('.pv-btn[data-pv-tiers]').forEach(function (b) {
      b.addEventListener('click', function () {
        store.set('dkl_pv_tiers', b.dataset.pvTiers);
        location.reload();
      });
    });
    $$('.pv-btn[data-pv-auth]').forEach(function (b) {
      b.addEventListener('click', function () {
        // 登录态演示：仅内存生效（不持久化），真实会话不受影响
        state.pv.auth = b.dataset.pvAuth;
        $$('.pv-btn[data-pv-auth]').forEach(function (x) { x.classList.toggle('on', x === b); });
        var real = state.auth;
        if (real) renderAuth({ username: real.username || '', gameUid: real.gameUid });
        else renderAuth(b.dataset.pvAuth === 'user' ? { username: '', gameUid: null } : null);
      });
    });
  }

  /* ---------- 空态组件 ---------- */
  function emptyState(key) {
    return '<div class="empty-state">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>' +
      '<p>' + esc(t(key)) + '</p></div>';
  }

  /* ---------- 登录过期全局提示条（被动 401 时由 api-client 调用） ---------- */
  function sessionExpiredNotice() {
    if (document.getElementById('dkl-expired-bar')) return null;
    var d = window.DKL || {};
    var msg = d.t ? d.t('session.expired') : '登录已过期，请重新登录';
    var loginLabel = d.t ? d.t('guest.login') : '登录';
    var q = ['expired=1'];
    if (d.state) {
      if (d.state.site) q.push('site=' + encodeURIComponent(d.state.site));
      if (d.state.lang) q.push('lang=' + encodeURIComponent(d.state.lang));
    }
    // 回跳：仅允许站内 .html 页，防开放重定向
    var page = location.pathname.split('/').pop();
    if (page && /^[\w-]+\.html$/.test(page)) {
      q.push('from=' + encodeURIComponent(page + location.search + location.hash));
    }
    var bar = document.createElement('div');
    bar.id = 'dkl-expired-bar';
    bar.className = 'dkl-expired-bar';
    bar.setAttribute('role', 'alert');
    bar.innerHTML =
      '<span class="dkl-expired-msg">' + esc(msg) + '</span>' +
      '<a class="dkl-expired-login" href="login.html?' + q.join('&') + '">' + esc(loginLabel) + '</a>' +
      '<button type="button" class="dkl-expired-close" aria-label="close">&times;</button>';
    bar.addEventListener('click', function (e) {
      if (e.target && e.target.classList && e.target.classList.contains('dkl-expired-close')) bar.remove();
    });
    document.body.appendChild(bar);
    return bar;
  }

  /* ---------- 页面就绪钩子 ---------- */
  var readyFns = [];
  function onReady(fn) { readyFns.push(fn); }
  function fireReady() { readyFns.forEach(function (fn) { try { fn(); } catch (e) { if (window.console) console.error('[DKL] page handler:', e); } }); }

  /* ---------- 导航溢出检测（可横向滑动时启用渐隐遮罩） ---------- */
  function syncNavFade() {
    $$('.topnav nav').forEach(function (n) {
      n.classList.toggle('is-scroll', n.scrollWidth - n.clientWidth > 1);
    });
  }

  /* ---------- 按站点显隐（data-site-only="vn" 等） ---------- */
  function applySiteOnly() {
    $$('[data-site-only]').forEach(function (el) {
      var list = (el.getAttribute('data-site-only') || '').split(/[\s,]+/);
      el.hidden = list.indexOf(state.site) < 0;
    });
  }

  /* ---------- 全量刷新（页面脚本可覆写扩展） ---------- */
  function refreshAll() {
    applyTheme(); applyI18n(); renderBrand(); renderFooterLinks();
    renderLangMenu(); renderSiteMenu(); syncNavLinks(); syncDomainLinks(); refreshThemeIcons(); applySiteOnly();
    var pn = $('#pv-note'); if (pn) pn.textContent = SITES[state.site].note || '';
    var ext = DKL.refreshExt || function () {};
    ext();
  }

  /* ---------- 导出 ---------- */
  var DKL = {
    store: store, esc: esc, t: t, regI18n: regI18n,
    SITES: SITES, LANG_NAMES: LANG_NAMES, SITE_META: SITE_META,
    state: state,
    $: $, $$: $$, emptyState: emptyState,
    applyTheme: applyTheme, applyI18n: applyI18n,
    renderBrand: renderBrand, renderFooterLinks: renderFooterLinks,
    renderLangMenu: renderLangMenu, renderSiteMenu: renderSiteMenu,
    syncNavLinks: syncNavLinks, renderAuth: renderAuth,
    setLang: setLang, setSite: setSite, setTheme: setTheme,
    onReady: onReady, refreshAll: refreshAll,
    sessionExpiredNotice: sessionExpiredNotice,
    refreshExt: null
  };
  window.DKL = DKL;

  /* ---------- 初始化（head 同步执行；DOM 部分等待 ready） ---------- */
  applyTheme();
  function boot() {
    bindMenus(); bindThemeBtn(); bindPvButtons();
    renderBrand(); renderFooterLinks(); renderLangMenu(); renderSiteMenu();
    syncNavLinks(); syncDomainLinks(); applyI18n(); refreshThemeIcons(); applySiteOnly();
    applyTheme();   // head 同步执行时 body 未解析，此处重调以高亮 pv-btn
    syncNavFade();
    window.addEventListener('resize', syncNavFade);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(syncNavFade);
    fireReady();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
