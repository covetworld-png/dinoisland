/* =====================================================================
 * 军团员工账号管理后台 - 纯前端 SPA（无外部依赖）
 *
 * [部署规范 - 硬性，编辑本文件前必读]
 * 1. prod 部署必须等用户显式指令（"上 prod" / "部署生产"），禁止自主双端同步
 * 2. 所有改动顺序：本地校验 -> 部署 test 验证 -> 用户确认 -> 才可 prod
 * 3. 编码前先备份：cp 本文件 xxx.bak-$(date)
 * 4. 修改后提交 git（push 需用户显式确认）
 * 5. 违例示例（2026-09-12）：昵称列/改名告警未经确认直接上 prod —— 禁止再犯
 * ===================================================================== */
'use strict';

/* ================= 工具 ================= */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeFilename(s) {
  return String(s || '').trim().replace(/[\\/:*?"<>|\s]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
}

// 薪资结构：MA 存储与源头一致的数字编码 1-5（2026-09-12 用户裁定）
// 1=纯底薪 2=纯分成-固定 3=底薪+分成 4=底薪+阶梯分成 5=计件；无「纯分成-阶梯」
const SALARY_LABELS = { 1: '纯底薪', 2: '纯分成-固定', 3: '底薪+分成', 4: '底薪+阶梯分成', 5: '计件' };
const GENDER_LABELS = { 1: '男', 2: '女' };
function genderLabel(v) {
  if (v === null || v === undefined || v === '') return '';
  return GENDER_LABELS[String(v).trim()] || String(v);
}
function salaryLabel(v) {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).trim();
  // 兼容历史中文值（旧数据修复前）
  const rev = { '纯底薪': '1', '纯分成-固定': '2', '底薪+分成': '3', '底薪+阶梯分成': '4', '计件': '5', '纯分成-阶梯': '' };
  if (SALARY_LABELS[s]) return SALARY_LABELS[s];
  if (s in rev && rev[s]) return SALARY_LABELS[rev[s]];
  return s;
}
function salaryKey(v) {
  // 中文 → 数字编码（导入/编辑时反向兼容）
  const m = { '纯底薪': '1', '纯分成-固定': '2', '底薪+分成': '3', '底薪+阶梯分成': '4', '计件': '5' };
  const s = String(v == null ? '' : v).trim();
  if (SALARY_LABELS[s]) return s;
  if (s in m) return m[s];
  return s;
}

function showToast(msg, type, durationMs) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast ' + (type || '');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), durationMs || 2600);
}

function showView(name) {
  ['loginView', 'portalView', 'adminView'].forEach(id => {
    $('#' + id).classList.toggle('hidden', id !== name);
  });
}

function openModal(id) { $('#' + id).classList.remove('hidden'); }
function closeModal(id) { $('#' + id).classList.add('hidden'); }

document.addEventListener('click', e => {
  const closer = e.target.closest('[data-close]');
  if (closer) closeModal(closer.getAttribute('data-close'));
});

/* ================= API 封装 ================= */

async function api(path, options) {
  const opts = options || {};
  const headers = opts.headers || {};
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  opts.headers = headers;
  // 统一相对路径（不带前导斜杠），适配 nginx /ma-test/ 挂载
  const res = await fetch('api/' + path, opts);
  if (res.status === 401) {
    state.username = null;
    showView('loginView');
    throw new Error('登录已失效，请重新登录');
  }
  let data;
  try { data = await res.json(); } catch (e) { throw new Error('响应格式错误（HTTP ' + res.status + '）'); }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || ('请求失败（HTTP ' + res.status + '）'));
    err.data = data;  // 保留完整响应（如 need_confirm 结算防漏确认）
    throw err;
  }
  return data.data;
}

async function downloadFile(url, filename, loadingMsg) {
  if (loadingMsg) showToast(loadingMsg, '', 60000);
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 401) {
      state.username = null;
      showView('loginView');
      throw new Error('登录已失效，请重新登录');
    }
    if (!res.ok) {
      let msg = '下载失败（HTTP ' + res.status + '）';
      try {
        const data = await res.json();
        if (data.error) msg = data.error;
      } catch (e) { /* 后端返回二进制时忽略 JSON 解析 */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename || 'download';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
    showToast('下载已开始', 'success');
  } catch (err) {
    showToast(err.message, 'error');
    throw err;
  }
}

/* ================= 全局状态 ================= */

const state = {
  username: null,
  role: null,           // super / admin / viewer
  meta: null,           // api/meta 缓存
  options: {},          // options/employees、options/guilds 缓存
  module: 'employees',  // 当前后台模块
};

async function loadMeta() {
  if (!state.meta) state.meta = await api('meta');
  return state.meta;
}

async function loadOptions(kind, force) {
  if (force || !state.options[kind]) {
    state.options[kind] = await api('options/' + kind);
  }
  return state.options[kind];
}

// 加载 live_employees 全量（按 emp_no 索引），供陪玩映射回填 Discord 等
async function loadLiveEmpMap(force) {
  if (force || !state.liveEmpByNo) {
    const res = await api('live_employees?page_size=200');
    const map = {};
    (res.items || []).forEach(r => { map[r.emp_no] = r; });
    state.liveEmpByNo = map;
  }
  return state.liveEmpByNo;
}

function optionLabel(kind, id) {
  if (id === null || id === undefined || id === '') return '';
  const list = state.options[kind] || [];
  const hit = list.find(o => String(o.id) === String(id));
  return hit ? hit.label : ('#' + id);
}

/* ================= 角色 ================= */

const ROLE_LABELS = { super: '超级管理员', admin: '管理员', viewer: '特殊用户', operator: '场控', hr: 'HR' };

/* ================= 双语（中/越南语）：checkin / binding 模块文案 ================= */
function getLang() { return localStorage.getItem('ma_lang') || 'zh'; }
function setLang(l) {
  localStorage.setItem('ma_lang', l);
  updateLangBtn();
  if (state.module) switchModule(state.module); // 重渲染当前模块使新语言生效
}
function updateLangBtn() {
  var b = document.getElementById('langToggleBtn');
  if (b) b.textContent = getLang() === 'zh' ? 'VI' : '中';
  applyNavLang();
}
// 导航/顶栏等静态 HTML 元素双语：data-i18n="中文原文"，按当前语言替换首个文本节点
function applyNavLang() {
  var vi = getLang() === 'vi';
  $$('[data-i18n]').forEach(function(el) {
    var zh = el.getAttribute('data-i18n');
    var target = vi ? (VI_MAP[zh] || zh) : zh;
    if (el.childNodes.length && el.childNodes[0].nodeType === 3) {
      var tail = el.childNodes[0].nodeValue.endsWith(' ') ? ' ' : '';
      el.childNodes[0].nodeValue = target + tail;
    } else {
      el.textContent = target;
    }
  });
}
// 越南语映射（key=中文原文；未收录的保持中文）
const VI_MAP = {
  '场次签到': 'Điểm danh ca',
  '时间均为 GMT+7（越南）': 'Múi giờ GMT+7 (Việt Nam)',
  '主播': 'Streamer',
  '已签到': 'Đã điểm danh',
  '未达标': 'Chưa đạt chuẩn',
  '无效': 'Không hợp lệ',
  '至': 'đến',
  '搜索': 'Tìm kiếm',
  '导出': 'Xuất CSV',
  '设置': 'Cài đặt',
  '主播列表': 'DS Streamer',
  '陪玩列表': 'DS ngưởi chơi',
  '待认领': 'Chờ nhận',
  '数据校对': 'Kiểm tra DL',
  '说明': 'Hướng dẫn',
  '标记达标': 'Đánh dấu đạt',
  '已达标': 'Đã đạt chuẩn',
  '已排除': 'Đã loại trừ',
  '最低': 'Tối thiểu',
  '强行结束': 'Kết thúc ngay',
  '删除场次': 'Xóa ca',
  '追溯修正': 'Hiệu chỉnh',
  'Discord 绑定': 'Liên kết Discord',
  '待绑定': 'Chờ liên kết',
  '已绑定全量': 'Đã liên kết (all)',
  '绑定': 'Liên kết',
  '解绑': 'Hủy liên kết',
  '排除': 'Loại trừ',
  '搜索 uid 尾号 / 昵称 / 归属': 'Tìm: cuối UID / nickname / chủ sở hữu',
  '加载中...': 'Đang tải...',
  '加载中…': 'Đang tải…',
  '取消': 'Hủy',
  '刷新': 'Làm mới',
  '已取消': 'Đã hủy',
  '进行中': 'Đang diễn ra',
  '分钟': 'phút',
  '保存': 'Lưu',
  '确认选中': 'Xác nhận',
  '请先选择员工': 'Vui lòng chọn nhân viên',
  '无匹配员工': 'Không có nhân viên phù hợp',
  '选择员工': 'Chọn nhân viên',
  '编号': 'Mã NV',
  '别名': 'Tên khác',
  '中文名': 'Tên Trung',
  '真实姓名': 'Họ tên thật',
  '岗位': 'Vị trí',
  '状态': 'Trạng thái',
  '暂无 PID 数据': 'Chưa có dữ liệu PID',
  '请先选择': 'Vui lòng chọn trước',
  '已选中': 'Đã chọn',
  '清除筛选': 'Xóa lọc',
  '自动创建场次': 'Tự động tạo ca',
  '（主播进入专属语音频道后自动创建）': '(Tự tạo khi Streamer vào kênh thoại riêng)',
  '飞书推送通知': 'Thông báo Feishu',
  '（开播 / 结束 / 取消）': '(Bắt đầu / Kết thúc / Hủy)',
  'Discord 频道通知': 'Thông báo kênh Discord',
  '（开播 / 结束 / 加入，语音频道聊天区）': '(Bắt đầu / Kết thúc / Tham gia, chat kênh thoại)',
  '冷却期（分钟）': 'Thời gian chờ (phút)',
  '场次结束后，同一语音频道在此时间内不再自动创建新场次（取消场次、不足15分钟短场次不触发）': 'Sau khi ca kết thúc, kênh không tự tạo ca mới trong khoảng này (ca hủy, ca <15phút không kích hoạt)',
  '排除人员': 'Người loại trừ',
  '从缓存列表选择，勾选后不计入语音时长统计、不生成自动打卡，且在签到列表中隐藏': 'Chọn từ danh sách cache: không tính giờ thoại, không tạo điểm danh tự động, ẩn khỏi DS điểm danh',
  '搜索昵称...': 'Tìm nickname...',
  '签到管理': 'Quản lý điểm danh',
  '现有签到记录': 'Bản ghi điểm danh hiện có',
  '暂无签到记录': 'Chưa có bản ghi điểm danh',
  '场次': 'ca',
  '暂无场次': 'Chưa có ca nào',
  '游戏管理': 'Quản lý Game',
  '直播管理': 'Quản lý Livestream',
  '军团': 'Quân đoàn',
  '账号': 'Tài khoản',
  '收款账户': 'TK thu tiền',
  '数据查询': 'Truy vấn dữ liệu',
  '月度分成': 'Chia lãi tháng',
  '操作日志': 'Nhật ký',
  '用户管理': 'QL người dùng',
  '消息中心': 'Trung tâm thông báo',
  '排班表': 'Lịch phân ca',
  '工资代发收款码': 'Mã QR trả lương',
  '员工全景': 'Toàn cảnh nhân sự',
  '月度工资表': 'Bảng lương tháng',
  '员工中心': 'Trung tâm nhân sự',
  '← 返回入口': '← Quay lại',
  '当前用户：': 'Người dùng: ',
  '修改密码': 'Đổi mật khẩu',
  '退出登录': 'Đăng xuất',
  'PID 全景': 'Toàn cảnh PID',
  '员工': 'Nhân viên',
  '员工管理后台': 'Quản lý nhân viên',
  '场': 'ca',
  '签到': 'Điểm danh',
  '人': 'người',
  '人次': 'lượt',
  '校对': 'Đối chiếu',
  '无效': 'Vô hiệu',
  '点击展开/收起无效人员（场次签到 0%）': 'Bấm để mở/thu gọn người vô hiệu (tỷ lệ điểm danh 0%)',
  '查看该日校对报告': 'Xem báo cáo đối chiếu ngày này',
  '员工表单': 'Biểu mẫu NV',
  '生成链接': 'Tạo link',
  '审核队列': 'Duyệt đơn',
  '通过': 'Duyệt',
  '驳回': 'Từ chối',
  '复制链接': 'Copy link',
  '已复制': 'Đã copy',
};
function t(s) { return getLang() === 'vi' ? (VI_MAP[s] || s) : s; }
// 角色权限说明（展示在「用户管理-选择角色」处，供管理员判断）
const ROLE_HINTS = {
  super: '全部模块可管理（含用户管理）',
  admin: '全部业务模块可管理（用户管理仅超管）',
  operator: '场控：场次签到 / Discord绑定 可管理；PID全景只读；排班表可看；其余不可见',
  hr: 'HR：员工 / PID全景 / 场次签到 / 消息中心 / Discord绑定 可管理；其余不可见',
  viewer: '特殊用户：全部模块只读（用户管理 / 操作日志 不可见）',
};
// 角色可见模块白名单：viewer=全部（仅隐藏用户管理/操作日志），hr/operator 限定范围，admin/super 返回 null（全部可见）
const OPERATOR_MODULES = ['pids', 'binding', 'checkin', 'schedule'];
const HR_MODULES = ['live_employees', 'pids', 'checkin', 'inbox', 'binding', 'self_forms', 'pano', 'salary'];
function roleModules(role) {
  if (role === 'operator') return OPERATOR_MODULES;
  if (role === 'hr') return HR_MODULES;
  return null; // viewer/admin/super：全部模块（viewer 另在用户管理/操作日志处隐藏）
}

/* ================= 可搜索下拉组件 ================= */

// 创建可搜索下拉；返回值对象 {el, getValue, setValue}
function createSearchSelect(options, opts) {
  opts = opts || {};
  const wrap = document.createElement('div');
  wrap.className = 'ss';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'ss-input';
  input.placeholder = opts.placeholder || '输入关键字搜索，留空表示不选择';
  input.autocomplete = 'off';
  const list = document.createElement('div');
  list.className = 'ss-list hidden';
  wrap.appendChild(input);
  wrap.appendChild(list);

  let value = '';

  function renderList(keyword) {
    const kw = (keyword || '').trim().toLowerCase();
    const matched = options.filter(o => !kw || String(o.label).toLowerCase().includes(kw) || String(o.id).includes(kw));
    list.innerHTML = '';
    if (opts.allowEmpty !== false) {
      const empty = document.createElement('div');
      empty.className = 'ss-item';
      empty.textContent = '（不选择）';
      empty.addEventListener('mousedown', e => {
        e.preventDefault();
        setValue('');
        list.classList.add('hidden');
      });
      list.appendChild(empty);
    }
    if (!matched.length) {
      const none = document.createElement('div');
      none.className = 'ss-item empty';
      none.textContent = '无匹配项';
      list.appendChild(none);
    }
    matched.slice(0, 100).forEach(o => {
      const item = document.createElement('div');
      item.className = 'ss-item';
      item.textContent = o.label;
      item.addEventListener('mousedown', e => {
        e.preventDefault();
        setValue(o.id);
        list.classList.add('hidden');
        if (opts.onSelect) opts.onSelect(o);
      });
      list.appendChild(item);
    });
  }

  function setValue(v) {
    value = (v === null || v === undefined) ? '' : String(v);
    const hit = options.find(o => String(o.id) === value);
    input.value = hit ? hit.label : '';
  }

  input.addEventListener('focus', () => { renderList(input.value); list.classList.remove('hidden'); });
  input.addEventListener('input', () => { renderList(input.value); list.classList.remove('hidden'); });
  input.addEventListener('blur', () => {
    // 失焦后还原为已选项的 label，避免残留无效文本
    setTimeout(() => { setValue(value); list.classList.add('hidden'); }, 120);
  });

  return {
    el: wrap,
    getValue: () => value,
    setValue,
    refresh: newOptions => { options = newOptions; setValue(value); },
  };
}

/* ================= 富文本编辑器 ================= */

// 收款账户 info_html 编辑器：加粗/斜体/下划线/插入图片，支持粘贴图片上传
function createRichEditor(initialHtml) {
  const wrap = document.createElement('div');

  const toolbar = document.createElement('div');
  toolbar.className = 'rte-toolbar';
  const cmds = [
    { label: '<b>B</b>', cmd: 'bold', title: '加粗' },
    { label: '<i>I</i>', cmd: 'italic', title: '斜体' },
    { label: '<u>U</u>', cmd: 'underline', title: '下划线' },
  ];
  const editor = document.createElement('div');
  editor.className = 'rte-editor';
  editor.contentEditable = 'true';
  editor.innerHTML = initialHtml || '';

  let savedRange = null;
  function saveSelection() {
    const sel = window.getSelection();
    if (sel.rangeCount && editor.contains(sel.anchorNode)) {
      savedRange = sel.getRangeAt(0).cloneRange();
    }
  }
  function restoreSelection() {
    if (!savedRange) { editor.focus(); return; }
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }

  cmds.forEach(c => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.innerHTML = c.label;
    btn.title = c.title;
    btn.addEventListener('mousedown', e => {
      e.preventDefault();
      restoreSelection();
      document.execCommand(c.cmd, false, null);
      saveSelection();
    });
    toolbar.appendChild(btn);
  });

  const imgBtn = document.createElement('button');
  imgBtn.type = 'button';
  imgBtn.textContent = '插入图片';
  imgBtn.title = '上传并插入图片';
  imgBtn.addEventListener('mousedown', e => {
    e.preventDefault();
    saveSelection();
    pickAndUploadImage();
  });
  toolbar.appendChild(imgBtn);

  async function uploadAndInsert(file) {
    const fd = new FormData();
    fd.append('file', file);
    try {
      const data = await api('upload/image', { method: 'POST', body: fd });
      restoreSelection();
      insertImageAtCursor(data.url);
      showToast('图片已上传', 'success');
    } catch (err) {
      showToast('图片上传失败：' + err.message, 'error');
    }
  }

  function insertImageAtCursor(url) {
    editor.focus();
    const img = document.createElement('img');
    img.src = url; // 后端返回相对路径 api/files/xxx，直接用
    img.style.maxWidth = '200px';
    const sel = window.getSelection();
    if (sel.rangeCount && editor.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(img);
      range.setStartAfter(img);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      editor.appendChild(img);
    }
    saveSelection();
  }

  function pickAndUploadImage() {
    const fi = $('#imageFileInput');
    fi.value = '';
    fi.onchange = () => {
      if (fi.files && fi.files[0]) uploadAndInsert(fi.files[0]);
    };
    fi.click();
  }

  editor.addEventListener('paste', e => {
    const files = (e.clipboardData && e.clipboardData.files) || [];
    const imgFile = Array.from(files).find(f => f.type.startsWith('image/'));
    if (imgFile) {
      e.preventDefault();
      saveSelection();
      uploadAndInsert(imgFile);
    }
  });
  editor.addEventListener('keyup', saveSelection);
  editor.addEventListener('mouseup', saveSelection);

  const hint = document.createElement('p');
  hint.className = 'rte-hint';
  hint.textContent = '支持直接粘贴截图，或点击「插入图片」上传收款二维码等图片。';

  wrap.appendChild(toolbar);
  wrap.appendChild(editor);
  wrap.appendChild(hint);

  return {
    el: wrap,
    getHTML: () => editor.innerHTML,
  };
}

/* ================= 资源模块配置 ================= */

// 军团拼接展示：(Q110)THIÊN HÀ（天河）
function fmtGuild(server, gid, name, cn) {
  const letter = (server || '')[0] || '';
  const prefix = gid ? `(${letter}${gid})` : '';
  const cnPart = (cn && !(name || '').includes(`（${cn}）`)) ? `（${cn}）` : '';
  return prefix + (name || '') + cnPart;
}

const MODULES = {
  employees: {
    title: '员工',
    table: 'employees',
    columns: [
      { key: 'nickname', label: '昵称' },
      { key: 'emp_no', label: '编号' },
      { key: 'real_name', label: '真实姓名' },
      { key: 'cn_name', label: '中文名' },
      { key: 'gender', label: '性别', opt: true, render: v => esc(genderLabel(v)) },
      { key: 'birth_date', label: '出生日期', opt: true },
      { key: 'phone_zalo', label: '手机/Zalo', opt: true },
      { key: 'id_card', label: '身份证', opt: true },
      { key: 'position', label: '岗位' },
      { key: 'employment_type', label: '聘用类型' },
      { key: 'status', label: '状态' },
      { key: 'entry_date', label: '入职日期' },
      { key: 'regular_date', label: '转正日期', opt: true },
      { key: 'bank', label: '银行', opt: true },
      { key: 'account', label: '银行账号', opt: true },
      { key: 'updated_at', label: '修改时间' },
    ],
    filters: [
      { key: 'position', label: '全部岗位', metaKey: 'positions' },
      { key: 'status', label: '全部状态', metaKey: 'employee_statuses' },
    ],
    sortable: [{ key: 'emp_no', label: '员工编号' }],
    fields: [
      { key: 'nickname', label: '昵称', type: 'text', required: true },
      { key: 'emp_no', label: '编号', type: 'text' },
      { key: 'real_name', label: '真实姓名', type: 'text' },
      { key: 'cn_name', label: '中文名', type: 'text' },
      { key: 'position', label: '岗位', type: 'select', metaKey: 'positions' },
      { key: 'status', label: '状态', type: 'select', metaKey: 'employee_statuses', default: '在职' },
      { key: 'employment_type', label: '聘用类型', type: 'select', metaKey: 'employment_types', default: '转正' },
      { key: 'probation_salary', label: '试用期底薪', type: 'number' },
      { key: 'formal_salary', label: '正式底薪', type: 'number' },
      { key: 'position_allowance', label: '岗位津贴', type: 'number' },
      { key: 'gm_allowance', label: 'GM 津贴', type: 'number' },
      { key: 'commission_rate', label: '分成比例', type: 'text' },
      { key: 'guild_id', label: '从属军团（GS）', type: 'searchselect', optionsKind: 'guilds' },
      { key: 'entry_date', label: '入职日期', type: 'date' },
      { key: 'regular_date', label: '转正日期', type: 'date' },
      { key: 'leave_date', label: '离职日期', type: 'date' },
      // 人事信息（2026-09-24：与直播域同名同义，游戏域员工自助表单资料落到本表，不再往直播表写空壳）
      { key: 'gender', label: '性别', type: 'select', metaKey: 'genders' },
      { key: 'birth_date', label: '出生日期', type: 'date' },
      { key: 'phone_zalo', label: '联系电话/zalo', type: 'text' },
      { key: 'id_card', label: '身份证', type: 'text' },
      { key: 'email', label: '电子邮箱', type: 'text' },
      { key: 'address', label: '家庭地址', type: 'text' },
      { key: 'emergency_contact', label: '紧急联系人', type: 'text' },
      { key: 'emergency_relation', label: '联系人关系', type: 'select', options: ['父母', '配偶', '兄弟', '其他'] },
      { key: 'emergency_phone', label: '紧急联系电话', type: 'text' },
      { key: 'account_holder', label: '账户人', type: 'text' },
      { key: 'bank', label: '银行', type: 'select', metaKey: 'banks' },
      { key: 'account', label: '银行账号', type: 'text' },
      { key: 'payee_phone', label: '收款人手机号', type: 'text' },
      { key: 'remark', label: '备注', type: 'textarea', full: true },
    ],
    rowClick: openEmployeeDrawer,
  },
  guilds: {
    title: '军团',
    table: 'guilds',
    columns: [
      { key: 'name', label: '军团名称' },
      { key: 'cn_name', label: '中文名' },
      { key: 'game_guild_id', label: '军团 ID' },
      { key: 'server', label: '服务器' },
      { key: 'leader_employee_id', label: '军团长', render: v => esc(optionLabel('employees', v)) },
      { key: 'status', label: '状态' },
      { key: 'operation_type', label: '运营类型' },
      { key: 'remark', label: '备注' },
      { key: 'updated_at', label: '修改时间' },
    ],
    filters: [
      { key: 'server', label: '全部服务器', metaKey: 'servers' },
      { key: 'status', label: '全部状态', metaKey: 'guild_statuses' },
      { key: 'operation_type', label: '全部类型', metaKey: 'operation_types', default: '自营团' },
      { key: 'leader_employee_id', label: '军团长', type: 'searchselect', optionsKind: 'employees' },
    ],
    fields: [
      { key: 'name', label: '军团名称', type: 'text', required: true },
      { key: 'cn_name', label: '中文名', type: 'text' },
      { key: 'game_guild_id', label: '军团 ID', type: 'text' },
      { key: 'server', label: '服务器', type: 'select', metaKey: 'servers' },
      { key: 'leader_employee_id', label: '军团长', type: 'searchselect', optionsKind: 'employees' },
      { key: 'status', label: '状态', type: 'select', metaKey: 'guild_statuses', default: '空缺' },
      { key: 'operation_type', label: '运营类型', type: 'select', metaKey: 'operation_types', default: '自营团' },
      { key: 'remark', label: '备注', type: 'textarea', full: true },
    ],
  },
  accounts: {
    title: '账号',
    table: 'game_accounts',
    // 操作列只留编辑/删除；查状态、封禁/解封、军团同步、编辑入口都在行点击打开的详情抽屉
    columns: [
      { key: 'employee_id', label: '所属员工', render: v => esc(optionLabel('employees', v)) },
      { key: 'game_uid', label: '游戏 UID' },
      { key: 'nickname', label: '昵称' },
      { key: 'guild_id', label: '所属军团', render: v => esc(optionLabel('guilds', v)) },
      { key: 'gm_guild_id', label: '游戏实际军团', render: (v, item) => {
          if (item.gm_guild_id === null || item.gm_guild_id === undefined) {
            if (item.gm_guild_checked_at) return '<span class="gb-gm-guild" data-account-id="' + item.id + '" style="color:#f59e0b">双服歧义待选</span>';
            return '<span class="gb-gm-guild" data-account-id="' + item.id + '" style="color:#94a3b8">未查询</span>';
          }
          const tt = item.gm_guild_checked_at ? ' title="查询于 ' + esc(item.gm_guild_checked_at) + '"' : '';
          const hasGuild = Number(item.gm_guild_id) > 0;
          return '<span class="gb-gm-guild" data-account-id="' + item.id + '" style="color:' +
            (hasGuild ? '#2563eb' : '#94a3b8') + '"' + tt + '>' +
            esc(hasGuild ? (item.gm_server || '') + ' #' + item.gm_guild_id : '无军团') + '</span>';
        } },
      { key: 'status', label: '状态', render: (v, item) => {
          // 系统查询结果优先（绿=正常 / 红=封禁）；未查询时显示手动填写的初始状态（黑）
          if (item.gm_status !== null && item.gm_status !== undefined) {
            const banned = item.gm_status === 0 || item.gm_status === 2;
            const tt = item.gm_status_checked_at ? ' title="系统查询于 ' + esc(item.gm_status_checked_at) + '"' : '';
            return '<span style="color:' + (banned ? '#dc2626' : '#16a34a') + '"' + tt + '>' +
              esc(item.gm_status_label || String(item.gm_status)) + '</span>';
          }
          return '<span style="color:#111827">' + esc(v == null ? '' : v) + '</span>';
        } },
      { key: 'tiktok_account', label: 'TikTok 账号' },
      { key: 'remark', label: '备注' },
      { key: 'updated_at', label: '修改时间' },
    ],
    filters: [
      { key: 'status', label: '全部状态', metaKey: 'account_statuses', default: '正常' },
      { key: 'employee_id', label: '所属员工', type: 'searchselect', optionsKind: 'employees' },
      { key: 'guild_id', label: '所属军团', type: 'searchselect', optionsKind: 'guilds' },
    ],
    fields: [
      { key: 'employee_id', label: '所属员工', type: 'searchselect', optionsKind: 'employees', required: true },
      { key: 'game_uid', label: '游戏 UID', type: 'text', required: true },
      { key: 'nickname', label: '昵称', type: 'text' },
      { key: 'guild_id', label: '所属军团', type: 'searchselect', optionsKind: 'guilds' },
      { key: 'status', label: '状态', type: 'select', metaKey: 'account_statuses',
        disabledIf: it => it && it.gm_status !== null && it.gm_status !== undefined,
        hint: '该字段已被系统查询结果接管（列表显示的颜色状态），不接受手动更新。' },
      { key: 'tiktok_account', label: 'TikTok 账号', type: 'text' },
      { key: 'remark', label: '备注', type: 'textarea', full: true },
    ],
    rowClick: (id, item) => openAccountDrawer(item),
  },
  payments: {
    title: '收款账户',
    table: 'payment_accounts',
    columns: [
      { key: 'employee_id', label: '所属员工', render: v => esc(optionLabel('employees', v)) },
      { key: 'account_type', label: '类型' },
      { key: 'account_name', label: '收款人' },
      { key: 'bank_name', label: '银行' },
      { key: 'account_no', label: '账号' },
      { key: 'remark', label: '备注' },
      { key: 'updated_at', label: '修改时间' },
    ],
    filters: [
      { key: 'account_type', label: '全部类型', metaKey: 'payment_types' },
      { key: 'employee_status', label: '员工状态', metaKey: 'employee_statuses' },
    ],
    fields: [
      { key: 'employee_id', label: '所属员工', type: 'searchselect', optionsKind: 'employees', required: true },
      { key: 'account_type', label: '类型', type: 'select', metaKey: 'payment_types' },
      { key: 'account_name', label: '收款人', type: 'text' },
      { key: 'account_no', label: '账号', type: 'text' },
      { key: 'bank_name', label: '银行名称', type: 'text' },
      { key: 'bank_branch', label: '开户支行', type: 'text' },
      { key: 'phone', label: '手机号', type: 'text' },
      { key: 'address', label: '地址', type: 'text' },
      { key: 'qr_image', label: '二维码', type: 'image', full: true },
      { key: 'remark', label: '备注', type: 'textarea', full: true },
    ],
    rowClick: (id, item) => openPaymentDrawer(item),
  },
  live_employees: {
    title: '员工',
    table: 'live_employees',
    exportUrl: 'api/live_employees/export',
    columns: [
      { key: 'emp_no', label: '员工编号' },
      { key: 'nickname', label: '昵称' },
      { key: 'alias', label: '别名', opt: true },
      { key: 'real_name', label: '真实姓名' },
      { key: 'cn_name', label: '中文名', opt: true },
      { key: 'gender', label: '性别', opt: true, render: v => esc(genderLabel(v)) },
      { key: 'domain', label: '业务域', opt: true },
      { key: 'position', label: '岗位' },
      { key: 'emp_type', label: '雇佣类型', opt: true },
      { key: 'insurance', label: '缴纳保险', opt: true, render: v => v ? fmtVND(v) : '' },
      { key: 'status', label: '状态' },
      { key: 'sys_role', label: '陪玩角色', opt: true, hideDefault: true },
      { key: 'discord', label: 'Discord', opt: true },
      { key: 'salary_mode', label: '薪资结构', opt: true, render: v => esc(salaryLabel(v)) },
      { key: 'entry_date', label: '入职日期', opt: true },
      { key: 'day_off', label: '休息日', opt: true, render: v => scheduleDayOffLabel(v) },
      { key: 'updated_at', label: '修改时间', opt: true },
    ],
    filters: [
      { key: 'domain', label: '全部业务域', metaKey: 'live_domains', default: '直播' },
      { key: 'position', label: '全部岗位', metaKey: 'live_positions' },
      { key: 'emp_type', label: '全部雇佣类型', metaKey: 'live_emp_types' },
      { key: 'status', label: '全部状态', metaKey: 'live_statuses', default: '在职' },
    ],
    sortable: [{ key: 'emp_no', label: '员工编号' }],
    rowClick: (id, item) => openLiveEmployeeDrawer(item),
    fields: [
      { key: 'emp_no', label: '员工编号（5位数字）', type: 'text', required: true },
      { key: 'nickname', label: '昵称（中国团队称呼）', type: 'text' },
      { key: 'alias', label: '别名（越南自取）', type: 'text', hint: '主播岗位：必须填 Discord 语音频道名，与频道完全一致（频道叫 Mia 就填 Mia）——场次 bot 凭此匹配主播自动建场；改频道名须同步改此处并重启 bot' },
      { key: 'real_name', label: '真实姓名', type: 'text' },
      { key: 'cn_name', label: '中文名', type: 'text' },
      { key: 'gender', label: '性别', type: 'select', metaKey: 'genders' },
      { key: 'domain', label: '业务域', type: 'select', metaKey: 'live_domains', default: '直播' },
      { key: 'position', label: '岗位', type: 'select', metaKey: 'live_positions', metaKeyMap: { '直播': 'live_positions', '游戏': 'positions' } },
      { key: 'emp_type', label: '雇佣类型', type: 'select', metaKey: 'live_emp_types', default: '全职' },
      { key: 'status', label: '状态', type: 'select', metaKey: 'live_statuses', default: '在职' },
      { key: 'is_probation', label: '是否已转正', type: 'select', options: [{value:'0',label:'是（已转正）'}, {value:'1',label:'否（试用期内）'}], default: '0' },
      { key: 'probation_months', label: '试用期月数', type: 'number', showWhen: { key: 'is_probation', in: ['1'] } },
      { key: 'probation_salary', label: '试用期底薪 m1（VND）', type: 'number', showWhen: { key: 'is_probation', in: ['1'] } },
      { key: 'probation_salary_m2', label: '试用期底薪 m2（VND）', type: 'number', showWhen: { key: 'is_probation', in: ['1'] } },
      { key: 'formal_salary', label: '转正底薪（VND）', type: 'number', showWhen: { key: 'salary_mode', in: ['', '1', '3', '4'] } },
      { key: 'salary_included', label: '工资表计薪', type: 'select', default: '0',
        hint: '按规则：兼职陪玩不计薪（其他岗默认计薪）；强制计入：例外情况（如主播淘汰离职后转兼职陪玩、工号不变）；强制不计薪：全职但无工资的人',
        options: [{ value: '0', label: '按规则（兼职陪玩不计薪）' }, { value: '1', label: '强制计入工资表' },
                  { value: '2', label: '强制不计薪' }] },
      { key: 'insurance', label: '缴纳保险', type: 'number' },
      { key: 'attendance_allowance', label: '出勤补贴', type: 'select', options: [{value:'0',label:'无'}, {value:'96000',label:'有（96,000/天）'}], default: '0' },
      { key: 'meal_allowance', label: '餐补', type: 'select', options: [{value:'0',label:'无'}, {value:'60000',label:'有（60,000/天）'}], default: '0' },
      { key: 'transport_allowance', label: '交通补贴', type: 'select', options: [{value:'0',label:'无'}, {value:'40000',label:'有（40,000/天）'}], default: '0' },
      { key: 'housing_allowance', label: '住房补贴（VND，固定）', type: 'number' },
      { key: 'salary_mode', label: '薪资结构', type: 'select', metaKey: 'salary_modes' },
      { key: 'commission_rate', label: '直播分成比例', type: 'text', placeholder: '如 50%', showWhen: [{ key: 'position', in: ['主播'] }, { key: 'salary_mode', in: ['3', '2'] }] },
      { key: 'commission_tiers', label: '分成阶梯（JSON）', type: 'textarea', full: true, placeholder: '[{"kc":150000,"rate":10},{"kc":300000,"rate":20}]', showWhen: [{ key: 'position', in: ['主播'] }, { key: 'salary_mode', in: ['4'] }] },
      { key: 'biz_commission_rate', label: '商单分成比例', type: 'text', placeholder: '如 20%', showWhen: [{ key: 'position', in: ['主播'] }, { key: 'salary_mode', in: ['3', '2', '4'] }] },
      { key: 'youtube_commission_rate', label: 'YouTube 分成比例', type: 'text', placeholder: '如 50%', showWhen: { key: 'position', in: ['主播'] } },
      { key: 'entry_date', label: '入职日期', type: 'date' },
      { key: 'leave_date', label: '离职日期', type: 'date' },
      { key: 'day_off', label: '休息日', type: 'select', hint: '月度工资表口径：简单模式按「当月天数−5」，精确模式按此休息日扣除；未设置时精确模式回退简单口径',
        options: [{ value: '', label: '未设置' }, { value: '1', label: '周一' }, { value: '2', label: '周二' },
                  { value: '3', label: '周三' }, { value: '4', label: '周四' }, { value: '5', label: '周五' },
                  { value: '6', label: '周六' }, { value: '7', label: '周日' }] },
      { key: 'sys_id', label: '陪玩系统ID', type: 'text' },
      { key: 'sys_role', label: '陪玩角色', type: 'multiselect', options: ['剧本导演', '技术导演', '陪玩'] },
      { key: 'director_level', label: '导演等级', type: 'select', options: ['S', 'A', 'B'], showWhen: { key: 'sys_role', contains: '剧本导演' } },
      { key: 'account_holder', label: '账户人', type: 'text' },
      { key: 'bank', label: '银行', type: 'select', metaKey: 'banks' },
      { key: 'account', label: '银行账号', type: 'text' },
      { key: 'payee_phone', label: '收款人手机号', type: 'text' },
      { key: 'phone_zalo', label: '联系电话/zalo', type: 'text' },
      { key: 'discord', label: 'Discord 昵称', type: 'text' },
      { key: 'discord_user_id', label: 'Discord ID（多 UID 逗号分隔，只增不删）', type: 'text' },
      { key: 'tiktok_live', label: 'TikTok 直播账号', type: 'text' },
      { key: 'tiktok_clip', label: 'TikTok 剪辑账号', type: 'text' },
      { key: 'tiktok_personal', label: 'TikTok 个人小号', type: 'text' },
      { key: 'birth_date', label: '出生日期', type: 'date' },
      { key: 'email', label: '电子邮箱', type: 'text' },
      { key: 'address', label: '家庭地址', type: 'text' },
      { key: 'id_card', label: '身份证', type: 'text' },
      { key: 'emergency_contact', label: '紧急联系人', type: 'text' },
      { key: 'emergency_relation', label: '联系人关系', type: 'select', options: ['父母', '配偶', '兄弟', '其他'] },
      { key: 'emergency_phone', label: '紧急联系电话', type: 'text' },
      { key: 'remark', label: '备注', type: 'textarea', full: true },
    ],
  },
  player_mapping: {
    title: '陪玩映射',
    table: 'player_mapping',
    columns: [
      { key: 'player_name', label: 'play_detail 昵称' },
      { key: 'pd_id', label: 'pd ID' },
      { key: 'emp_no', label: '关联员工', render: v => v ? esc(optionLabel('live_employees', v)) : '<span class="muted">未匹配</span>' },
      { key: 'discord', label: 'Discord 昵称' },
      { key: 'discord_id', label: 'Discord ID' },
      { key: 'remark', label: '备注' },
      { key: 'updated_at', label: '修改时间' },
    ],
    filters: [],
    fields: [
      { key: 'player_name', label: 'play_detail 昵称', type: 'text', required: true, placeholder: '直播明细里的人员昵称，如 HENI' },
      { key: 'emp_no', label: '关联员工', type: 'picker', optionsKind: 'live_employees', placeholder: '选择员工后自动带出 Discord' },
      { key: 'discord', label: 'Discord 昵称', type: 'text' },
      { key: 'discord_id', label: 'Discord ID', type: 'text' },
      { key: 'remark', label: '备注', type: 'textarea', full: true, placeholder: '如：导演/临时人员/未匹配原因' },
    ],
  },
};

const PAGE_SIZE = 20;

/* ================= 列表列显示配置（localStorage 按模块记忆） ================= */

function getVisibleCols(moduleKey, cfg) {
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem('ma_cols_' + moduleKey)); } catch (e) {}
  return cfg.columns.filter(function(c) {
    if (!c.opt) return true; // 核心列永远显示
    if (Array.isArray(saved)) return saved.indexOf(c.key) >= 0;
    return !c.hideDefault; // 未配置过 = 默认可见性
  });
}

function saveColSelection(moduleKey, cfg, checkedKeys) {
  var defaults = cfg.columns.filter(function(c) { return c.opt && !c.hideDefault; }).map(function(c) { return c.key; });
  var same = defaults.length === checkedKeys.length && defaults.every(function(k) { return checkedKeys.indexOf(k) >= 0; });
  if (same) localStorage.removeItem('ma_cols_' + moduleKey); // 与默认一致则不存
  else localStorage.setItem('ma_cols_' + moduleKey, JSON.stringify(checkedKeys));
}

// 列选择器：仅当模块存在 opt 列时出现；勾选即时生效并记忆
function buildColPicker(moduleKey, cfg, bar) {
  var optCols = cfg.columns.filter(function(c) { return c.opt; });
  if (!optCols.length) return;
  var wrap = document.createElement('div');
  wrap.style.position = 'relative';
  var btn = document.createElement('button');
  btn.className = 'btn';
  btn.innerHTML = '<i class="fas fa-columns"></i> 列';
  btn.title = '选择列表显示的字段（本机记忆）';
  var panel = document.createElement('div');
  panel.style.cssText = 'display:none;position:absolute;right:0;top:calc(100% + 4px);background:#fff;border:1px solid var(--border,#ddd);border-radius:6px;padding:8px 10px;z-index:50;box-shadow:0 4px 12px rgba(0,0,0,.12);min-width:150px';
  var visible = getVisibleCols(moduleKey, cfg).map(function(c) { return c.key; });
  optCols.forEach(function(c) {
    var lb = document.createElement('label');
    lb.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:13px;padding:3px 2px;cursor:pointer;white-space:nowrap';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = c.key;
    cb.checked = visible.indexOf(c.key) >= 0;
    cb.addEventListener('change', function() {
      var keys = [];
      panel.querySelectorAll('input[type=checkbox]').forEach(function(x) { if (x.checked) keys.push(x.value); });
      saveColSelection(moduleKey, cfg, keys);
      loadList(moduleKey);
    });
    lb.appendChild(cb);
    lb.appendChild(document.createTextNode(c.label));
    panel.appendChild(lb);
  });
  btn.addEventListener('click', function(e) {
    e.stopPropagation();
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
  });
  document.addEventListener('click', function(e) {
    if (!wrap.contains(e.target)) panel.style.display = 'none';
  });
  wrap.appendChild(btn);
  wrap.appendChild(panel);
  bar.appendChild(wrap);
}

// 各模块列表状态：{ page, filters:{}, keyword }
const listState = {};
function getListState(moduleKey) {
  if (!listState[moduleKey]) listState[moduleKey] = { page: 1, filters: {}, keyword: '' };
  return listState[moduleKey];
}

/* ================= 后台模块渲染 ================= */

async function switchModule(moduleKey) {
  // hr/operator：仅白名单模块可访问；viewer（特殊用户）：全部只读，但操作日志不可见；其余禁止直达
  const _allowed = roleModules(state.role);
  if ((_allowed && !_allowed.includes(moduleKey)) || (state.role === 'viewer' && (moduleKey === 'logs' || moduleKey === 'self_forms'))) {
    showToast('当前角色权限：仅可访问限定模块', 'error');
    return;
  }
  state.module = moduleKey;
  $$('.sidebar-nav .side-btn').forEach(b => b.classList.toggle('active', b.dataset.module === moduleKey));
  const titles = { employees: '员工', guilds: '军团', accounts: '账号', payments: '收款账户', query: '数据查询', commission: '月度分成', logs: '操作日志', users: '用户管理', live_employees: '员工', player_mapping: '陪玩映射表', checkin: '直播场次签到', inbox: '消息中心', schedule: '排班表', pids: 'PID 全景', paycode: '工资代发收款码', self_forms: '员工表单', pano: '员工全景', salary: '月度工资表' };
  $('#adminModuleTitle').textContent = t(titles[moduleKey] || '');
  if (moduleKey === 'users') {
    if (state.role !== 'super') return; // 用户管理仅 super
    renderUsersPage();
  } else if (moduleKey === 'paycode') {
    renderPayCodePage();
  } else if (moduleKey === 'self_forms') {
    renderSelfFormsPage();
  } else if (moduleKey === 'logs') {
    // 操作日志默认全量显示（含登录/用户管理等），直播组不再锁定只显示直播员工日志
    logsState.entity_type = '';
    logsState.page = 1;
    renderLogsPage();
  } else if (moduleKey === 'query') {
    renderQueryPage();
  } else if (moduleKey === 'commission') {
    renderCommissionPage();
  } else if (moduleKey === 'checkin') {
    renderCheckinPage();
  } else if (moduleKey === 'salary') {
    renderSalaryPage();
  } else if (moduleKey === 'binding') {
    renderBindingPage();
  } else if (moduleKey === 'pano') {
    renderEmployeePanorama();
  } else if (moduleKey === 'pids') {
    renderPidsPage();
  } else if (moduleKey === 'inbox') {
    renderInboxPage();
  } else if (moduleKey === 'schedule') {
    window.open('https://covetworld-png.github.io/dinoisland/src/tools/streamer-schedule/index.html', '_blank');
    return;
  } else {
    renderListPage(moduleKey);
  }
}

async function renderListPage(moduleKey) {
  const cfg = MODULES[moduleKey];
  const main = $('#adminMain');
  main.innerHTML = '';

  await Promise.all([loadMeta(), loadOptions('employees'), loadOptions('guilds'), loadOptions('live_employees')]);
  if (moduleKey === 'player_mapping') await loadLiveEmpMap();
  const meta = state.meta;

  // ---- 筛选栏 ----
  const bar = document.createElement('div');
  bar.className = 'filter-bar';
  const ls = getListState(moduleKey);
  // 排序：有 sortable 配置的模块默认按首个字段升序
  if (cfg.sortable && !ls.sort) {
    ls.sort = cfg.sortable[0].key;
    ls.order = 'asc';
  }
  const filterCtrls = {};

  cfg.filters.forEach(f => {
    if (f.type === 'searchselect') {
      const ss = createSearchSelect(state.options[f.optionsKind] || [], { placeholder: f.label + '（搜索）' });
      ss.el.style.width = '200px';
      ss.setValue(ls.filters[f.key] || '');
      filterCtrls[f.key] = ss;
      bar.appendChild(ss.el);
    } else {
      const sel = document.createElement('select');
      const opt0 = document.createElement('option');
      opt0.value = '';
      opt0.textContent = f.label;
      sel.appendChild(opt0);
      (meta[f.metaKey] || []).forEach(v => {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = v;
        sel.appendChild(o);
      });
      sel.value = ls.filters[f.key] || f.default || '';
      filterCtrls[f.key] = { getValue: () => sel.value, setValue: v => { sel.value = v; } };
      bar.appendChild(sel);
    }
  });

  // 筛选默认值同步到查询状态（首次加载/重置后生效）
  cfg.filters.forEach(f => {
    if (f.type !== 'searchselect' && f.default && !ls.filters[f.key]) {
      ls.filters[f.key] = f.default;
    }
  });

  const kwInput = document.createElement('input');
  kwInput.type = 'text';
  kwInput.placeholder = '关键字搜索';
  kwInput.value = ls.keyword;
  bar.appendChild(kwInput);

  const searchBtn = document.createElement('button');
  searchBtn.className = 'btn btn-primary';
  searchBtn.textContent = '查询';
  searchBtn.addEventListener('click', () => {
    ls.keyword = kwInput.value.trim();
    Object.keys(filterCtrls).forEach(k => { ls.filters[k] = filterCtrls[k].getValue(); });
    ls.page = 1;
    loadList(moduleKey);
  });
  bar.appendChild(searchBtn);

  const resetBtn = document.createElement('button');
  resetBtn.className = 'btn';
  resetBtn.textContent = '重置';
  resetBtn.addEventListener('click', () => {
    kwInput.value = '';
    ls.keyword = '';
    ls.filters = {};
    if (cfg.sortable) {
      ls.sort = cfg.sortable[0].key;
      ls.order = 'asc';
    }
    cfg.filters.forEach(f => {
      if (f.type !== 'searchselect' && f.default) ls.filters[f.key] = f.default;
    });
    Object.keys(filterCtrls).forEach(k => filterCtrls[k].setValue(ls.filters[k] || ''));
    ls.page = 1;
    loadList(moduleKey);
  });
  bar.appendChild(resetBtn);

  buildColPicker(moduleKey, cfg, bar);

  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  bar.appendChild(spacer);

  if (cfg.exportUrl) {
    const exportBtn = document.createElement('button');
    exportBtn.className = 'btn';
    exportBtn.textContent = '导出 CSV';
    exportBtn.addEventListener('click', () => { window.location.href = cfg.exportUrl; });
    bar.appendChild(exportBtn);
  }

  const addBtn = document.createElement('button');
  addBtn.className = 'btn btn-primary btn-write';
  addBtn.textContent = '+ 新增' + cfg.title;
  addBtn.addEventListener('click', () => openFormModal(moduleKey, null));
  bar.appendChild(addBtn);

  // 员工页：手动触发源头同步（staff_watch → 消息中心 inbox，与每日 04:50 定时同源）
  if (moduleKey === 'live_employees') {
    const syncBtn = document.createElement('button');
    syncBtn.className = 'btn';
    syncBtn.id = 'staffWatchBtn';
    syncBtn.title = '从源头（live_player/staff_info）同步员工管理信息（新员工/离职标记）→ 消息中心；与每日 04:50 定时同源，幂等';
    syncBtn.textContent = '⟳ 同步员工管理信息';
    syncBtn.addEventListener('click', triggerStaffWatch);
    bar.appendChild(syncBtn);
  }

  // 账号页：一键队列查询全部账号 GM 封禁状态（串行限流，结果落库）
  if (moduleKey === 'accounts') {
    const gmBatchBtn = document.createElement('button');
    gmBatchBtn.className = 'btn';
    gmBatchBtn.id = 'gmBatchBtn';
    gmBatchBtn.title = '按队列依次查询当前页所有账号在游戏管理后台的封禁状态并保存（每账号约 1 秒）';
    gmBatchBtn.textContent = '⟳ 一键刷新封禁状态';
    gmBatchBtn.addEventListener('click', gbBatchCheck);
    bar.appendChild(gmBatchBtn);

    const ggBatchBtn = document.createElement('button');
    ggBatchBtn.className = 'btn';
    ggBatchBtn.id = 'ggBatchBtn';
    ggBatchBtn.title = '按队列依次查询当前页所有账号在游戏中的实际军团（已填军团的按本地服查；未填的查双服）';
    ggBatchBtn.textContent = '⟳ 一键刷新军团归属';
    ggBatchBtn.addEventListener('click', gbGuildBatch);
    bar.appendChild(ggBatchBtn);
  }

  main.appendChild(bar);

  // ---- 表格容器 ----
  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.id = 'listTableWrap';
  main.appendChild(tableWrap);

  const pager = document.createElement('div');
  pager.className = 'pagination';
  pager.id = 'listPager';
  main.appendChild(pager);

  loadList(moduleKey);
}

async function loadList(moduleKey) {
  const cfg = MODULES[moduleKey];
  const ls = getListState(moduleKey);
  const params = new URLSearchParams({ page: ls.page, page_size: PAGE_SIZE });
  if (cfg.sortable && ls.sort) {
    params.set('sort', ls.sort);
    params.set('order', ls.order);
  }
  if (ls.keyword) params.set('keyword', ls.keyword);
  Object.keys(ls.filters).forEach(k => {
    if (ls.filters[k] !== '' && ls.filters[k] !== null && ls.filters[k] !== undefined) {
      params.set(k, ls.filters[k]);
    }
  });

  let data;
  try {
    data = await api(cfg.table + '?' + params.toString());
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  // ---- 表格（按列显示配置渲染） ----
  const wrap = $('#listTableWrap');
  wrap.innerHTML = '';
  const cols = getVisibleCols(moduleKey, cfg);
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const sortableKeys = (cfg.sortable || []).map(s => s.key);
  cols.forEach(c => {
    const th = document.createElement('th');
    th.textContent = c.label;
    // 表头点击排序：仅 sortable 声明的列可排序（员工编号）
    if (sortableKeys.indexOf(c.key) >= 0) {
      th.classList.add('sortable-th');
      th.title = '点击切换升序 / 降序';
      const arrow = document.createElement('span');
      arrow.className = 'sort-arrow';
      const isActive = ls.sort === c.key;
      arrow.textContent = isActive ? (ls.order === 'asc' ? '↑' : '↓') : '⇅';
      if (isActive) arrow.classList.add('active');
      th.appendChild(arrow);
      th.addEventListener('click', () => {
        if (ls.sort === c.key) {
          ls.order = (ls.order === 'asc') ? 'desc' : 'asc';
        } else {
          ls.sort = c.key;
          ls.order = 'asc';
        }
        ls.page = 1;
        loadList(moduleKey);
      });
    }
    headRow.appendChild(th);
  });
  const thOp = document.createElement('th');
  thOp.textContent = '操作';
  headRow.appendChild(thOp);
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  if (!data.items || !data.items.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.className = 'empty-cell';
    td.colSpan = cols.length + 1;
    td.textContent = '暂无数据';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  (data.items || []).forEach(item => {
    const tr = document.createElement('tr');
    if (cfg.rowClick) {
      tr.className = 'clickable';
      tr.addEventListener('click', e => {
        if (e.target.closest('.row-actions')) return;
        cfg.rowClick(item.id, item);
      });
    }
    cols.forEach(c => {
      const td = document.createElement('td');
      if (c.render) {
        td.innerHTML = c.render(item[c.key], item);
      } else {
        td.textContent = (item[c.key] === null || item[c.key] === undefined) ? '' : String(item[c.key]);
      }
      td.title = td.textContent;
      tr.appendChild(td);
    });
    const tdOp = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-sm btn-write';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => openFormModal(moduleKey, item));
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger btn-write';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      const name = item.nickname || item.player_name || item.name || item.account_name || ('ID ' + item.id);
      if (!confirm('确认删除「' + name + '」吗？此操作不可恢复。')) return;
      try {
        await api(cfg.table + '/' + item.id, { method: 'DELETE' });
        showToast('已删除', 'success');
        await loadOptions('employees', true);
        await loadOptions('guilds', true);
        loadList(moduleKey);
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    });
    actions.appendChild(delBtn);

    tdOp.appendChild(actions);
    tr.appendChild(tdOp);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);

  // ---- 分页 ----
  const pager = $('#listPager');
  pager.innerHTML = '';
  const prev = document.createElement('button');
  prev.className = 'btn btn-sm';
  prev.textContent = '上一页';
  prev.disabled = data.page <= 1;
  prev.addEventListener('click', () => { ls.page = data.page - 1; loadList(moduleKey); });
  pager.appendChild(prev);

  const info = document.createElement('span');
  info.textContent = '第 ' + data.page + ' 页 / 共 ' + data.total + ' 条';
  pager.appendChild(info);

  const next = document.createElement('button');
  next.className = 'btn btn-sm';
  next.textContent = '下一页';
  next.disabled = (data.page * data.page_size) >= data.total;
  next.addEventListener('click', () => { ls.page = data.page + 1; loadList(moduleKey); });
  pager.appendChild(next);
}

/* ================= 新增 / 编辑弹窗 ================= */

let formCtx = null; // { moduleKey, item, fieldCtrls }

async function openFormModal(moduleKey, item) {
  const cfg = MODULES[moduleKey];
  await Promise.all([loadMeta(), loadOptions('employees'), loadOptions('guilds'), loadOptions('live_employees')]);
  if (moduleKey === 'player_mapping') await loadLiveEmpMap();
  const meta = state.meta;

  const body = $('#formModalBody');
  body.innerHTML = '';
  $('#formModalTitle').textContent = (item && item.id ? '编辑' : '新增') + cfg.title;

  // 新增直播员工：右上角「从源头导入」入口（从源库 staff_info 选员工回填表单）
  const headerBtns = document.getElementById('formModalHeaderBtns');
  if (headerBtns) headerBtns.innerHTML = '';
  if (!item && moduleKey === 'live_employees') {
    if (headerBtns) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm';
      btn.id = 'sourceImportBtn';
      btn.title = '从源库 staff_info 选择员工，自动回填表单（只读导入，不建行）';
      btn.innerHTML = '<i class="fas fa-download"></i> 从源头导入';
      btn.addEventListener('click', openSourceStaffPicker);
      headerBtns.appendChild(btn);
    }
  }

  const grid = document.createElement('div');
  grid.className = 'form-grid';
  const fieldCtrls = {};

  cfg.fields.forEach(f => {
    const label = document.createElement('label');
    label.className = 'field' + (f.full ? ' full' : '');
    const span = document.createElement('span');
    span.textContent = f.label + (f.required ? ' *' : '');
    label.appendChild(span);
    const cur = item ? item[f.key] : '';

    if (f.type === 'select') {
      const sel = document.createElement('select');
      const o0 = document.createElement('option');
      o0.value = '';
      o0.textContent = '（未选择）';
      sel.appendChild(o0);
      // 域联动：metaKeyMap 按 domain 字段值切换选项源（直播管理岗位=直播域/游戏域岗位表）
      const fillOpts = (keepVal) => {
        while (sel.options.length > 1) sel.remove(1);
        let mk = f.metaKey;
        if (f.metaKeyMap) {
          const domCtrl = fieldCtrls['domain'];
          const domVal = domCtrl && domCtrl.getValue ? domCtrl.getValue() : '';
          mk = f.metaKeyMap[domVal] || f.metaKey;
        }
        (f.options || meta[mk] || []).forEach(v => {
          const o = document.createElement('option');
          if (typeof v === 'object') { o.value = v.value; o.textContent = v.label; }
          else { o.value = v; o.textContent = v; }
          sel.appendChild(o);
        });
        // 原值不在当前域岗位列表时追加临时项保留，避免误清空（如历史数据跨域）
        if (keepVal && keepVal !== '' && !Array.from(sel.options).some(o => o.value === keepVal)) {
          const o = document.createElement('option');
          o.value = keepVal;
          o.textContent = keepVal + '（原值，不在选项列表）';
          sel.appendChild(o);
        }
        sel.value = keepVal || '';
      };
      fillOpts(cur || f.default || '');
      if (f.metaKeyMap && fieldCtrls['domain'] && fieldCtrls['domain'].el) {
        fieldCtrls['domain'].el.addEventListener('change', () => fillOpts(sel.value));
      }
      fieldCtrls[f.key] = { getValue: () => sel.value, setValue: v => {
        v = v || '';
        // 回填值不在选项（如源头导入的银行名非标准写法）时追加临时项保留
        if (v && !Array.from(sel.options).some(o => o.value === v)) {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = v + '（原值，不在选项列表）';
          sel.appendChild(o);
        }
        sel.value = v;
      }, el: sel };
      label.appendChild(sel);
    } else if (f.type === 'searchselect') {
      const ss = createSearchSelect(state.options[f.optionsKind] || [], {
        placeholder: '搜索选择' + f.label,
        onSelect: o => {
          // 陪玩映射：选择员工后带出 Discord 昵称/ID（仅新增时回填，编辑时不覆盖已填值）
          if (moduleKey === 'player_mapping' && f.key === 'emp_no') {
            const emp = (state.liveEmpByNo || {})[o.id];
            if (emp && emp.discord) {
              const dc = fieldCtrls['discord'];
              if (dc && dc.setValue && !(item && (item.discord || '').trim())) dc.setValue(emp.discord);
              const di = fieldCtrls['discord_id'];
              if (di && di.setValue && emp.discord_id && !(item && (item.discord_id || '').trim())) di.setValue(emp.discord_id);
            }
          }
        }
      });
      ss.setValue(cur || '');
      fieldCtrls[f.key] = ss;
      label.appendChild(ss.el);
    } else if (f.type === 'picker') {
      // 富信息员工选择器：按钮弹层（编号/昵称/别名/中文名/真实姓名/Discord/岗位/状态），选中回填 emp_no + Discord
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;gap:6px;align-items:center';
      const show = document.createElement('input');
      show.type = 'text';
      show.readOnly = true;
      show.placeholder = f.placeholder || '点击右侧按钮选择员工';
      show.style.cssText = 'flex:1;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;background:#f9fafb';
      let val = cur || '';
      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'btn btn-sm btn-primary';
      pickBtn.textContent = '选择员工';
      pickBtn.addEventListener('click', async () => {
        openRichEmpPicker((emp) => {
          if (!emp) return;
          val = String(emp.emp_no || '');
          show.value = empLabelText(val) || val;
          // 回填 Discord（仅空时补，不覆盖已填值）
          const dc = fieldCtrls['discord'];
          if (dc && dc.setValue && emp.discord && !(item && (item.discord || '').trim())) dc.setValue(emp.discord);
          const di = fieldCtrls['discord_id'];
          if (di && di.setValue && emp.discord_id && !(item && (item.discord_id || '').trim())) di.setValue(emp.discord_id);
        });
      });
      wrap.appendChild(show);
      wrap.appendChild(pickBtn);
      // 初始显示当前值
      if (cur) show.value = optionLabel('live_employees', cur) || cur;
      fieldCtrls[f.key] = { getValue: () => val, setValue: v => { val = v || ''; show.value = v ? (optionLabel('live_employees', v) || v) : ''; } };
      label.appendChild(wrap);
    } else if (f.type === 'richtext') {
      const rte = createRichEditor(cur || '');
      fieldCtrls[f.key] = { getValue: () => rte.getHTML() };
      label.appendChild(rte.el);
    } else if (f.type === 'image') {
      // 图片字段：缩略图 + 选择上传（api/upload/image）+ 清除，字段值为图片 url
      const box = document.createElement('div');
      let val = cur || '';
      const thumb = document.createElement('img');
      thumb.style.cssText = 'max-width:160px;border:1px solid var(--border);border-radius:6px;margin-bottom:8px;'
        + (val ? '' : 'display:none;');
      if (val) thumb.src = val;
      box.appendChild(thumb);

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;';
      const fi = document.createElement('input');
      fi.type = 'file';
      fi.accept = 'image/*';
      fi.className = 'hidden';

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'btn btn-sm';
      pickBtn.textContent = '选择图片';
      pickBtn.addEventListener('click', () => fi.click());
      btnRow.appendChild(pickBtn);

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn btn-sm';
      clearBtn.textContent = '清除图片';
      clearBtn.addEventListener('click', () => {
        val = '';
        thumb.src = '';
        thumb.style.display = 'none';
      });
      btnRow.appendChild(clearBtn);

      fi.addEventListener('change', async () => {
        if (!fi.files || !fi.files[0]) return;
        const fd = new FormData();
        fd.append('file', fi.files[0]);
        pickBtn.disabled = true;
        try {
          const data = await api('upload/image', { method: 'POST', body: fd });
          val = data.url;
          thumb.src = val;
          thumb.style.display = '';
          showToast('图片已上传', 'success');
        } catch (err) {
          showToast('图片上传失败：' + err.message, 'error');
        }
        pickBtn.disabled = false;
        fi.value = '';
      });

      box.appendChild(btnRow);
      box.appendChild(fi);
      fieldCtrls[f.key] = { getValue: () => val };
      label.appendChild(box);
    } else if (f.type === 'multiselect') {
      // 多选勾选框：存储为逗号分隔字符串
      const box = document.createElement('div');
      box.className = 'multiselect-box';
      const selected = new Set((cur || '').split(',').map(s => s.trim()).filter(Boolean));
      (f.options || []).forEach(opt => {
        const item = document.createElement('label');
        item.className = 'multiselect-item';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = opt;
        cb.checked = selected.has(opt);
        item.appendChild(cb);
        item.appendChild(document.createTextNode(' ' + opt));
        box.appendChild(item);
      });
      fieldCtrls[f.key] = { getValue: () =>
        Array.from(box.querySelectorAll('input:checked')).map(c => c.value).join(','),
        el: box };
      label.appendChild(box);
    } else if (f.type === 'textarea') {
      const ta = document.createElement('textarea');
      ta.value = cur || '';
      fieldCtrls[f.key] = { getValue: () => ta.value, setValue: v => { ta.value = v || ''; }, el: ta };
      label.appendChild(ta);
    } else {
      const input = document.createElement('input');
      input.type = f.type || 'text';
      if (f.type === 'number') input.step = 'any';
      if (f.placeholder) input.placeholder = f.placeholder;
      input.value = (cur === null || cur === undefined) ? '' : cur;
      if (f.required) input.required = true;
      fieldCtrls[f.key] = { getValue: () => input.value, setValue: v => { input.value = v || ''; }, el: input };
      label.appendChild(input);
    }
    // 字段级禁用：条件成立时锁定该字段（如账号「状态」已由系统查询接管，不接受手动更新）
    if (typeof f.disabledIf === 'function' && f.disabledIf(item)) {
      const ctrl = fieldCtrls[f.key];
      const el = ctrl && ctrl.el;
      if (el) {
        el.disabled = true;
        el.style.background = '#f3f4f6';
        el.style.color = '#6b7280';
        el.style.cursor = 'not-allowed';
      }
      fieldCtrls[f.key].disabled = true;
    }
    // 字段常驻提示（输入框外，琥珀色说明块，不随输入消失；20261101）
    if (f.hint) {
      const hint = document.createElement('div');
      hint.style.cssText = 'font-size:12px;color:#92400e;background:#fef3c7;border:1px solid #fcd34d;border-radius:6px;padding:4px 8px;margin-top:4px;line-height:1.5;';
      hint.textContent = f.hint;
      label.appendChild(hint);
    }
    grid.appendChild(label);
    fieldCtrls[f.key].labelEl = label;
  });

  // 条件联动：showWhen 单条件 { key, in:[] / contains } 或多条件数组（AND）
  const applyShowWhen = () => {
    cfg.fields.forEach(f => {
      if (!f.showWhen) return;
      const conds = Array.isArray(f.showWhen) ? f.showWhen : [f.showWhen];
      const show = conds.every(c => {
        const ctrl = fieldCtrls[c.key];
        if (!ctrl) return false;
        const v = ctrl.getValue();
        return c.contains ? String(v).includes(c.contains) : c.in.includes(v);
      });
      fieldCtrls[f.key].labelEl.style.display = show ? '' : 'none';
    });
  };
  cfg.fields.forEach(f => {
    if (!f.showWhen) return;
    const conds = Array.isArray(f.showWhen) ? f.showWhen : [f.showWhen];
    conds.forEach(c => {
      const ctrl = fieldCtrls[c.key];
      if (ctrl && ctrl.el) ctrl.el.addEventListener('change', applyShowWhen);
    });
  });
  applyShowWhen();

  // 新增游戏域员工：输编号失焦时从直播侧同号档案带出同名字段预填（只填空字段，岗位/业务字段不带出）
  if (moduleKey === 'employees' && !item) {
    await loadLiveEmpMap();
    const empNoCtrl = fieldCtrls['emp_no'];
    if (empNoCtrl && empNoCtrl.el) {
      empNoCtrl.el.placeholder = '输完编号移开光标，自动带出直播档案信息';
      empNoCtrl.el.addEventListener('blur', () => {
        const no = (empNoCtrl.getValue() || '').trim();
        if (!no) return;
        const live = (state.liveEmpByNo || {})[no];
        if (!live) return;
        const FIELD_MAP = ['nickname', 'real_name', 'cn_name', 'gender', 'birth_date', 'phone_zalo',
          'id_card', 'email', 'address', 'emergency_contact', 'emergency_relation', 'emergency_phone',
          'account_holder', 'bank', 'account', 'payee_phone', 'entry_date', 'leave_date', 'status'];
        let n = 0;
        FIELD_MAP.forEach(k => {
          const src = live[k];
          if (src === undefined || src === null || String(src).trim() === '') return;
          const c = fieldCtrls[k];
          if (!c || !c.setValue) return;
          const cur = c.getValue ? c.getValue() : '';
          if (cur !== undefined && cur !== null && String(cur).trim() !== '') return;
          c.setValue(src); n++;
        });
        if (n > 0) showToast(`已从直播档案（${live.nickname || no}）带出 ${n} 个字段，请核对`, 'success');
      });
    }
  }

  body.appendChild(grid);

  // 新增游戏域员工：编号带出功能可见性提示
  if (moduleKey === 'employees' && !item) {
    const tip = document.createElement('div');
    tip.style.cssText = 'width:100%;background:#eff6ff;border:1px solid #bfdbfe;color:#1d4ed8;'
      + 'border-radius:8px;padding:8px 12px;font-size:12px;line-height:1.6;margin-bottom:10px';
    tip.innerHTML = '💡 <b>省事技巧</b>：若该员工已在「直播管理」建档（如 00023），输入编号后移开光标，'
      + '系统会自动带出姓名/电话/身份证/银行卡等信息，无需重复填写。';
    body.insertBefore(tip, grid);
  }
  formCtx = { moduleKey, item, fieldCtrls, _applyShowWhen: applyShowWhen };
  openModal('formModal');
}

/* 从源头导入：源库 staff_info 员工选择器 + 回填表单（只读，不建行） */
let sourceStaffCache = null; // { ts, list }
const SOURCE_STAFF_TTL = 60000;

async function fetchSourceStaff(kw) {
  const p = new URLSearchParams();
  if (kw) p.set('kw', kw);
  // api() 已解包 data.data，直接返回数组
  const res = await api('source/staff' + (p.toString() ? '?' + p.toString() : ''));
  return Array.isArray(res) ? res : [];
}

async function openSourceStaffPicker() {
  if (!formCtx || formCtx.item) return;
  const body = $('#formModalBody');
  let rows = [];
  try {
    rows = await fetchSourceStaff('');
  } catch (e) {
    showToast('源库加载失败：' + e.message, 'error');
    return;
  }
  if (!rows.length) {
    showToast('没有待建档的新员工可导入', 'info');
    return;
  }

  let selectedNo = null; // 当前选中员工编号

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:1060;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)';
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });

  const box = document.createElement('div');
  box.style.cssText = 'background:#fff;border-radius:10px;max-width:640px;width:92%;max-height:80vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.25)';

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid #e5e7eb';
  const hTitle = document.createElement('h3');
  hTitle.style.cssText = 'margin:0;font-size:15px';
  hTitle.textContent = '从源头导入新员工（源库有、MA 未建档）';
  head.appendChild(hTitle);
  const closeX = document.createElement('button');
  closeX.type = 'button';
  closeX.textContent = '×';
  closeX.style.cssText = 'background:none;border:none;font-size:20px;cursor:pointer;color:#666';
  closeX.addEventListener('click', () => overlay.remove());
  head.appendChild(closeX);
  box.appendChild(head);

  const searchRow = document.createElement('div');
  searchRow.style.cssText = 'padding:10px 16px;display:flex;gap:8px;border-bottom:1px solid #eee';
  const inp = document.createElement('input');
  inp.placeholder = '搜索：编号 / 姓名 / 中文名 / 昵称 / Discord';
  inp.style.cssText = 'flex:1;padding:7px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:13px';
  searchRow.appendChild(inp);
  const searchBtn = document.createElement('button');
  searchBtn.className = 'btn btn-sm';
  searchBtn.textContent = t('搜索');
  searchBtn.addEventListener('click', async () => {
    try {
      rows = await fetchSourceStaff(inp.value.trim());
      selectedNo = null;
      updateImportBtn();
      renderRows();
    } catch (e) { showToast('搜索失败：' + e.message, 'error'); }
  });
  searchRow.appendChild(searchBtn);
  box.appendChild(searchRow);

  const list = document.createElement('div');
  list.style.cssText = 'overflow:auto;flex:1;min-height:200px';
  box.appendChild(list);

  // 底部操作栏：关闭 + 导入所选
  const foot = document.createElement('div');
  foot.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-top:1px solid #e5e7eb';
  const selInfo = document.createElement('span');
  selInfo.style.cssText = 'font-size:12px;color:#666';
  selInfo.textContent = '请先选择要导入的员工';
  foot.appendChild(selInfo);
  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-sm';
  cancelBtn.textContent = '关闭';
  cancelBtn.addEventListener('click', () => overlay.remove());
  btnRow.appendChild(cancelBtn);
  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.className = 'btn btn-sm btn-primary';
  importBtn.textContent = '导入此员工';
  importBtn.disabled = true;
  importBtn.style.opacity = '0.5';
  importBtn.addEventListener('click', () => {
    if (selectedNo) applySourceStaff(selectedNo);
  });
  btnRow.appendChild(importBtn);
  foot.appendChild(btnRow);
  box.appendChild(foot);

  const updateImportBtn = () => {
    const hasSel = !!selectedNo;
    importBtn.disabled = !hasSel;
    importBtn.style.opacity = hasSel ? '1' : '0.5';
    const sel = rows.find(r => r.staff_no === selectedNo);
    selInfo.textContent = hasSel && sel
      ? `已选中：${sel.staff_no} ${sel.name_vn || ''}（${sel.name_cn || ''}）`
      : '请先选择要导入的员工';
  };

  const renderRows = () => {
    list.innerHTML = '';
    if (!rows.length) {
      list.innerHTML = '<p style="padding:24px;text-align:center;color:#999">无匹配的待建档员工</p>';
      return;
    }
    const table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:13px';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr style="text-align:left;background:#f8f9fa">'
      + '<th style="padding:8px 10px;width:30px"></th>'
      + '<th style="padding:8px 10px">编号</th><th style="padding:8px 10px">姓名</th>'
      + '<th style="padding:8px 10px">中文名</th><th style="padding:8px 10px">Discord</th>'
      + '<th style="padding:8px 10px">状态</th></tr>';
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    rows.forEach(r => {
      const tr = document.createElement('tr');
      tr.style.cssText = 'cursor:pointer;border-bottom:1px solid #f0f0f0';
      const paint = () => {
        const isSel = r.staff_no === selectedNo;
        tr.style.background = isSel ? '#e8f0fe' : '';
        const check = tr.querySelector('.row-check');
        if (check) check.textContent = isSel ? '✔' : '';
      };
      tr.addEventListener('mouseenter', () => {
        if (r.staff_no !== selectedNo) tr.style.background = '#f5f9ff';
      });
      tr.addEventListener('mouseleave', () => paint());
      tr.addEventListener('click', () => {
        selectedNo = selectedNo === r.staff_no ? null : r.staff_no;
        tbody.querySelectorAll('tr').forEach(t => {
          const isSel = t.dataset.no === selectedNo;
          t.style.background = isSel ? '#e8f0fe' : '';
          const c = t.querySelector('.row-check');
          if (c) c.textContent = isSel ? '✔' : '';
        });
        updateImportBtn();
      });
      tr.dataset.no = r.staff_no;
      tr.innerHTML = '<td class="row-check" style="padding:8px 10px;width:30px;color:#1a73e8;font-weight:700"></td>'
        + `<td style="padding:8px 10px">${esc(r.staff_no)}</td>`
        + `<td style="padding:8px 10px">${esc(r.name_vn || '')}</td>`
        + `<td style="padding:8px 10px">${esc(r.name_cn || '')}</td>`
        + `<td style="padding:8px 10px">${esc(r.discord_name || '')}</td>`
        + `<td style="padding:8px 10px">${esc(r.staff_status == 1 ? '在职' : '离职')}</td>`;
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    list.appendChild(table);
  };
  renderRows();

  overlay.appendChild(box);
  document.body.appendChild(overlay);
}

async function applySourceStaff(staffNo) {
  if (!formCtx) return;
  let detail;
  try {
    // api() 已解包 data.data，直接返回员工详情对象
    detail = await api('source/staff/' + staffNo);
  } catch (e) {
    showToast('获取员工详情失败：' + e.message, 'error');
    return;
  }
  if (!detail) return;
  const set = (key, val) => {
    const c = formCtx.fieldCtrls[key];
    if (c && c.setValue) c.setValue(val == null ? '' : String(val));
    else if (c) c.el.value = val == null ? '' : String(val);
  };
  // 回填映射：源 staff_info → 表单字段
  set('emp_no', detail.staff_no);
  set('nickname', detail.nick_name || '');
  set('alias', detail.nick_name || '');
  set('real_name', detail.name_vn || '');
  set('cn_name', detail.name_cn || '');
  if (detail.staff_gender != null && detail.staff_gender !== '') set('gender', String(detail.staff_gender));
  set('discord', detail.discord_name || '');
  // 银行账户：源 staff_account 专用账户表带出（bank 非标准名时以下拉临时项保留）
  set('bank', detail.bank || '');
  set('account', detail.account || '');
  set('account_holder', detail.account_holder || '');
  set('payee_phone', detail.payee_phone || '');
  if (detail.entry_date) set('entry_date', detail.entry_date);
  // 岗位/雇佣类型/状态映射（源代码 → MA 中文）
  const posMap = { 'ST': '主播', 'LA': '陪玩', 'PW': '陪玩', 'HR': 'HR', 'VE': '剪辑', 'LM': '直播间管理员', 'GL': '军团长', 'GM': '军团长', 'GS': 'GS' };
  const typeMap = { '1': '全职', '2': '兼职' };
  const statusMap = { '1': '在职', '2': '离职' };
  if (detail.emp_position) {
    const pos = posMap[detail.emp_position] || detail.emp_position;
    set('position', pos);
    // 岗位=主播：Discord 昵称覆盖别名（场次签到 bot 凭 alias 匹配语音频道，必须一致才被发现；20261113）
    if (pos === '主播' && detail.discord_name) {
      set('alias', detail.discord_name);
    }
  }
  if (detail.emp_type != null) {
    const et = typeMap[String(detail.emp_type)] || String(detail.emp_type);
    set('emp_type', et);
  }
  if (detail.staff_status != null) {
    const st = statusMap[String(detail.staff_status)] || String(detail.staff_status);
    set('status', st);
  }
  // is_probation 语义：源 1=已转正/0=试用中（倒挂），MA 0=已转正/1=试用
  if (detail.is_probation != null) {
    set('is_probation', detail.is_probation == 1 ? '0' : '1');
    if (detail.probation_months) set('probation_months', String(detail.probation_months));
  }
  // 薪资结构：MA 存储与源一致的数字编码（1-5），直接回填数字
  if (detail.salary_mode != null && detail.salary_mode !== '') {
    set('salary_mode', String(detail.salary_mode));
  }
  // 联系方式 / 家庭联系人 / 身份信息（源字段 → 表单字段一一对应，无歧义）
  if (detail.staff_mobile) set('phone_zalo', detail.staff_mobile);
  if (detail.staff_email) set('email', detail.staff_email);
  if (detail.staff_birthday) set('birth_date', String(detail.staff_birthday).slice(0, 10));
  if (detail.id_card) set('id_card', detail.id_card);
  if (detail.staff_address) set('address', detail.staff_address);
  if (detail.emergency_contact) set('emergency_contact', detail.emergency_contact);
  if (detail.emergency_relation) set('emergency_relation', detail.emergency_relation);
  if (detail.emergency_phone) set('emergency_phone', detail.emergency_phone);
  // 触发 showWhen 联动刷新
  const applyShowWhen = formCtx._applyShowWhen;
  if (applyShowWhen) applyShowWhen();
  // 关闭选择器
  document.querySelectorAll('.modal-overlay[style*="z-index:1060"]').forEach(o => o.remove());
  showToast('已从源头导入 ' + staffNo + '，请核对后保存', 'success');
}

$('#formModalSaveBtn').addEventListener('click', async () => {
  if (!formCtx) return;
  const cfg = MODULES[formCtx.moduleKey];
  const payload = {};
  for (const f of cfg.fields) {
    let v = formCtx.fieldCtrls[f.key].getValue();
    if (typeof v === 'string') v = v.trim();
    if (f.required && !v) {
      showToast('请填写：' + f.label, 'error');
      return;
    }
    if (f.type === 'number') {
      payload[f.key] = v === '' ? null : Number(v);
    } else if (f.type === 'searchselect') {
      payload[f.key] = v === '' ? null : v;
    } else {
      payload[f.key] = v;
    }
  }
  // 离职联动校验（20261113）：填离职日期⇔状态=离职，双向强制，否则逻辑错误（在职却有离职日/离职却无日期）
  if (cfg.table === 'live_employees' || cfg.table === 'employees') {
    const ld = (payload.leave_date || '').toString().trim();
    if (ld && payload.status !== '离职') {
      showToast('已填写离职日期，状态必须选「离职」', 'error');
      return;
    }
    if (payload.status === '离职' && !ld) {
      showToast('状态为「离职」时必须填写离职日期', 'error');
      return;
    }
  }
  const isEdit = !!formCtx.item && !!formCtx.item.id;
  const path = isEdit ? (cfg.table + '/' + formCtx.item.id) : cfg.table;
  try {
    await api(path, { method: isEdit ? 'PUT' : 'POST', json: payload });
    showToast(isEdit ? '已保存' : '已创建', 'success');
    closeModal('formModal');
    // 外键下拉缓存可能变化，强制刷新
    await loadOptions('employees', true);
    await loadOptions('guilds', true);
    loadList(formCtx.moduleKey);
  } catch (err) {
    showToast('保存失败：' + err.message, 'error');
  }
});

/* ================= 员工详情抽屉 ================= */

const EMPLOYEE_DETAIL_FIELDS = [
  ['nickname', '昵称'], ['emp_no', '编号'], ['real_name', '真实姓名'], ['cn_name', '中文名'],
  ['position', '岗位'], ['status', '状态'], ['employment_type', '聘用类型'],
  ['probation_salary', '试用期底薪'], ['formal_salary', '正式底薪'], ['position_allowance', '岗位津贴'], ['gm_allowance', 'GM 津贴'],
  ['commission_rate', '分成比例'], ['entry_date', '入职日期'], ['regular_date', '转正日期'], ['leave_date', '离职日期'], ['remark', '备注'],
  ['created_at', '创建时间'], ['updated_at', '更新时间'],
];

async function openEmployeeDrawer(employeeId) {
  const body = $('#drawerBody');
  body.innerHTML = '<p style="color:#6b7280">加载中…</p>';
  $('#drawerTitle').textContent = '员工详情';
  openModal('drawer');

  let data;
  try {
    data = await api('employees/' + employeeId + '/detail');
  } catch (err) {
    body.innerHTML = '<p style="color:#dc2626">' + esc(err.message) + '</p>';
    return;
  }
  const emp = data.employee || {};
  $('#drawerTitle').textContent = '员工详情：' + (emp.nickname || ('#' + employeeId));
  body.innerHTML = '';

  // ---- 基本信息 ----
  const sec1 = document.createElement('div');
  sec1.className = 'drawer-section';
  sec1.innerHTML = '<h4>基本信息</h4>';
  const grid = document.createElement('div');
  grid.className = 'detail-grid';
  EMPLOYEE_DETAIL_FIELDS.forEach(([k, label]) => {
    const div = document.createElement('div');
    div.innerHTML = '<span class="k">' + esc(label) + '：</span><span class="v">' + esc(emp[k]) + '</span>';
    grid.appendChild(div);
  });
  sec1.appendChild(grid);
  body.appendChild(sec1);

  // ---- 名下军团 ----
  const sec2 = document.createElement('div');
  sec2.className = 'drawer-section';
  sec2.innerHTML = '<h4>名下军团（' + (data.guilds || []).length + '）</h4>';
  sec2.appendChild(buildSimpleTable(
    ['军团 ID', '名称', '服务器', '状态', '备注'],
    (data.guilds || []).map(g => [g.game_guild_id, g.name, g.server, g.status, g.remark])
  ));
  body.appendChild(sec2);

  // ---- 名下账号 ----
  const sec3 = document.createElement('div');
  sec3.className = 'drawer-section';
  sec3.innerHTML = '<h4>名下账号（' + (data.accounts || []).length + '）</h4>';
  const accTable = document.createElement('table');
  accTable.className = 'data-table';
  accTable.innerHTML = '<thead><tr><th>游戏 UID</th><th>昵称</th><th>军团</th><th>本地状态</th><th>封禁状态</th><th>操作</th></tr></thead>';
  const accBody = document.createElement('tbody');
  if (!(data.accounts || []).length) {
    accBody.innerHTML = '<tr><td colspan="6" class="empty-cell">暂无账号</td></tr>';
  }
  (data.accounts || []).forEach(a => {
    const tr = document.createElement('tr');
    [a.game_uid, a.nickname, a.guild_name ? fmtGuild(a.guild_server, a.guild_game_id, a.guild_name, a.guild_cn_name) : '', a.status].forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      tr.appendChild(td);
    });
    // 封禁状态（已落库的缓存值；未查询过显示「未查询」）
    const tdGm = document.createElement('td');
    if (a.gm_status === null || a.gm_status === undefined) {
      tdGm.innerHTML = '<span class="ea-gm-state" style="color:#94a3b8">未查询</span>';
    } else {
      const banned = a.gm_status === 0 || a.gm_status === 2;
      const tt = a.gm_status_checked_at ? ' title="查询于 ' + esc(a.gm_status_checked_at) + '"' : '';
      tdGm.innerHTML = '<span class="ea-gm-state" style="color:' + (banned ? '#dc2626' : '#16a34a') + '"' + tt + '>' +
        esc(a.gm_status_label || String(a.gm_status)) + '</span>';
    }
    tr.appendChild(tdGm);
    const tdOp = document.createElement('td');
    const gdBtn = document.createElement('button');
    gdBtn.className = 'btn btn-sm';
    gdBtn.textContent = '游戏数据';
    gdBtn.addEventListener('click', () => openGameDataModal(a.id));
    tdOp.appendChild(gdBtn);
    const gmBtn = document.createElement('button');
    gmBtn.className = 'btn btn-sm';
    gmBtn.textContent = '查状态';
    gmBtn.title = '查询游戏管理后台的真实封禁状态并保存';
    gmBtn.addEventListener('click', () => empAccCheck(gmBtn, a, employeeId));
    tdOp.appendChild(gmBtn);
    if (state.role === 'super') {
      if (a.gm_status === 1) {
        const banBtn = document.createElement('button');
        banBtn.className = 'btn btn-sm btn-danger';
        banBtn.textContent = '封禁';
        banBtn.title = '永久封禁（执行后飞书通知）';
        banBtn.addEventListener('click', () => empAccExec(a, 'ban', employeeId));
        tdOp.appendChild(banBtn);
      } else if (a.gm_status === 0 || a.gm_status === 2) {
        const unbanBtn = document.createElement('button');
        unbanBtn.className = 'btn btn-sm';
        unbanBtn.textContent = '解封';
        unbanBtn.title = '解除封禁（执行后飞书通知）';
        unbanBtn.addEventListener('click', () => empAccExec(a, 'unban', employeeId));
        tdOp.appendChild(unbanBtn);
      }
    }
    tr.appendChild(tdOp);
    accBody.appendChild(tr);
  });
  accTable.appendChild(accBody);
  const accWrap = document.createElement('div');
  accWrap.className = 'table-wrap';
  accWrap.appendChild(accTable);
  sec3.appendChild(accWrap);
  body.appendChild(sec3);

  // ---- 收款账户 ----
  const sec4 = document.createElement('div');
  sec4.className = 'drawer-section';
  sec4.innerHTML = '<h4>收款账户（' + (data.payments || []).length + '）</h4>';
  const payTable = document.createElement('table');
  payTable.className = 'data-table';
  payTable.innerHTML = '<thead><tr><th>类型</th><th>收款人</th><th>银行</th><th>账号</th><th>二维码</th><th>操作</th></tr></thead>';
  const payBody = document.createElement('tbody');
  if (!(data.payments || []).length) {
    payBody.innerHTML = '<tr><td colspan="6" class="empty-cell">暂无收款账户</td></tr>';
  }
  (data.payments || []).forEach(p => {
    const tr = document.createElement('tr');
    [p.account_type, p.account_name, p.bank_name, p.account_no, p.qr_image ? '有' : '无'].forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      tr.appendChild(td);
    });
    const tdOp = document.createElement('td');
    const viewBtn = document.createElement('button');
    viewBtn.className = 'btn btn-sm';
    viewBtn.textContent = '查看';
    viewBtn.addEventListener('click', () => openPaymentDrawer(p));
    tdOp.appendChild(viewBtn);
    tr.appendChild(tdOp);
    payBody.appendChild(tr);
  });
  payTable.appendChild(payBody);
  const payWrap = document.createElement('div');
  payWrap.className = 'table-wrap';
  payWrap.appendChild(payTable);
  sec4.appendChild(payWrap);
  body.appendChild(sec4);
}

// 员工详情抽屉：名下账号的封禁状态查询 / 封禁解封（复用账号页 GM 接口，成功后重绘抽屉）
async function empAccCheck(btn, acc, employeeId) {
  const tr = btn.closest('tr');
  const cell = tr ? tr.querySelector('.ea-gm-state') : null;
  const old = cell ? cell.textContent : '';
  try {
    if (cell) { cell.textContent = '查询中…'; cell.style.color = '#94a3b8'; }
    const d = await api('accounts/' + acc.id + '/gm-status', { method: 'POST', json: {} });
    if (cell) {
      cell.textContent = d.gm_status_label;
      cell.style.color = d.banned ? '#dc2626' : (d.gm_status === null ? '#2563eb' : '#16a34a');
    }
    if (d.differs) {
      showToast('游戏实际封禁状态「' + d.gm_status_label + '」与本地「' + (d.local_status || '空') + '」不一致（本地仅供参考）', 'error');
    } else {
      showToast('游戏实际封禁状态：' + d.gm_status_label, 'success');
    }
    openEmployeeDrawer(employeeId); // 重绘抽屉以按新状态显示封禁/解封按钮
  } catch (e) {
    if (cell) { cell.textContent = old || '查询失败'; }
    showToast(e.message, 'error');
  }
}

async function empAccExec(acc, action, employeeId) {
  const label = action === 'ban' ? '永久封禁' : '解封';
  const name = acc.nickname || acc.game_uid;
  if (!confirm('确认对「' + name + '」(UID ' + acc.game_uid + ') 执行「' + label + '」？\n\n执行后立即调用 GM 接口生效（封禁会踢线），并发送飞书通知。')) return;
  try {
    const r = await api('accounts/' + acc.id + '/gm-ban', { method: 'POST', json: { action: action } });
    showToast('已' + r.action_label + '（UID ' + r.game_uid + '，原状态 ' + r.gm_status_label + '）' +
      (r.push_ok ? '，飞书已通知' : '，飞书通知失败：' + (r.push_err || '')), 'success');
    openEmployeeDrawer(employeeId);
  } catch (e) {
    showToast(e.message, 'error');
  }
}

/* ================= 直播员工详情抽屉 ================= */

// 行数据已含全部字段，直接用，无需额外请求（同收款账户抽屉模式）
const LIVE_DRAWER_SECTIONS = [
  ['基本信息', [
    ['emp_no', '员工编号'], ['nickname', '昵称'], ['alias', '别名'],
    ['real_name', '真实姓名'], ['cn_name', '中文名'],
    ['gender', '性别', (v) => genderLabel(v)],
    ['domain', '业务域', (v, it) => v + (it.domain_code ? '（' + it.domain_code + '）' : '')],
    ['position', '岗位', (v, it) => v + (it.position_code ? '（' + it.position_code + '）' : '')],
    ['emp_type', '雇佣类型', (v, it) => v + (it.emp_type_code ? '（' + it.emp_type_code + '）' : '')],
    ['status', '状态'],
    ['entry_date', '入职日期'], ['leave_date', '离职日期'],
  ]],
  // 第 4 个元素为显示条件（与表单 showWhen 同口径）
  ['薪资（VND）', [
    ['is_probation', '是否已转正', v => v == 1 ? '否（试用期内）' : '是'],
    ['salary_mode', '薪资结构', (v) => salaryLabel(v)],
    ['probation_months', '试用期月数', null, it => it.is_probation == 1],
    ['probation_salary', '试用期底薪 m1', fmtVND, it => it.is_probation == 1],
    ['probation_salary_m2', '试用期底薪 m2', fmtVND, it => it.is_probation == 1],
    ['formal_salary', '转正底薪', fmtVND, it => ['1', '3', '4'].includes(salaryKey(it.salary_mode))],
    ['insurance', '缴纳保险', fmtVND],
    ['commission_rate', '直播分成比例', null, it => it.position === '主播' && ['3', '2'].includes(salaryKey(it.salary_mode))],
    ['commission_tiers', '分成阶梯', null, it => it.position === '主播' && ['4'].includes(salaryKey(it.salary_mode))],
    ['biz_commission_rate', '商单分成比例', null, it => it.position === '主播' && ['3', '2', '4'].includes(salaryKey(it.salary_mode))],
    ['youtube_commission_rate', 'YouTube 分成比例', null, it => it.position === '主播'],
  ]],
  ['补贴（VND）', [
    // 1/2/3 按出勤天数×单价计酬：有/无看存值（0=无，非0=单价）；4 住房补贴=个人固定数；无该项不展示
    ['attendance_allowance', '出勤补贴', v => '有（' + fmtVND(v) + '/天）', it => Number(it.attendance_allowance) > 0],
    ['meal_allowance', '餐补', v => '有（' + fmtVND(v) + '/天）', it => Number(it.meal_allowance) > 0],
    ['transport_allowance', '交通补贴', v => '有（' + fmtVND(v) + '/天）', it => Number(it.transport_allowance) > 0],
    ['housing_allowance', '住房补贴', v => fmtVND(v) + '（固定）', it => Number(it.housing_allowance) > 0],
    ['__daily_sum', '按天补贴合计', (v, it) => {
      var sum = (Number(it.attendance_allowance) || 0) + (Number(it.meal_allowance) || 0) + (Number(it.transport_allowance) || 0);
      return fmtVND(sum) + ' VND/天（不含住房补贴），按出勤天数计算当月补贴';
    }, it => ((Number(it.attendance_allowance) || 0) + (Number(it.meal_allowance) || 0) + (Number(it.transport_allowance) || 0)) > 0],
  ]],
  ['陪玩', [
    ['sys_id', '陪玩系统ID'], ['sys_role', '陪玩角色'],
    ['director_level', '导演等级', null, it => String(it.sys_role || '').includes('剧本导演')],
  ]],
  ['收款信息', [
    ['account_holder', '账户人'], ['bank', '银行'], ['account', '银行账号'],
    ['payee_phone', '收款人手机号'],
  ]],
  ['联系与证件', [
    ['phone_zalo', '联系电话/zalo'], ['discord', 'Discord 昵称'], ['discord_user_id', 'Discord ID'], ['tiktok_live', 'TikTok 直播账号'],
    ['tiktok_clip', 'TikTok 剪辑账号'], ['tiktok_personal', 'TikTok 个人小号'],
    ['birth_date', '出生日期'], ['email', '电子邮箱'],
    ['address', '家庭地址'], ['id_card', '身份证'],
    ['emergency_contact', '紧急联系人'], ['emergency_relation', '联系人关系'],
    ['emergency_phone', '紧急联系电话'],
  ]],
];

function fmtVND(v) {
  const n = Number(v);
  if (!n) return '';
  return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function openLiveEmployeeDrawer(item) {
  const body = $('#drawerBody');
  $('#drawerTitle').textContent = '员工详情：' + (item.nickname || ('#' + item.id))
    + (item.alias ? '（' + item.alias + '）' : '');
  body.innerHTML = '';
  // 编辑入口（btn-write：viewer 不可见）
  const editBar = document.createElement('div');
  editBar.style.marginBottom = '12px';
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'btn btn-sm btn-primary btn-write';
  editBtn.textContent = '编辑';
  editBtn.addEventListener('click', () => {
    closeModal('drawer');
    openFormModal('live_employees', item);
  });
  editBar.appendChild(editBtn);
  body.appendChild(editBar);
  LIVE_DRAWER_SECTIONS.forEach(([title, fields]) => {
    // 条件过滤后无可见字段的模块整体不渲染（如无补贴员工的「补贴（VND）」）
    const visibleFields = fields.filter(([, , , cond]) => !cond || cond(item));
    if (!visibleFields.length) return;
    const sec = document.createElement('div');
    sec.className = 'drawer-section';
    sec.innerHTML = '<h4>' + title + '</h4>';
    const grid = document.createElement('div');
    grid.className = 'detail-grid';
    visibleFields.forEach(([k, label, fmt, cond]) => {
      if (cond && !cond(item)) return; // 条件不满足不显示
      let v = item[k];
      if (fmt) v = fmt(v, item);
      const div = document.createElement('div');
      div.innerHTML = '<span class="k">' + esc(label) + '：</span><span class="v">'
        + esc(v === null || v === undefined ? '' : String(v)) + '</span>';
      grid.appendChild(div);
    });
    sec.appendChild(grid);
    body.appendChild(sec);
  });

  // ---- 收款二维码（VietQR 静态码，仅账号+银行，无金额）----
  const qrSec = document.createElement('div');
  qrSec.className = 'drawer-section';
  qrSec.innerHTML = '<h4>收款二维码（VietQR）</h4>';
  const qrBox = document.createElement('div');
  qrBox.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:8px;';
  qrBox.innerHTML = '<p style="color:#8b5cf6;font-size:12px;margin:0;">生成中…</p>';
  qrSec.appendChild(qrBox);
  body.appendChild(qrSec);

  fetch('api/live_employees/' + item.id + '/vietqr')
    .then(r => r.json())
    .then(res => {
      if (!res.ok) {
        qrBox.innerHTML = '<p style="color:#ef4444;font-size:12px;margin:0;">' + esc(res.error || '无法生成') + '</p>';
        return;
      }
      const d = res.data;  // 此处为原生 fetch，返回 {ok, data}
      qrBox.innerHTML = '';
      const qrEl = document.createElement('div');
      qrBox.appendChild(qrEl);
      try {
        new QRCode(qrEl, { text: d.payload, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
      } catch (e) {
        qrBox.innerHTML = '<p style="color:#ef4444;font-size:12px;margin:0;">二维码生成失败</p>';
        return;
      }
      const cap = document.createElement('p');
      cap.style.cssText = 'font-size:12px;color:#6b7280;margin:6px 0 0;text-align:center;line-height:1.5;';
      cap.textContent = d.payload ? (d.bank + ' · ' + d.account + '\n（静态码：仅含账号+收款银行，不含金额）') : '';
      qrBox.appendChild(cap);
    })
    .catch(() => { qrBox.innerHTML = '<p style="color:#ef4444;font-size:12px;margin:0;">接口异常</p>'; });

  if (item.remark) {
    const sec = document.createElement('div');
    sec.className = 'drawer-section';
    sec.innerHTML = '<h4>备注</h4><p>' + esc(item.remark) + '</p>';
    body.appendChild(sec);
  }
  openModal('drawer');
}

/* ================= 收款账户详情抽屉 ================= */

// 行数据已含全部字段，直接用，无需额外请求；viewer 也可打开（只读）
function openPaymentDrawer(payment) {
  const body = $('#drawerBody');
  body.innerHTML = '';
  $('#drawerTitle').textContent = '收款账户详情';
  openModal('drawer');

  // ---- 基本信息 ----
  const sec1 = document.createElement('div');
  sec1.className = 'drawer-section';
  sec1.innerHTML = '<h4>基本信息</h4>';
  const grid = document.createElement('div');
  grid.className = 'detail-grid';
  [
    ['所属员工', optionLabel('employees', payment.employee_id)],
    ['类型', payment.account_type],
    ['收款人', payment.account_name],
    ['账号', payment.account_no],
    ['银行名称', payment.bank_name],
    ['开户支行', payment.bank_branch],
    ['手机号', payment.phone],
    ['地址', payment.address],
    ['备注', payment.remark],
    ['创建时间', payment.created_at],
    ['修改时间', payment.updated_at],
  ].forEach(([k, v]) => {
    const div = document.createElement('div');
    div.innerHTML = '<span class="k">' + esc(k) + '：</span><span class="v">' + esc(v) + '</span>';
    grid.appendChild(div);
  });
  sec1.appendChild(grid);
  body.appendChild(sec1);

  // ---- 收款二维码 ----
  const sec2 = document.createElement('div');
  sec2.className = 'drawer-section';
  sec2.innerHTML = '<h4>收款二维码</h4>';
  if (payment.qr_image) {
    const img = document.createElement('img');
    img.src = payment.qr_image;
    img.style.cssText = 'max-width:260px;border:1px solid var(--border);border-radius:6px;';
    sec2.appendChild(img);
  } else {
    const p = document.createElement('p');
    p.style.color = '#6b7280';
    p.textContent = '未上传';
    sec2.appendChild(p);
  }
  body.appendChild(sec2);
}

function buildSimpleTable(headers, rows) {
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  headers.forEach(h => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.className = 'empty-cell';
    td.colSpan = headers.length;
    td.textContent = '暂无数据';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  rows.forEach(r => {
    const tr = document.createElement('tr');
    r.forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

/* ================= 游戏数据弹窗 ================= */

async function openGameDataModal(accountId) {
  const body = $('#gameDataBody');
  body.innerHTML = '<p style="color:#6b7280">加载中…</p>';
  openModal('gameDataModal');

  let res;
  try {
    const r = await fetch('api/accounts/' + accountId + '/game-data');
    if (r.status === 401) { showView('loginView'); return; }
    res = await r.json();
  } catch (e) {
    body.innerHTML = '<p style="color:#dc2626">请求失败：' + esc(e.message) + '</p>';
    return;
  }
  if (!res.ok) {
    body.innerHTML = '<p style="color:#dc2626">' + esc(res.error || '查询失败') + '</p>';
    return;
  }
  const d = res.data || {};
  body.innerHTML = '';

  const summary = document.createElement('div');
  summary.className = 'detail-grid';
  const pairs = [
    ['游戏 UID', d.game_uid],
    ['主账号', d.username],
    ['注册时间', d.registered_at],
    ['最近登录', d.last_login_at],
    ['充值次数', d.recharge_count],
    ['充值总额', d.recharge_total],
    ['最近充值', d.last_paid_at],
  ];
  pairs.forEach(([k, v]) => {
    const div = document.createElement('div');
    div.innerHTML = '<span class="k">' + esc(k) + '：</span><span class="v">' + esc(v) + '</span>';
    summary.appendChild(div);
  });
  body.appendChild(summary);

  const secS = document.createElement('div');
  secS.className = 'drawer-section';
  secS.style.marginTop = '16px';
  secS.innerHTML = '<h4>角色列表</h4>';
  secS.appendChild(buildSimpleTable(
    ['服务器', '昵称', '游戏币', '更新时间'],
    (d.servers || []).map(s => [s.server_id, s.nick_name, s.game_amount, s.update_time])
  ));
  body.appendChild(secS);

  const secG = document.createElement('div');
  secG.className = 'drawer-section';
  secG.innerHTML = '<h4>军团历史</h4>';
  secG.appendChild(buildSimpleTable(
    ['服务器', '军团', '加入时间'],
    (d.guild_history || []).map(g => [g.server_id, g.guild_name, g.joined_at])
  ));
  body.appendChild(secG);
}

/* ================= 操作日志页 ================= */

const logsState = { page: 1, entity_type: '', actor: '', date_from: '', date_to: '', action: '' };
const ENTITY_TYPE_LABELS = { employee: '员工', guild: '军团', account: '账号', payment_account: '收款账户', sql_script: 'SQL脚本', commission: '分成计算', commission_snapshot: '发放快照', live_employee: '直播员工', admin_user: '登录/用户管理' };
const ACTION_LABELS = { create: '新增', update: '更新', delete: '删除', login: '登录' };

function renderLogsPage() {
  const main = $('#adminMain');
  main.innerHTML = '';

  const bar = document.createElement('div');
  bar.className = 'filter-bar';

  const typeSel = document.createElement('select');
  typeSel.innerHTML = '<option value="">全部类型</option>'
    + Object.keys(ENTITY_TYPE_LABELS).map(k => '<option value="' + k + '">' + ENTITY_TYPE_LABELS[k] + '</option>').join('');
  typeSel.value = logsState.entity_type;
  bar.appendChild(typeSel);

  const actionSel = document.createElement('select');
  actionSel.innerHTML = '<option value="">全部动作</option>'
    + Object.keys(ACTION_LABELS).map(k => '<option value="' + k + '">' + ACTION_LABELS[k] + '</option>').join('');
  actionSel.value = logsState.action;
  actionSel.title = '按动作筛选（含 登录）';
  bar.appendChild(actionSel);

  const actorInput = document.createElement('input');
  actorInput.type = 'text';
  actorInput.placeholder = '操作人';
  actorInput.value = logsState.actor;
  bar.appendChild(actorInput);

  const fromInput = document.createElement('input');
  fromInput.type = 'date';
  fromInput.title = '开始日期';
  fromInput.value = logsState.date_from;
  bar.appendChild(fromInput);

  const toInput = document.createElement('input');
  toInput.type = 'date';
  toInput.title = '结束日期';
  toInput.value = logsState.date_to;
  bar.appendChild(toInput);

  const searchBtn = document.createElement('button');
  searchBtn.className = 'btn btn-primary';
  searchBtn.textContent = '查询';
  searchBtn.addEventListener('click', () => {
    logsState.entity_type = typeSel.value;
    logsState.action = actionSel.value;
    logsState.actor = actorInput.value.trim();
    logsState.date_from = fromInput.value;
    logsState.date_to = toInput.value;
    logsState.page = 1;
    loadLogs();
  });
  bar.appendChild(searchBtn);

  const resetBtn = document.createElement('button');
  resetBtn.className = 'btn';
  resetBtn.textContent = '重置';
  resetBtn.addEventListener('click', () => {
    logsState.entity_type = '';
    logsState.action = '';
    logsState.actor = '';
    logsState.date_from = '';
    logsState.date_to = '';
    logsState.page = 1;
    renderLogsPage();
  });
  bar.appendChild(resetBtn);

  main.appendChild(bar);

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.id = 'logsTableWrap';
  main.appendChild(tableWrap);

  const pager = document.createElement('div');
  pager.className = 'pagination';
  pager.id = 'logsPager';
  main.appendChild(pager);

  loadLogs();
}

async function loadLogs() {
  const params = new URLSearchParams({ page: logsState.page, page_size: PAGE_SIZE });
  if (logsState.entity_type) params.set('entity_type', logsState.entity_type);
  if (logsState.action) params.set('action', logsState.action);
  if (logsState.actor) params.set('actor', logsState.actor);
  if (logsState.date_from) params.set('date_from', logsState.date_from);
  if (logsState.date_to) params.set('date_to', logsState.date_to);

  let data;
  try {
    data = await api('logs?' + params.toString());
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  const wrap = $('#logsTableWrap');
  wrap.innerHTML = '';
  const table = document.createElement('table');
  table.className = 'data-table';
  table.innerHTML = '<thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象类型</th><th>对象</th><th>IP</th><th>变更详情</th></tr></thead>';
  const tbody = document.createElement('tbody');

  if (!data.items || !data.items.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">暂无日志</td></tr>';
  }

  (data.items || []).forEach(log => {
    const tr = document.createElement('tr');
    [log.created_at, log.actor, ACTION_LABELS[log.action] || log.action,
     ENTITY_TYPE_LABELS[log.entity_type] || log.entity_type,
     (log.entity_label || '') + (log.entity_id ? ' (#' + log.entity_id + ')' : ''),
     log.ip].forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      tr.appendChild(td);
    });

    // 变更详情：解析 changes JSON 字符串，展开/折叠
    const tdChanges = document.createElement('td');
    const detail = parseChanges(log.changes);
    if (!detail) {
      tdChanges.textContent = '-';
    } else {
      const toggle = document.createElement('button');
      toggle.className = 'changes-toggle';
      toggle.textContent = '展开 ▾';
      const box = document.createElement('div');
      box.className = 'changes-detail hidden';
      box.innerHTML = detail;
      toggle.addEventListener('click', () => {
        const collapsed = box.classList.toggle('hidden');
        toggle.textContent = collapsed ? '展开 ▾' : '折叠 ▴';
      });
      tdChanges.appendChild(toggle);
      tdChanges.appendChild(box);
    }
    tr.appendChild(tdChanges);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);

  // 分页
  const pager = $('#logsPager');
  pager.innerHTML = '';
  const prev = document.createElement('button');
  prev.className = 'btn btn-sm';
  prev.textContent = '上一页';
  prev.disabled = data.page <= 1;
  prev.addEventListener('click', () => { logsState.page = data.page - 1; loadLogs(); });
  pager.appendChild(prev);
  const info = document.createElement('span');
  info.textContent = '第 ' + data.page + ' 页 / 共 ' + data.total + ' 条';
  pager.appendChild(info);
  const next = document.createElement('button');
  next.className = 'btn btn-sm';
  next.textContent = '下一页';
  next.disabled = (data.page * data.page_size) >= data.total;
  next.addEventListener('click', () => { logsState.page = data.page + 1; loadLogs(); });
  pager.appendChild(next);
}

// changes JSON → "字段: 旧值 → 新值" 列表 HTML
function parseChanges(changesStr) {
  if (!changesStr) return '';
  let obj;
  try { obj = JSON.parse(changesStr); } catch (e) { return esc(String(changesStr)); }
  if (!obj || typeof obj !== 'object') return '';
  const lines = [];
  Object.keys(obj).forEach(k => {
    const v = obj[k];
    if (v && typeof v === 'object' && ('old' in v || 'new' in v)) {
      lines.push('<div class="change-line"><b>' + esc(k) + '</b>: <span class="old">'
        + esc(formatVal(v.old)) + '</span> → <span class="new">' + esc(formatVal(v.new)) + '</span></div>');
    } else {
      lines.push('<div class="change-line"><b>' + esc(k) + '</b>: ' + esc(formatVal(v)) + '</div>');
    }
  });
  return lines.join('');
}

function formatVal(v) {
  if (v === null || v === undefined || v === '') return '（空）';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/* ================= 数据查询页（SQL 脚本 + 月度分成） ================= */

// 金额格式化：仅对明确的金额列调用，避免误格式化普通数字列
function fmtMoney(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  return isNaN(n) ? String(v) : n.toLocaleString('zh-CN');
}

// 前端生成 CSV 并下载（\ufeff 头防中文乱码）
function exportCSV(filename, headers, rows) {
  const cell = v => {
    const s = (v === null || v === undefined) ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map(cell).join(',')].concat(rows.map(r => r.map(cell).join(',')));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function makeCsvBtn(filename, headers, rowsGetter) {
  const btn = document.createElement('button');
  btn.className = 'btn btn-sm';
  btn.textContent = '导出 CSV';
  btn.addEventListener('click', () => exportCSV(filename, headers, rowsGetter()));
  return btn;
}

const queryState = { keyword: '' };

function renderQueryPage() {
  const main = $('#adminMain');
  main.innerHTML = '';

  // viewer：无查询权限
  if (state.role === 'viewer') {
    const tip = document.createElement('p');
    tip.style.cssText = 'color:var(--text-secondary);font-size:13px;';
    tip.textContent = '数据查询仅管理员可用；发放记录请查看「月度分成」页。';
    main.appendChild(tip);
    return;
  }

  // ---------- SQL 脚本 ----------
  const sec1 = document.createElement('div');
  sec1.className = 'drawer-section';
  sec1.innerHTML = '<h4>SQL 脚本</h4>';

  const bar = document.createElement('div');
  bar.className = 'filter-bar';

  const kwInput = document.createElement('input');
  kwInput.type = 'text';
  kwInput.placeholder = '关键字搜索（名称/说明）';
  kwInput.value = queryState.keyword;
  let kwTimer = null;
  kwInput.addEventListener('input', () => {
    clearTimeout(kwTimer);
    kwTimer = setTimeout(() => {
      queryState.keyword = kwInput.value.trim();
      loadScripts();
    }, 300);
  });
  bar.appendChild(kwInput);

  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  bar.appendChild(spacer);

  const genBtn = document.createElement('button');
  genBtn.className = 'btn btn-write';
  genBtn.textContent = '⚙ 脚本生成器';
  genBtn.addEventListener('click', openSqlGenModal);
  bar.appendChild(genBtn);

  const addBtn = document.createElement('button');
  addBtn.className = 'btn btn-primary btn-write';
  addBtn.textContent = '+ 新增脚本';
  addBtn.addEventListener('click', () => openSqlScriptModal(null));
  bar.appendChild(addBtn);

  sec1.appendChild(bar);

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.id = 'scriptsTableWrap';
  sec1.appendChild(tableWrap);
  main.appendChild(sec1);

  // 执行结果区
  const resultWrap = document.createElement('div');
  resultWrap.id = 'queryResultWrap';
  resultWrap.style.marginTop = '16px';
  main.appendChild(resultWrap);

  loadScripts();
}

/* ================= 月度分成页（分成计算 + 发放记录） ================= */

function renderCommissionPage() {
  const main = $('#adminMain');
  main.innerHTML = '';

  // viewer：只能查看发放记录
  if (state.role === 'viewer') {
    const sec3 = document.createElement('div');
    sec3.className = 'drawer-section';
    sec3.innerHTML = '<h4>发放记录</h4>';
    const snapWrap = document.createElement('div');
    snapWrap.className = 'table-wrap';
    snapWrap.id = 'snapshotsTableWrap';
    sec3.appendChild(snapWrap);
    main.appendChild(sec3);
    loadSnapshots();
    return;
  }

  // ---------- 区块 1：月度分成 ----------
  const sec2 = document.createElement('div');
  sec2.className = 'drawer-section';
  sec2.innerHTML = '<h4>月度分成</h4>';

  const bar2 = document.createElement('div');
  bar2.className = 'filter-bar';

  const monthInput = document.createElement('input');
  monthInput.type = 'month';
  monthInput.id = 'commissionMonthInput';  // 供 isCurrentMonthLeaver 按所选统计月判定
  monthInput.style.cssText = 'padding:7px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff;';
  monthInput.value = new Date().toISOString().slice(0, 7); // 默认当前月
  monthInput.addEventListener('change', () => renderLeaderBox());  // 切换统计月时重渲染离职标记/勾选展示
  bar2.appendChild(monthInput);

  const basisSel = document.createElement('select');
  basisSel.innerHTML = '<option value="paid">口径A 已付款</option><option value="shipped">口径B 已发货即计入</option>';
  bar2.appendChild(basisSel);

  const runBtn = document.createElement('button');
  runBtn.className = 'btn btn-primary';
  runBtn.textContent = '计算分成';
  runBtn.addEventListener('click', () => {
    if (!monthInput.value) {
      showToast('请选择月份', 'error');
      return;
    }
    runCommission(monthInput.value, basisSel.value);
  });
  bar2.appendChild(runBtn);

  sec2.appendChild(bar2);

  // 团长勾选区（可折叠，默认展开）
  const leaderBox = document.createElement('div');
  leaderBox.className = 'filter-bar';
  leaderBox.style.display = 'block';
  leaderBox.id = 'leaderBoxWrap';
  sec2.appendChild(leaderBox);

  const commWrap = document.createElement('div');
  commWrap.id = 'commissionResultWrap';
  sec2.appendChild(commWrap);
  main.appendChild(sec2);

  // ---------- 区块 2：发放记录 ----------
  const sec3 = document.createElement('div');
  sec3.className = 'drawer-section';
  sec3.style.marginTop = '28px';
  sec3.innerHTML = '<h4>发放记录</h4>';
  const snapWrap = document.createElement('div');
  snapWrap.className = 'table-wrap';
  snapWrap.id = 'snapshotsTableWrap';
  sec3.appendChild(snapWrap);
  main.appendChild(sec3);

  loadSnapshots();
  loadLeaders();
}

/* ---------- SQL 脚本列表 ---------- */

async function loadScripts() {
  const params = new URLSearchParams({ page: 1, page_size: 100 });
  if (queryState.keyword) params.set('keyword', queryState.keyword);

  let data;
  try {
    data = await api('sql_scripts?' + params.toString());
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  const wrap = $('#scriptsTableWrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  const table = document.createElement('table');
  table.className = 'data-table';
  table.innerHTML = '<thead><tr><th>名称</th><th>说明</th><th>参数</th><th>修改时间</th><th>操作</th></tr></thead>';
  const tbody = document.createElement('tbody');

  if (!data.items || !data.items.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">暂无脚本</td></tr>';
  }

  (data.items || []).forEach(item => {
    const tr = document.createElement('tr');
    [item.name, item.description, item.params, item.updated_at].forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      td.title = td.textContent;
      tr.appendChild(td);
    });

    const tdOp = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const runBtn = document.createElement('button');
    runBtn.className = 'btn btn-sm btn-primary';
    runBtn.textContent = '执行';
    runBtn.addEventListener('click', () => runScript(item));
    actions.appendChild(runBtn);

    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-sm btn-write';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => openSqlScriptModal(item));
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger btn-write';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      if (!confirm('确认删除脚本「' + (item.name || ('ID ' + item.id)) + '」吗？此操作不可恢复。')) return;
      try {
        await api('sql_scripts/' + item.id, { method: 'DELETE' });
        showToast('已删除', 'success');
        loadScripts();
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    });
    actions.appendChild(delBtn);

    tdOp.appendChild(actions);
    tr.appendChild(tdOp);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
}

/* ---------- SQL 脚本生成器 ---------- */

const SG_CONTROLS = [
  ['date', 'date 日期'],
  ['month', 'month 月份'],
  ['server', 'server 服务器下拉'],
  ['guild', 'guild 军团下拉'],
  ['text', 'text 文本'],
];

let sgSpecs = []; // [{name, control}]

// 控件类型自动预选规则
function guessControl(name) {
  const n = name.toLowerCase();
  if (n === 'server_id') return 'server';
  if (n === 'guild_id') return 'guild';
  if (n.includes('month') && !n.includes('start') && !n.includes('end') && !n.includes('date')) return 'month';
  if (n.includes('day') || n.includes('date') || n.includes('start') || n.includes('end')) return 'date';
  return 'text';
}

function openSqlGenModal() {
  $('#sgName').value = '';
  $('#sgDesc').value = '';
  $('#sgSql').value = '';
  sgSpecs = [];
  sgCandidates = [];
  renderSgSmart();
  renderSgParams();
  openModal('sqlGenModal');
}

// 从 SQL 提取 %(x)s 参数（去重保序）；silent=true 时不弹提示
function parseSgParams(silent) {
  const re = /%\((\w+)\)s/g;
  const names = [];
  let m;
  while ((m = re.exec($('#sgSql').value))) {
    if (!names.includes(m[1])) names.push(m[1]);
  }
  if (!names.length) {
    if (!silent) showToast('未检测到 %(参数名)s 占位符', 'error');
    sgSpecs = [];
  } else {
    // 已配置过的参数保留用户选择的控件类型
    sgSpecs = names.map(n => {
      const old = sgSpecs.find(s => s.name === n);
      return { name: n, control: old ? old.control : guessControl(n) };
    });
  }
}

function renderSgParams() {
  const area = $('#sgParamsArea');
  area.innerHTML = '';
  if (!sgSpecs.length) {
    area.innerHTML = '<p style="font-size:12px;color:var(--text-secondary);margin:0;">暂无参数（点击「解析参数」从 SQL 提取）</p>';
    return;
  }
  sgSpecs.forEach((s, i) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:8px;';
    const name = document.createElement('span');
    name.style.cssText = 'font-size:13px;font-family:Menlo,Consolas,monospace;min-width:140px;';
    name.textContent = s.name;
    row.appendChild(name);
    const sel = document.createElement('select');
    sel.style.cssText = 'padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff;';
    SG_CONTROLS.forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    });
    sel.value = s.control;
    sel.addEventListener('change', () => { sgSpecs[i].control = sel.value; });
    row.appendChild(sel);
    area.appendChild(row);
  });
}

/* ---------- 智能解析（原始 SQL 字面值 → 参数候选） ---------- */

let sgCandidates = []; // [{rule, value, context, name, control, checked, _input}]

// 按规则扫描 SQL，输出候选（唯一规则+值只出一条）
function smartDetect(sql, guildIds) {
  const cands = [];
  const seen = new Set();
  const push = (rule, value, idx, name, control) => {
    const key = rule + '|' + value;
    if (seen.has(key)) return;
    seen.add(key);
    const start = Math.max(0, idx - 15);
    let ctx = sql.slice(start, idx + String(value).length + 15).replace(/\s+/g, ' ');
    if (start > 0) ctx = '…' + ctx;
    cands.push({ rule, value, context: ctx, name, control, checked: true, _input: null });
  };
  let m;

  // 服务器 ID：带引号字面量 + server_id 上下文中的裸 15 位数字
  ['750748016054341', '768538488131653'].forEach(id => {
    const i = sql.indexOf("'" + id + "'");
    if (i >= 0) push('server', id, i, 'server_id', 'server');
  });
  const reSrv = /server_id\s*=\s*(\d{15})(?!\d)/g;
  while ((m = reSrv.exec(sql))) push('server', m[1], m.index, 'server_id', 'server');

  // 日期 '20XX-XX-XX'：1 个 → day；≥2 个按出现顺序 → date_from, date_to, ...
  const dates = [];
  const reDate = /'(20\d\d-\d\d-\d\d)'/g;
  while ((m = reDate.exec(sql))) { if (!dates.includes(m[1])) dates.push(m[1]); }
  dates.forEach((d, i) => {
    const name = dates.length === 1 ? 'day' : (i === 0 ? 'date_from' : i === 1 ? 'date_to' : 'date_' + (i + 1));
    push('date', d, sql.indexOf("'" + d + "'"), name, 'date');
  });

  // 月份 '20XX-XX'（引号闭合，不会误中 '20XX-XX-XX'）
  const reMonth = /'(20\d\d-\d\d)'/g;
  while ((m = reMonth.exec(sql))) push('month', m[1], m.index, 'month', 'month');

  // 军团 ID：guild_id = 数字，且存在于 options/game_guilds
  if (guildIds) {
    const reGuild = /guild_id\s*=\s*'?(\d{1,6})'?(?!\d)/g;
    while ((m = reGuild.exec(sql))) {
      if (guildIds.has(m[1])) push('guild', m[1], m.index, 'guild_id', 'guild');
    }
  }

  // 玩家 UID：game_uid = 7 位以上数字
  const reUid = /game_uid\s*=\s*'?(\d{7,})'?/g;
  while ((m = reUid.exec(sql))) push('uid', m[1], m.index, 'game_uid', 'text');

  // 建议参数名去重（重复追加 _2/_3）
  const counts = {};
  cands.forEach(c => {
    counts[c.name] = (counts[c.name] || 0) + 1;
    if (counts[c.name] > 1) c.name = c.name + '_' + counts[c.name];
  });
  return cands;
}

function renderSgSmart() {
  const area = $('#sgSmartArea');
  if (!area) return;
  area.innerHTML = '';
  if (!sgCandidates.length) return;

  const head = document.createElement('p');
  head.style.cssText = 'font-size:12px;color:var(--text-secondary);margin:0 0 8px;';
  head.textContent = '识别到 ' + sgCandidates.length + ' 个候选参数（勾选后点「应用转换」）';
  area.appendChild(head);

  sgCandidates.forEach(c => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:12px;flex-wrap:wrap;';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = c.checked;
    cb.addEventListener('change', () => { c.checked = cb.checked; });
    row.appendChild(cb);

    const val = document.createElement('span');
    val.style.cssText = 'font-family:Menlo,Consolas,monospace;min-width:110px;';
    val.textContent = c.value;
    row.appendChild(val);

    const ctx = document.createElement('span');
    ctx.style.cssText = 'color:var(--text-secondary);max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    ctx.textContent = c.context;
    ctx.title = c.context;
    row.appendChild(ctx);

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = c.name;
    nameInput.style.cssText = 'width:110px;padding:4px 8px;border:1px solid var(--border);border-radius:6px;font-size:12px;';
    nameInput.addEventListener('input', () => {
      c.name = nameInput.value.trim();
      nameInput.style.borderColor = 'var(--border)';
    });
    c._input = nameInput;
    row.appendChild(nameInput);

    const sel = document.createElement('select');
    sel.style.cssText = 'padding:4px 8px;border:1px solid var(--border);border-radius:6px;font-size:12px;background:#fff;';
    SG_CONTROLS.forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    });
    sel.value = c.control;
    sel.addEventListener('change', () => { c.control = sel.value; });
    row.appendChild(sel);

    area.appendChild(row);
  });

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'btn btn-sm btn-primary';
  applyBtn.textContent = '应用转换';
  applyBtn.style.marginTop = '4px';
  applyBtn.addEventListener('click', applySgSmart);
  area.appendChild(applyBtn);
}

function applySgSmart() {
  const sql = $('#sgSql').value;
  const picked = sgCandidates.filter(c => c.checked);
  if (!picked.length) {
    showToast('请至少勾选一个候选', 'error');
    return;
  }

  // 参数名冲突校验：空名 / 彼此重复 / 与 SQL 中已有 %(x)s 重复
  const existing = new Set();
  let m;
  const rePh = /%\((\w+)\)s/g;
  while ((m = rePh.exec(sql))) existing.add(m[1]);
  const seen = new Set();
  let bad = false;
  picked.forEach(c => {
    const dup = !c.name || seen.has(c.name) || existing.has(c.name);
    seen.add(c.name);
    if (dup) {
      bad = true;
      if (c._input) c._input.style.borderColor = '#dc2626';
    }
  });
  if (bad) {
    showToast('参数名冲突或为空，请修改后重试', 'error');
    return;
  }

  // 执行替换：带引号字面量整体换成 %(name)s（去引号，pymysql 自动加引号）；数字保留 = 上下文
  let out = sql;
  let count = 0;
  picked.forEach(c => {
    const escRe = c.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const before = out;
    if (c.rule === 'server' || c.rule === 'date' || c.rule === 'month') {
      out = out.split("'" + c.value + "'").join('%(' + c.name + ')s');
    }
    if (c.rule === 'server') {
      out = out.replace(new RegExp('(server_id\\s*=\\s*)' + escRe + '(?!\\d)', 'g'), '$1%(' + c.name + ')s');
    } else if (c.rule === 'guild') {
      out = out.replace(new RegExp('(guild_id\\s*=\\s*)\'?' + escRe + '\'?(?!\\d)', 'g'), '$1%(' + c.name + ')s');
    } else if (c.rule === 'uid') {
      out = out.replace(new RegExp('(game_uid\\s*=\\s*)\'?' + escRe + '\'?(?!\\d)', 'g'), '$1%(' + c.name + ')s');
    }
    if (out !== before) count++;
  });

  $('#sgSql').value = out;

  // 重新解析占位符生成 sgSpecs，控件取候选行选择的类型
  parseSgParams(true);
  const ctrlMap = {};
  picked.forEach(c => { ctrlMap[c.name] = c.control; });
  sgSpecs.forEach(s => { if (ctrlMap[s.name]) s.control = ctrlMap[s.name]; });
  renderSgParams();

  sgCandidates = [];
  renderSgSmart();
  showToast('已转换 ' + count + ' 个参数', 'success');
}

$('#sgSmartBtn').addEventListener('click', async () => {
  const sql = $('#sgSql').value;
  if (!sql.trim()) {
    showToast('请先粘贴 SQL', 'error');
    return;
  }
  // guild 规则需要军团选项数据
  let guildIds = null;
  if (/guild_id\s*=/.test(sql)) {
    try {
      const opts = await loadOptions('game_guilds');
      guildIds = new Set((opts || []).map(o => String(o.id)));
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
  }
  sgCandidates = smartDetect(sql, guildIds);
  renderSgSmart();
  if (!sgCandidates.length) showToast('未识别到可转换的字面值', 'error');
});

$('#sgParseBtn').addEventListener('click', () => {
  parseSgParams(false);
  renderSgParams();
});

$('#sgSaveBtn').addEventListener('click', async () => {
  const name = $('#sgName').value.trim();
  const sql = $('#sgSql').value;
  if (!name) {
    showToast('请填写：脚本名称', 'error');
    return;
  }
  if (!sql.trim()) {
    showToast('请填写：SQL', 'error');
    return;
  }
  if (!sgSpecs.length) parseSgParams(true); // 未手动解析时静默解析一次（无占位符则 params 为空）
  try {
    await api('sql_scripts', {
      method: 'POST',
      json: {
        name,
        description: $('#sgDesc').value.trim(),
        params: sgSpecs.map(s => s.name).join(','),
        param_specs: JSON.stringify(sgSpecs),
        sql_text: sql,
      },
    });
    showToast('已创建', 'success');
    closeModal('sqlGenModal');
    loadScripts();
  } catch (err) {
    showToast('保存失败：' + err.message, 'error');
  }
});

/* ---------- SQL 脚本新增 / 编辑弹窗 ---------- */

let sqlScriptCtx = null; // { item }

function openSqlScriptModal(item) {
  sqlScriptCtx = { item };
  $('#sqlScriptModalTitle').textContent = (item ? '编辑' : '新增') + '脚本';
  $('#ssName').value = item ? (item.name || '') : '';
  $('#ssDesc').value = item ? (item.description || '') : '';
  $('#ssParams').value = item ? (item.params || '') : '';
  $('#ssSql').value = item ? (item.sql_text || '') : '';
  openModal('sqlScriptModal');
}

$('#sqlScriptSaveBtn').addEventListener('click', async () => {
  if (!sqlScriptCtx) return;
  const payload = {
    name: $('#ssName').value.trim(),
    description: $('#ssDesc').value.trim(),
    params: $('#ssParams').value.trim(),
    sql_text: $('#ssSql').value,
  };
  if (!payload.name) {
    showToast('请填写：名称', 'error');
    return;
  }
  const isEdit = !!sqlScriptCtx.item;
  const path = isEdit ? ('sql_scripts/' + sqlScriptCtx.item.id) : 'sql_scripts';
  try {
    await api(path, { method: isEdit ? 'PUT' : 'POST', json: payload });
    showToast(isEdit ? '已保存' : '已创建', 'success');
    closeModal('sqlScriptModal');
    loadScripts();
  } catch (err) {
    showToast('保存失败：' + err.message, 'error');
  }
});

/* ---------- 脚本执行 ---------- */

let runCtx = null; // { script, paramNames, ctrls }

// 日期类参数名（含 date/month/start/end）使用日期/月份输入框
function paramInputType(name) {
  const n = name.toLowerCase();
  if (n.includes('month') && !n.includes('start') && !n.includes('end') && !n.includes('date')) return 'month';
  if (n.includes('date') || n.includes('month') || n.includes('start') || n.includes('end') || n.includes('day')) return 'date';
  return 'text';
}

// 服务器下拉固定选项（server 控件）
const SERVER_OPTIONS = [
  { id: '*', label: '全服(*)' },
  { id: '750748016054341', label: 'Q服' },
  { id: '768538488131653', label: 'K服' },
];

async function runScript(script) {
  const paramNames = (script.params || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!paramNames.length) {
    doRunScript(script, {});
    return;
  }

  // 控件类型：优先 param_specs（JSON，容错），回退参数名推断
  let specs = [];
  try {
    const parsed = JSON.parse(script.param_specs || '[]');
    if (Array.isArray(parsed)) specs = parsed;
  } catch (e) { /* 忽略，走回退 */ }
  const specMap = {};
  specs.forEach(s => { if (s && s.name) specMap[s.name] = s.control; });
  const controlOf = p => specMap[p] || paramInputType(p);

  // guild 控件需要军团选项（缓存于 state.options.game_guilds）
  if (paramNames.some(p => controlOf(p) === 'guild')) {
    try {
      await loadOptions('game_guilds');
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
  }

  const body = $('#runParamsBody');
  body.innerHTML = '';
  $('#runParamsTitle').textContent = '执行参数：' + (script.name || '');
  const ctrls = {};
  paramNames.forEach(p => {
    const control = controlOf(p);
    const label = document.createElement('label');
    label.className = 'field';
    const span = document.createElement('span');
    span.textContent = p;
    label.appendChild(span);

    if (control === 'server') {
      const sel = document.createElement('select');
      SERVER_OPTIONS.forEach(o => {
        const op = document.createElement('option');
        op.value = o.id;
        op.textContent = o.label;
        sel.appendChild(op);
      });
      sel.value = '*';
      ctrls[p] = { getValue: () => sel.value };
      label.appendChild(sel);
    } else if (control === 'guild') {
      const ss = createSearchSelect(state.options.game_guilds || [], { placeholder: '搜索选择军团' });
      ctrls[p] = ss;
      label.appendChild(ss.el);
    } else {
      const input = document.createElement('input');
      input.type = control === 'date' ? 'date' : control === 'month' ? 'month' : 'text';
      // 日期类参数给默认值，省得每次手选
      if (input.type === 'date') input.value = new Date().toISOString().slice(0, 10);
      if (input.type === 'month') input.value = new Date().toISOString().slice(0, 7);
      ctrls[p] = { getValue: () => input.value };
      label.appendChild(input);
    }
    body.appendChild(label);
  });
  runCtx = { script, paramNames, ctrls };
  openModal('runParamsModal');
}

$('#runParamsRunBtn').addEventListener('click', () => {
  if (!runCtx) return;
  const values = {};
  runCtx.paramNames.forEach(p => {
    values[p] = String(runCtx.ctrls[p].getValue() || '').trim();
  });
  const script = runCtx.script;
  closeModal('runParamsModal');
  doRunScript(script, values);
});

async function doRunScript(script, paramValues) {
  const wrap = $('#queryResultWrap');
  if (!wrap) return;
  wrap.innerHTML = '<p style="color:#6b7280">执行中…</p>';
  let data;
  try {
    data = await api('query/run', {
      method: 'POST',
      json: { script_id: script.id, name: script.name, sql: script.sql_text, params: paramValues },
    });
  } catch (err) {
    wrap.innerHTML = '<p style="color:#dc2626">' + esc(err.message) + '</p>';
    return;
  }

  wrap.innerHTML = '';
  const columns = data.columns || [];
  const rows = data.rows || [];

  // 提示行：共 N 行 / 耗时 X ms / 截断说明 + 导出按钮
  const bar = document.createElement('div');
  bar.className = 'filter-bar';
  const info = document.createElement('span');
  info.style.cssText = 'font-size:13px;color:var(--text-secondary);';
  info.textContent = '脚本「' + (script.name || '') + '」：共 ' + (data.row_count !== undefined ? data.row_count : rows.length) + ' 行 / 耗时 ' + (data.elapsed_ms !== undefined ? data.elapsed_ms : '-') + ' ms'
    + (data.truncated ? ' / 已截断（仅前 500 行）' : '');
  bar.appendChild(info);
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  bar.appendChild(spacer);
  bar.appendChild(makeCsvBtn((script.name || 'query_result') + '.csv', columns, () => rows));
  wrap.appendChild(bar);

  // 结果表格
  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  columns.forEach(c => {
    const th = document.createElement('th');
    th.textContent = c;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.className = 'empty-cell';
    td.colSpan = Math.max(columns.length, 1);
    td.textContent = '无结果';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  rows.forEach(r => {
    const tr = document.createElement('tr');
    r.forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      td.title = td.textContent;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  wrap.appendChild(tableWrap);
}

/* ---------- 月度分成 ---------- */

// 兼容字段取第一个非空值
function pick(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== null && obj[k] !== undefined && obj[k] !== '') return obj[k];
  }
  return '';
}

let lastCommission = null; // { month, data, guild_ids, basis } 最近一次实时计算结果（快照视图「关闭」时回显）

// 收入口径映射：key → 短标签 / 说明文本
const BASIS_SHORT = { paid: '口径A', shipped: '口径B' };
const BASIS_DESC = { paid: '口径A：仅当前已付款', shipped: '口径B：已发货即计入' };

/* ---------- 军团长 → 军团 两级勾选 ---------- */

let leadersCache = null;      // [{id,nickname,status,employment_type,position,guilds:[...]}] position='军团长'|'GM'
const guildChecked = new Set();  // 勾选的军团 id（跨页面切换保留）
const gmChecked = new Set();     // 勾选的 GM 员工 id
const leaderChecked = new Set(); // 勾选的名下无军团团长 id（有底薪）
let leaderBoxCollapsed = false;

function isGm(l) { return l.position === 'GM'; }
function isGuildlessLeader(l) { return !isGm(l) && !(l.guilds || []).length; }
// 当月（所选统计月）离职员工：默认勾选+醒目标记，防跨月结算漏发（20261027）
function isCurrentMonthLeaver(l) {
  const el = document.getElementById('commissionMonthInput');
  const cur = (el && el.value) ? el.value : new Date().toISOString().slice(0, 7);
  return l.status === '离职' && l.leave_date && String(l.leave_date).slice(0, 7) === cur;
}

async function loadLeaders() {
  if (!leadersCache) {
    try {
      leadersCache = await api('commission/leaders');
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
    // 默认勾选所有非离职团长的全部军团 + 无团团长 + 所有非离职 GM；
    // 当月离职的也默认勾选（其工资下月发放，不勾会漏结算，20261027）
    guildChecked.clear();
    gmChecked.clear();
    leaderChecked.clear();
    leadersCache.forEach(l => {
      if (l.status === '离职' && !isCurrentMonthLeaver(l)) return;
      if (isGm(l)) gmChecked.add(l.id);
      else if (isGuildlessLeader(l)) leaderChecked.add(l.id);
      else (l.guilds || []).forEach(g => guildChecked.add(g.id));
    });
  }
  renderLeaderBox();
}

function totalGuildCount() {
  return (leadersCache || []).reduce((n, l) => n + (l.guilds || []).length, 0);
}

function totalGmCount() {
  return (leadersCache || []).filter(isGm).length;
}

function totalGuildlessLeaderCount() {
  return (leadersCache || []).filter(isGuildlessLeader).length;
}

function updateLeaderTitle() {
  const t = $('#leaderBoxTitle');
  if (t && leadersCache) {
    t.textContent = '已选 ' + guildChecked.size + ' / ' + totalGuildCount() + ' 个军团'
      + ' · ' + gmChecked.size + ' / ' + totalGmCount() + ' 名 GM'
      + (totalGuildlessLeaderCount() ? ' · ' + leaderChecked.size + ' / ' + totalGuildlessLeaderCount() + ' 名无团团长' : '');
  }
}

function renderLeaderBox() {
  if (!renderLeaderBox._leftExpanded) renderLeaderBox._leftExpanded = new Set();
  const wrap = $('#leaderBoxWrap');
  if (!wrap || !leadersCache) return;
  wrap.innerHTML = '';

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
  const title = document.createElement('span');
  title.style.cssText = 'font-size:13px;color:var(--text-secondary);';
  title.id = 'leaderBoxTitle';
  head.appendChild(title);

  const mkBtn = (text, fn) => {
    const b = document.createElement('button');
    b.className = 'btn btn-sm';
    b.textContent = text;
    b.addEventListener('click', fn);
    return b;
  };
  head.appendChild(mkBtn('全选', () => {
    leadersCache.forEach(l => {
      if (isGm(l)) gmChecked.add(l.id);
      else if (isGuildlessLeader(l)) leaderChecked.add(l.id);
      else (l.guilds || []).forEach(g => guildChecked.add(g.id));
    });
    renderLeaderBox();
  }));
  head.appendChild(mkBtn('全不选', () => {
    guildChecked.clear();
    gmChecked.clear();
    leaderChecked.clear();
    renderLeaderBox();
  }));
  head.appendChild(mkBtn(leaderBoxCollapsed ? '展开 ▾' : '收起 ▴', () => {
    leaderBoxCollapsed = !leaderBoxCollapsed;
    renderLeaderBox();
  }));
  wrap.appendChild(head);
  updateLeaderTitle();

  if (leaderBoxCollapsed) return;

  const body = document.createElement('div');
  body.style.cssText = 'margin-top:10px;font-size:13px;';

  leadersCache.filter(l => !isGm(l)).forEach(l => {
    const guilds = l.guilds || [];
    const isLeft = l.status === '离职';
    const monthLeaver = isCurrentMonthLeaver(l);
    const group = document.createElement('div');
    group.style.cssText = 'margin-bottom:10px;' + (isLeft && !monthLeaver ? 'color:#9ca3af;' : '');

    // ---- 团长组头 ----
    const headLabel = document.createElement('label');
    headLabel.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:600;'
      + (isLeft && !monthLeaver ? 'text-decoration:line-through;' : '');
    const headCb = document.createElement('input');
    headCb.type = 'checkbox';
    if (isGuildlessLeader(l)) {
      // 名下无军团的团长：勾选=计入底薪
      headCb.checked = leaderChecked.has(l.id);
      headCb.addEventListener('change', () => {
        if (headCb.checked) leaderChecked.add(l.id); else leaderChecked.delete(l.id);
        renderLeaderBox();
      });
    } else {
      const checkedCnt = guilds.filter(g => guildChecked.has(g.id)).length;
      headCb.checked = guilds.length > 0 && checkedCnt === guilds.length;
      headCb.indeterminate = checkedCnt > 0 && checkedCnt < guilds.length;
      headCb.addEventListener('change', () => {
        guilds.forEach(g => {
          if (headCb.checked) guildChecked.add(g.id); else guildChecked.delete(g.id);
        });
        renderLeaderBox();
      });
    }
    headLabel.appendChild(headCb);
    const headSpan = document.createElement('span');
    headSpan.textContent = (l.nickname || ('#' + l.id)) + '（' + (l.position || '军团长') + '·' + (l.status || '') + '·' + (l.employment_type || '') + '）';
    headLabel.appendChild(headSpan);
    if (monthLeaver) {
      // 当月离职：红色醒目标记，提示本月仍需结算
      const tag = document.createElement('span');
      tag.style.cssText = 'color:#dc2626;font-weight:600;margin-left:6px;';
      tag.textContent = '⚠️ ' + String(l.leave_date).slice(5) + ' 离职·本月需结算';
      headLabel.appendChild(tag);
    }
    group.appendChild(headLabel);

    // 离职团长默认收起（当月离职除外），点击“展开”才显示名下军团
    const leftExpanded = renderLeaderBox._leftExpanded;
    let groupExpanded = true;
    if (isLeft && !monthLeaver) {
      groupExpanded = leftExpanded.has(l.id);
      const toggle = document.createElement('button');
      toggle.className = 'btn btn-sm';
      toggle.style.cssText = 'margin-left:8px;padding:0 8px;font-size:12px;';
      toggle.textContent = groupExpanded ? '收起 ▴' : '展开 ▾';
      toggle.addEventListener('click', () => {
        if (groupExpanded) leftExpanded.delete(l.id); else leftExpanded.add(l.id);
        renderLeaderBox();
      });
      headLabel.appendChild(toggle);
    }

    // ---- 名下军团 ----
    const gWrap = document.createElement('div');
    gWrap.style.cssText = 'margin:4px 0 0 22px;display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:4px 16px;'
      + (isLeft && !monthLeaver ? 'text-decoration:line-through;' : '') + (groupExpanded ? '' : 'display:none;');
    guilds.forEach(g => {
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:400;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = guildChecked.has(g.id);
      cb.addEventListener('change', () => {
        if (cb.checked) guildChecked.add(g.id); else guildChecked.delete(g.id);
        renderLeaderBox(); // 重渲染以同步组头半选态与计数
      });
      label.appendChild(cb);
      const span = document.createElement('span');
      span.textContent = fmtGuild(g.server, g.game_guild_id, g.name, g.cn_name) + '（' + (g.operation_type || '') + '·' + (g.status || '') + '）';
      label.appendChild(span);
      gWrap.appendChild(label);
    });
    if (!guilds.length) {
      const none = document.createElement('div');
      none.style.cssText = 'color:var(--text-secondary);font-size:12px;';
      none.textContent = '（名下无军团）';
      gWrap.appendChild(none);
    }
    group.appendChild(gWrap);
    body.appendChild(group);
  });

  // ---- GM 分组（无子项） ----
  const gms = leadersCache.filter(isGm);
  if (gms.length) {
    const gmGroup = document.createElement('div');
    gmGroup.style.cssText = 'margin-bottom:10px;';
    const gmHead = document.createElement('div');
    gmHead.style.cssText = 'font-weight:600;margin-bottom:4px;';
    gmHead.textContent = 'GM';
    gmGroup.appendChild(gmHead);

    const gmWrap = document.createElement('div');
    gmWrap.style.cssText = 'margin-left:22px;display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:4px 16px;';
    gms.forEach(l => {
      const isLeft = l.status === '离职';
      const monthLeaver = isCurrentMonthLeaver(l);
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:400;'
        + (isLeft && !monthLeaver ? 'color:#9ca3af;text-decoration:line-through;' : '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = gmChecked.has(l.id);
      cb.addEventListener('change', () => {
        if (cb.checked) gmChecked.add(l.id); else gmChecked.delete(l.id);
        updateLeaderTitle();
      });
      label.appendChild(cb);
      const span = document.createElement('span');
      span.textContent = (l.nickname || ('#' + l.id)) + '（GM·' + (l.status || '') + '·' + (l.employment_type || '') + '）';
      label.appendChild(span);
      if (monthLeaver) {
        const tag = document.createElement('span');
        tag.style.cssText = 'color:#dc2626;font-weight:600;margin-left:6px;';
        tag.textContent = '⚠️ ' + String(l.leave_date).slice(5) + ' 离职·本月需结算';
        label.appendChild(tag);
      }
      gmWrap.appendChild(label);
    });
    gmGroup.appendChild(gmWrap);
    body.appendChild(gmGroup);
  }
  wrap.appendChild(body);
}

async function runCommission(month, basis, deductions, additions) {
  const wrap = $('#commissionResultWrap');
  if (!wrap) return;
  const guildIds = Array.from(guildChecked);
  const gmIds = Array.from(gmChecked);
  const leaderIds = Array.from(leaderChecked);
  if (!guildIds.length && !gmIds.length && !leaderIds.length) {
    showToast('请至少勾选一个军团、团长或 GM', 'error');
    return;
  }
  deductions = deductions || [];
  additions = additions || [];
  wrap.innerHTML = '<p style="color:#6b7280">计算中…</p>';
  let data;
  try {
    data = await api('commission/run', { method: 'POST', json: { month, guild_ids: guildIds, gm_ids: gmIds, leader_ids: leaderIds, basis: basis || 'paid', deductions, additions } });
  } catch (err) {
    wrap.innerHTML = '<p style="color:#dc2626">' + esc(err.message) + '</p>';
    return;
  }
  lastCommission = { month, data, guild_ids: guildIds, gm_ids: gmIds, leader_ids: leaderIds, basis: data.basis_key || basis || 'paid', deductions, additions };
  renderLiveCommission(wrap, month, data, guildIds.length, gmIds.length, lastCommission.basis, leaderIds.length);
}

// 实时计算结果：顶部统计军团数·GM数·口径 + 「保存为发放记录」按钮 + 两张表
function renderLiveCommission(wrap, month, data, guildCount, gmCount, basisKey, leaderCount) {
  wrap.innerHTML = '';

  // 扣除项/加项录入区（对称两个面板）
  const dedPanel = buildAdjustPanel(data, month, 'deduction');
  wrap.appendChild(dedPanel);
  const addPanel = buildAdjustPanel(data, month, 'addition');
  wrap.appendChild(addPanel);

  const topBar = document.createElement('div');
  topBar.style.cssText = 'display:flex;align-items:center;margin:10px 0;gap:10px;';
  const info = document.createElement('span');
  info.style.cssText = 'font-size:13px;color:var(--text-secondary);';
  info.textContent = '统计 ' + guildCount + ' 个军团 · ' + gmCount + ' 名 GM'
    + (leaderCount ? ' · ' + leaderCount + ' 名无团团长' : '')
    + (BASIS_SHORT[basisKey] ? ' · ' + BASIS_SHORT[basisKey] : '');
  topBar.appendChild(info);
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  spacer.style.flex = '1';
  topBar.appendChild(spacer);
  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn btn-primary btn-write';
  saveBtn.textContent = '保存为发放记录';
  saveBtn.addEventListener('click', () => openSnapshotRemarkModal({ mode: 'save', month }));
  topBar.appendChild(saveBtn);
  wrap.appendChild(topBar);
  renderCommissionTables(wrap, data, month);
}

// 扣除项/加项录入面板（对称结构，kind: 'deduction' | 'addition'）
function buildAdjustPanel(data, month, kind) {
  const isDed = kind === 'deduction';
  const KIND_TXT = isDed ? '扣除项' : '加项';
  const panel = document.createElement('div');
  panel.className = 'drawer-section';
  panel.style.marginBottom = '12px';
  panel.innerHTML = '<h4>当月' + KIND_TXT + '（保存前录入）</h4>';

  const box = document.createElement('div');
  box.style.cssText = 'display:flex;flex-direction:column;gap:8px;';

  const list = (lastCommission && lastCommission[kind === 'deduction' ? 'deductions' : 'additions']) || [];
  const employees = new Map();
  (data.summary || []).forEach(s => { if (s.employee_id) employees.set(s.employee_id, pick(s, ['employee', 'nickname', 'employee_name'])); });
  (data.items || []).forEach(it => { if (it.employee_id) employees.set(it.employee_id, pick(it, ['employee', 'nickname', 'employee_name'])); });
  const empOptions = Array.from(employees.entries()).map(([id, name]) => ({ id, name }));

  function renderRows() {
    box.innerHTML = '';
    list.forEach((d, idx) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;';

      const sel = document.createElement('select');
      sel.style.cssText = 'padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff;';
      const o0 = document.createElement('option');
      o0.value = '';
      o0.textContent = '选择员工';
      sel.appendChild(o0);
      empOptions.forEach(e => {
        const o = document.createElement('option');
        o.value = e.id;
        o.textContent = e.name;
        sel.appendChild(o);
      });
      sel.value = d.employee_id || '';
      sel.addEventListener('change', () => { d.employee_id = sel.value ? Number(sel.value) : null; });
      row.appendChild(sel);

      const amt = document.createElement('input');
      amt.type = 'number';
      amt.placeholder = KIND_TXT + '金额（VND）';
      amt.style.cssText = 'padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;width:160px;';
      amt.value = d.amount || '';
      amt.addEventListener('input', () => { d.amount = amt.value === '' ? 0 : Number(amt.value); });
      row.appendChild(amt);

      const remark = document.createElement('input');
      remark.type = 'text';
      remark.placeholder = isDed ? '扣除说明（如：违纪）' : '加项说明（如：奖金/补贴）';
      remark.style.cssText = 'padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;flex:1;';
      remark.value = d.remark || '';
      remark.addEventListener('input', () => { d.remark = remark.value; });
      row.appendChild(remark);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-sm';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        list.splice(idx, 1);
        renderRows();
        refreshCommissionWithAdjust();
      });
      row.appendChild(delBtn);

      box.appendChild(row);
    });
  }

  function refreshCommissionWithAdjust() {
    if (lastCommission) {
      lastCommission.deductions = lastCommission.deductions || [];
      lastCommission.additions = lastCommission.additions || [];
      runCommission(lastCommission.month, lastCommission.basis, lastCommission.deductions, lastCommission.additions);
    }
  }

  renderRows();
  panel.appendChild(box);

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'margin-top:8px;';
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'btn btn-sm';
  addBtn.textContent = '+ 添加' + KIND_TXT;
  addBtn.addEventListener('click', () => {
    list.push({ employee_id: null, amount: 0, remark: '' });
    renderRows();
  });
  btnRow.appendChild(addBtn);

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'btn btn-sm btn-primary';
  applyBtn.textContent = '应用' + KIND_TXT + '并重新计算';
  applyBtn.style.marginLeft = '8px';
  applyBtn.addEventListener('click', () => {
    const valid = list.filter(d => d.employee_id && d.amount > 0);
    if (valid.length !== list.length) {
      showToast('请填写完整的员工和金额', 'error');
      return;
    }
    refreshCommissionWithAdjust();
  });
  btnRow.appendChild(applyBtn);
  panel.appendChild(btnRow);

  return panel;
}
// 分成结果两张表（实时计算 / 快照查看共用）：口径说明 + 汇总表 + 明细表
function renderCommissionTables(wrap, data, month) {

  // 口径说明（灰色小字）
  if (data.basis) {
    const basis = document.createElement('p');
    basis.style.cssText = 'font-size:12px;color:var(--text-secondary);margin:0 0 12px;';
    basis.textContent = data.basis
      + (data.guild_count_with_revenue !== undefined ? '（本月有收入军团数：' + data.guild_count_with_revenue + '）' : '');
    wrap.appendChild(basis);
  }

  // ---- 汇总表（按 total 降序，后端已排好） ----
  const SUMMARY_COLS = [
    { label: '员工', get: s => {
      const n = pick(s, ['employee', 'nickname', 'employee_name']);
      // 当月离职员工醒目标记（跨月结算防漏，20261026）
      return s.employee_status === '离职' ? n + '【已离职】' : n;
    } },
    { label: '员工编号', get: s => s.emp_no || '' },
    { label: '越南姓名', get: s => s.real_name || '' },
    { label: '聘用类型', get: s => s.employment_type },
    { label: '军团数', get: s => (s.guilds || []).length },
    { label: '军团收入合计', key: 'revenue', money: true },
    { label: '分成金额', key: 'commission', money: true },
    { label: '底薪', key: 'base_salary', money: true },
    { label: '在职天数', get: s => (s.work_days != null && s.month_days ? (s.work_days < s.month_days ? s.work_days + '/' + s.month_days : '整月') : '') },
    { label: '试用/正式天数', get: s => {
      const pd = s.probation_days, fd = s.formal_days;
      if (pd == null || fd == null) return '';  // 旧快照无分段字段
      if (pd > 0 && fd > 0) return '试用' + pd + ' + 正式' + fd;
      if (pd > 0) return '试用' + pd;
      return '';  // 全正式为默认状态，不标注
    } },
    { label: '岗位津贴', key: 'position_allowance', money: true },
    { label: 'GM津贴', key: 'gm_allowance', money: true },
    { label: '活跃天数', key: 'active_days' },
    { label: '日均在线(小时)', key: 'avg_online_hours' },
    { label: '扣除', key: 'deduction', money: true },
    { label: '加项', key: 'addition', money: true },
    { label: '应发合计', key: 'total', money: true },
    { label: '下月期望', get: s => (s.expectations && String(s.expectations).trim()) ? '已录入' : '' },
  ];
  const summary = data.summary || [];

  const sec1 = document.createElement('div');
  sec1.className = 'drawer-section';
  sec1.innerHTML = '<h4>汇总</h4>';
  const bar1 = document.createElement('div');
  bar1.style.cssText = 'display:flex;justify-content:flex-end;margin-bottom:8px;';
  bar1.appendChild(makeCsvBtn('分成汇总_' + month + '.csv', SUMMARY_COLS.map(c => c.label),
    () => summary.map(s => SUMMARY_COLS.map(c => c.get ? c.get(s) : s[c.key]))));
  sec1.appendChild(bar1);
  // 合计行：与 SUMMARY_COLS 对齐
  const sumMoney = key => summary.reduce((n, s) => n + (Number(s[key]) || 0), 0);
  const footer = ['合计（' + summary.length + ' 人）', '', '', '',
    sumMoney('revenue'), sumMoney('commission'), sumMoney('base_salary'), '', '',
    sumMoney('position_allowance'), sumMoney('gm_allowance'), '', '',
    sumMoney('deduction'), sumMoney('addition'), sumMoney('total'), ''];
  sec1.appendChild(buildCommTable(SUMMARY_COLS, summary, {
    onRow: s => openEmployeePayments(s.employee_id, pick(s, ['employee', 'nickname', 'employee_name'])),
    footer,
  }));
  wrap.appendChild(sec1);

  // ---- 明细表 ----
  const ITEM_COLS = [
    { label: '员工', get: it => pick(it, ['employee', 'nickname', 'employee_name']) },
    { label: '员工编号', get: it => it.emp_no || '' },
    { label: '越南姓名', get: it => it.real_name || '' },
    { label: '员工状态', get: it => pick(it, ['employee_status', 'status']) },
    { label: '军团', get: it => pick(it, ['guild', 'guild_name']) },
    { label: '军团ID', key: 'guild_game_id' },
    { label: '服务器', key: 'server' },
    { label: '运营类型', key: 'operation_type' },
    { label: '当月收入', key: 'revenue', money: true },
    { label: '分成比例', key: 'commission_rate' },
    { label: '分成金额', key: 'commission', money: true },
    { label: '应发合计', key: 'total', money: true },
  ];
  const items = data.items || [];

  const sec2 = document.createElement('div');
  sec2.className = 'drawer-section';
  sec2.innerHTML = '<h4>明细</h4>';
  const bar2 = document.createElement('div');
  bar2.style.cssText = 'display:flex;justify-content:flex-end;margin-bottom:8px;';
  bar2.appendChild(makeCsvBtn('分成明细_' + month + '.csv', ITEM_COLS.map(c => c.label),
    () => items.map(it => ITEM_COLS.map(c => c.get ? c.get(it) : it[c.key]))));
  sec2.appendChild(bar2);
  sec2.appendChild(buildCommTable(ITEM_COLS, items));
  wrap.appendChild(sec2);
}

// 分成表格：金额列右对齐 + 千分位，非金额列原样输出
// opts.onRow(row): 行点击回调；opts.footer: 合计行（数组，与 cols 对齐，money 列给数值）
function buildCommTable(cols, rows, opts) {
  opts = opts || {};
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  cols.forEach(c => {
    const th = document.createElement('th');
    th.textContent = c.label;
    if (c.money) th.style.textAlign = 'right';
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.className = 'empty-cell';
    td.colSpan = cols.length;
    td.textContent = '暂无数据';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  rows.forEach(row => {
    const tr = document.createElement('tr');
    if (opts.onRow) {
      tr.style.cursor = 'pointer';
      tr.title = '点击查看收款账户';
      tr.addEventListener('click', () => opts.onRow(row));
    }
    cols.forEach(c => {
      const raw = c.get ? c.get(row) : row[c.key];
      const td = document.createElement('td');
      if (c.money) {
        td.style.textAlign = 'right';
        td.textContent = fmtMoney(raw);
      } else {
        td.textContent = (raw === null || raw === undefined) ? '' : String(raw);
      }
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  if (opts.footer && rows.length) {
    const tr = document.createElement('tr');
    tr.style.cssText = 'font-weight:600;border-top:2px solid var(--border);background:#f9fafb;';
    cols.forEach((c, i) => {
      const td = document.createElement('td');
      const v = opts.footer[i];
      if (c.money) {
        td.style.textAlign = 'right';
        td.textContent = fmtMoney(v);
      } else {
        td.textContent = (v === null || v === undefined) ? '' : String(v);
      }
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

// 汇总行点击 → 该员工收款账户抽屉（多个账户取最近更新的一一展示第一个，弹提示；无账户弹提示）
async function openEmployeePayments(employeeId, employeeName) {
  if (!employeeId && employeeName) {
    // 旧快照兼底：summary 无 employee_id，按昵称反查（label 格式：昵称（岗位·状态））
    try {
      const emps = await loadOptions('employees');
      const hits = (emps || []).filter(o => String(o.label).split('（')[0] === employeeName);
      if (hits.length === 1) employeeId = hits[0].id;
      else if (hits.length > 1) {
        showToast('存在多个同名员工，无法唯一匹配', 'error');
        return;
      }
    } catch (e) { /* 反查失败走下方提示 */ }
  }
  if (!employeeId) {
    showToast('该快照无员工关联信息，无法查看收款账户', 'error');
    return;
  }
  let data;
  try {
    data = await api('payment_accounts?' + new URLSearchParams({ page: 1, page_size: 50, employee_id: employeeId }).toString());
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }
  const list = data.items || [];
  if (!list.length) {
    showToast('该员工暂无收款账户', 'error');
    return;
  }
  if (list.length > 1) showToast('该员工有 ' + list.length + ' 个收款账户，显示第一个', 'success');
  openPaymentDrawer(list[0]);
}

/* ---------- 发放快照 ---------- */

async function loadSnapshots() {
  let data;
  try {
    data = await api('commission_snapshots?' + new URLSearchParams({ page: 1, page_size: 100 }).toString());
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  const wrap = $('#snapshotsTableWrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  const table = document.createElement('table');
  table.className = 'data-table';
  table.innerHTML = '<thead><tr><th>月份</th><th>口径</th><th>备注</th><th>保存人</th><th>保存时间</th><th>操作</th></tr></thead>';
  const tbody = document.createElement('tbody');

  if (!data.items || !data.items.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">暂无发放记录</td></tr>';
  }

  (data.items || []).forEach(item => {
    const tr = document.createElement('tr');
    [item.month, BASIS_SHORT[item.basis] || '口径A', item.remark, item.created_by, item.created_at].forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      td.title = td.textContent;
      tr.appendChild(td);
    });

    const tdOp = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const viewBtn = document.createElement('button');
    viewBtn.className = 'btn btn-sm btn-primary';
    viewBtn.textContent = '查看';
    viewBtn.addEventListener('click', () => {
      viewSnapshot(item);
      const rw = $('#commissionResultWrap');
      if (rw) rw.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    actions.appendChild(viewBtn);

    const zipBtn = document.createElement('button');
    zipBtn.className = 'btn btn-sm btn-primary';
    zipBtn.textContent = '工资单 ZIP';
    zipBtn.addEventListener('click', () => {
      downloadFile('api/commission/snapshot/' + item.id + '/payroll.zip', 'payroll-' + (item.month || '') + '.zip', '正在生成工资单压缩包，请稍候...');
    });
    actions.appendChild(zipBtn);

    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-sm btn-write';
    editBtn.textContent = '编辑备注与期望';
    editBtn.addEventListener('click', () => openSnapshotRemarkModal({ mode: 'edit', item }));
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger btn-write';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      if (!confirm('确认删除「' + (item.month || '') + (item.remark ? ' ' + item.remark : '') + '」的发放记录吗？此操作不可恢复。')) return;
      try {
        await api('commission_snapshots/' + item.id, { method: 'DELETE' });
        showToast('已删除', 'success');
        loadSnapshots();
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    });
    actions.appendChild(delBtn);

    tdOp.appendChild(actions);
    tr.appendChild(tdOp);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
}

// 快照查看：渲染冻结的 summary/items，结构与实时计算一致
function viewSnapshot(snap) {
  const wrap = $('#commissionResultWrap');
  if (!wrap) return;
  let summary = [], items = [];
  try { summary = JSON.parse(snap.summary_json || '[]'); } catch (e) { /* 忽略 */ }
  try { items = JSON.parse(snap.items_json || '[]'); } catch (e) { /* 忽略 */ }

  wrap.innerHTML = '';

  // 顶部标注 + 关闭按钮
  const topBar = document.createElement('div');
  topBar.className = 'filter-bar';
  const info = document.createElement('span');
  info.style.cssText = 'font-size:13px;font-weight:600;';
  info.textContent = '快照：' + (snap.month || '') + '（保存于 ' + (snap.created_at || '') + '）'
    + ' · ' + (BASIS_SHORT[snap.basis] || '口径A')
    + (snap.remark ? ' — ' + snap.remark : '');
  topBar.appendChild(info);
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  topBar.appendChild(spacer);
  const pdfSelect = document.createElement('select');
  pdfSelect.className = 'btn btn-sm';
  pdfSelect.style.marginRight = '4px';
  pdfSelect.style.padding = '4px 8px';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = '下载工资单：全部';
  pdfSelect.appendChild(allOpt);
  (summary || []).forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.employee_id;
    opt.textContent = '下载：' + (s.employee || s.nickname || s.employee_name || ('#' + s.employee_id));
    pdfSelect.appendChild(opt);
  });
  topBar.appendChild(pdfSelect);

  const pdfBtn = document.createElement('button');
  pdfBtn.className = 'btn btn-sm btn-primary';
  pdfBtn.textContent = '下载 PDF';
  pdfBtn.style.marginRight = '8px';
  pdfBtn.addEventListener('click', () => {
    const eid = pdfSelect.value;
    const selected = eid ? summary.find(s => String(s.employee_id) === eid) : null;
    const nickname = selected ? safeFilename(pick(selected, ['employee', 'nickname', 'employee_name']) || ('#' + eid)) : '';
    const url = 'api/commission/snapshot/' + snap.id + '/payroll.pdf' + (eid ? '?employee_id=' + encodeURIComponent(eid) : '');
    const filename = 'payroll-' + (snap.month || '') + (nickname ? '-' + nickname : '') + '.pdf';
    downloadFile(url, filename, '正在生成工资单 PDF，请稍候...');
  });
  topBar.appendChild(pdfBtn);

  const zipBtn = document.createElement('button');
  zipBtn.className = 'btn btn-sm';
  zipBtn.textContent = '下载全部 ZIP';
  zipBtn.style.marginRight = '8px';
  zipBtn.addEventListener('click', () => {
    downloadFile('api/commission/snapshot/' + snap.id + '/payroll.zip', 'payroll-' + (snap.month || '') + '.zip', '正在生成工资单压缩包，请稍候...');
  });
  topBar.appendChild(zipBtn);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn btn-sm';
  closeBtn.textContent = '关闭';
  closeBtn.addEventListener('click', () => {
    if (lastCommission) {
      renderLiveCommission(wrap, lastCommission.month, lastCommission.data,
        lastCommission.guild_ids.length, lastCommission.gm_ids.length, lastCommission.basis,
        (lastCommission.leader_ids || []).length);
    } else {
      wrap.innerHTML = '';
    }
  });
  topBar.appendChild(closeBtn);
  wrap.appendChild(topBar);

  renderCommissionTables(wrap, {
    summary,
    items,
    basis: BASIS_DESC[snap.basis] || '本表为保存时冻结的快照数据，非实时计算结果。',
  }, snap.month || '');
}

/* ---------- 快照备注弹窗（保存 / 编辑备注共用） ---------- */

let snapRemarkCtx = null; // { mode: 'save'|'edit', month, item }

function collectEmployeeExpectations() {
  const wrap = $('#snapEmpExpectationsWrap');
  if (!wrap) return {};
  const result = {};
  wrap.querySelectorAll('[data-emp-expect]').forEach(el => {
    const eid = el.dataset.empExpect;
    if (eid) result[eid] = el.value.trim();
  });
  return result;
}

function renderEmployeeExpectations(ctx) {
  const wrap = $('#snapEmpExpectationsWrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  let employees = [];
  let existing = {};
  if (ctx.mode === 'save' && lastCommission && lastCommission.data && lastCommission.data.summary) {
    employees = lastCommission.data.summary;
  } else if (ctx.mode === 'edit' && ctx.item) {
    try {
      const summary = JSON.parse(ctx.item.summary_json || '[]');
      employees = summary;
      existing = JSON.parse(ctx.item.employee_expectations || '{}');
    } catch (e) { /* 忽略 */ }
  }
  if (!employees.length) {
    wrap.innerHTML = '<p style="color:#6b7280;font-size:12px;">无员工数据，无法录入期望</p>';
    return;
  }
  employees.forEach(emp => {
    const eid = String(emp.employee_id);
    const name = pick(emp, ['employee', 'nickname', 'employee_name']) || ('#' + eid);
    const label = document.createElement('label');
    label.className = 'field';
    label.style.marginBottom = '6px';
    label.innerHTML = '<span>' + esc(name) + '</span>';
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.dataset.empExpect = eid;
    ta.placeholder = '录入该员工下月工作期望（中越双语），留空则不显示';
    ta.value = existing[eid] || emp.expectations || '';
    label.appendChild(ta);
    wrap.appendChild(label);
  });
}

function openSnapshotRemarkModal(ctx) {
  snapRemarkCtx = ctx;
  $('#snapshotRemarkTitle').textContent = ctx.mode === 'save' ? '保存为发放记录' : '编辑备注与期望';
  $('#snapRemark').value = ctx.mode === 'save' ? (ctx.month + ' 发放') : (ctx.item.remark || '');
  renderEmployeeExpectations(ctx);
  openModal('snapshotRemarkModal');
}

$('#snapRemarkSaveBtn').addEventListener('click', async () => {
  if (!snapRemarkCtx) return;
  const remark = $('#snapRemark').value.trim();
  const employee_expectations = collectEmployeeExpectations();
  const isSave = snapRemarkCtx.mode === 'save';
  try {
    if (isSave) {
      // 与最近一次计算保持一致的勾选范围
      const payload = { month: snapRemarkCtx.month, remark, employee_expectations };
      if (lastCommission && lastCommission.guild_ids) payload.guild_ids = lastCommission.guild_ids;
      if (lastCommission && lastCommission.gm_ids) payload.gm_ids = lastCommission.gm_ids;
      if (lastCommission && lastCommission.leader_ids) payload.leader_ids = lastCommission.leader_ids;
      if (lastCommission && lastCommission.basis) payload.basis = lastCommission.basis;
      if (lastCommission && lastCommission.deductions) payload.deductions = lastCommission.deductions;
      if (lastCommission && lastCommission.additions) payload.additions = lastCommission.additions;
      try {
        await api('commission/save', { method: 'POST', json: payload });
      } catch (saveErr) {
        const d = (saveErr && saveErr.data) || {};
        if (!d.need_confirm || !Array.isArray(d.missing) || !d.missing.length) throw saveErr;
        // 结算防漏：列出未纳入的当月离职员工，确认后可强制保存
        const names = d.missing.map(m => (m.nickname || ('#' + m.id)) + '（' + (m.leave_date || '') + ' 离职）').join('\n');
        if (!confirm('⚠️ 本月有离职员工未纳入本次结算：\n' + names + '\n\n这些员工的工资将漏发！\n点「确定」强制保存，「取消」返回勾选后再存。')) {
          throw saveErr;
        }
        payload.confirm_skip = true;
        await api('commission/save', { method: 'POST', json: payload });
      }
    } else {
      await api('commission_snapshots/' + snapRemarkCtx.item.id, { method: 'PUT', json: { remark, employee_expectations: JSON.stringify(employee_expectations) } });
    }
    showToast(isSave ? '已保存发放记录' : '备注已更新', 'success');
    closeModal('snapshotRemarkModal');
    loadSnapshots();
  } catch (err) {
    showToast((isSave ? '保存失败：' : '更新失败：') + err.message, 'error');
  }
});

/* ================= 用户管理（仅 super） ================= */

function renderUsersPage() {
  const main = $('#adminMain');
  main.innerHTML = '';

  const bar = document.createElement('div');
  bar.className = 'filter-bar';
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  bar.appendChild(spacer);
  const addBtn = document.createElement('button');
  addBtn.className = 'btn btn-primary';
  addBtn.textContent = '+ 新增用户';
  addBtn.addEventListener('click', () => openUserModal({ mode: 'create' }));
  bar.appendChild(addBtn);
  main.appendChild(bar);

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.id = 'usersTableWrap';
  main.appendChild(tableWrap);

  loadUsers();
}

async function loadUsers() {
  let data;
  try {
    data = await api('users');
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  const wrap = $('#usersTableWrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  const table = document.createElement('table');
  table.className = 'data-table';
  table.innerHTML = '<thead><tr><th>用户名</th><th>角色</th><th>创建时间</th><th>操作</th></tr></thead>';
  const tbody = document.createElement('tbody');

  if (!data || !data.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">暂无用户</td></tr>';
  }

  (data || []).forEach(u => {
    const tr = document.createElement('tr');
    [u.username, ROLE_LABELS[u.role] || u.role, u.created_at].forEach(v => {
      const td = document.createElement('td');
      td.textContent = (v === null || v === undefined) ? '' : String(v);
      tr.appendChild(td);
    });

    const tdOp = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const roleBtn = document.createElement('button');
    roleBtn.className = 'btn btn-sm';
    roleBtn.textContent = '改角色';
    roleBtn.addEventListener('click', () => openUserModal({ mode: 'role', item: u }));
    actions.appendChild(roleBtn);

    const pwdBtn = document.createElement('button');
    pwdBtn.className = 'btn btn-sm';
    pwdBtn.textContent = '重置密码';
    pwdBtn.addEventListener('click', () => openUserModal({ mode: 'pwd', item: u }));
    actions.appendChild(pwdBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = '删除';
    if (u.username === state.username) {
      delBtn.disabled = true;
      delBtn.title = '不能删除当前登录账号';
    }
    delBtn.addEventListener('click', async () => {
      if (!confirm('确认删除用户「' + u.username + '」吗？此操作不可恢复。')) return;
      try {
        await api('users/' + u.id, { method: 'DELETE' });
        showToast('已删除', 'success');
        loadUsers();
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    });
    actions.appendChild(delBtn);

    tdOp.appendChild(actions);
    tr.appendChild(tdOp);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
}

/* ---------- 用户弹窗（新增 / 改角色 / 重置密码共用） ---------- */

let userCtx = null; // { mode:'create' } | { mode:'role'|'pwd', item }

function openUserModal(ctx) {
  userCtx = ctx;
  const titles = { create: '新增用户', role: '修改角色：', pwd: '重置密码：' };
  $('#userModalTitle').textContent = titles[ctx.mode] + (ctx.item ? ctx.item.username : '');
  $('#userFieldUsername').classList.toggle('hidden', ctx.mode !== 'create');
  $('#userFieldPassword').classList.toggle('hidden', ctx.mode === 'role');
  $('#userFieldRole').classList.toggle('hidden', ctx.mode === 'pwd');
  $('#userUsername').value = '';
  $('#userPassword').value = '';
  $('#userRole').value = ctx.item ? ctx.item.role : 'viewer';
  // 角色权限说明：选择角色时实时展示，供管理员判断
  var roleHint = document.getElementById('userRoleHint');
  if (roleHint) {
    roleHint.textContent = ROLE_HINTS[$('#userRole').value] || '';
    $('#userRole').onchange = function() { roleHint.textContent = ROLE_HINTS[this.value] || ''; };
  }
  openModal('userModal');
}

$('#userModalSaveBtn').addEventListener('click', async () => {
  if (!userCtx) return;
  try {
    if (userCtx.mode === 'create') {
      const username = $('#userUsername').value.trim();
      const password = $('#userPassword').value;
      if (!username) {
        showToast('请填写：用户名', 'error');
        return;
      }
      if (password.length < 6) {
        showToast('密码至少 6 位', 'error');
        return;
      }
      await api('users', { method: 'POST', json: { username, password, role: $('#userRole').value } });
      showToast('已创建', 'success');
    } else if (userCtx.mode === 'role') {
      await api('users/' + userCtx.item.id, { method: 'PUT', json: { role: $('#userRole').value } });
      showToast('角色已更新', 'success');
    } else {
      const password = $('#userPassword').value;
      if (password.length < 6) {
        showToast('密码至少 6 位', 'error');
        return;
      }
      await api('users/' + userCtx.item.id, { method: 'PUT', json: { password } });
      showToast('密码已重置', 'success');
    }
    closeModal('userModal');
    loadUsers();
  } catch (err) {
    showToast('操作失败：' + err.message, 'error');
  }
});

/* ================= 登录 / 入口 / 密码 ================= */

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = $('#loginError');
  errEl.classList.add('hidden');
  try {
    const data = await api('login', {
      method: 'POST',
      json: { username: $('#loginUsername').value.trim(), password: $('#loginPassword').value },
    });
    state.username = data.username;
    state.role = data.role || '';
    $('#loginPassword').value = '';
    enterPortal();
  } catch (err) {
    errEl.textContent = err.message === '登录已失效，请重新登录' ? '用户名或密码错误' : err.message;
    errEl.classList.remove('hidden');
  }
});

async function doLogout() {
  try { await api('logout', { method: 'POST' }); } catch (e) { /* 忽略 */ }
  state.username = null;
  state.role = null;
  document.body.classList.remove('role-viewer');
  document.body.classList.remove('role-operator');
  showView('loginView');
}
$('#portalLogoutBtn').addEventListener('click', doLogout);
$('#adminLogoutBtn').addEventListener('click', doLogout);

function enterPortal() {
  $('#portalUsername').textContent = state.username || '';
  $('#adminUsername').textContent = state.username || '';
  // 顶栏用户名后的角色标签
  ['portalUsername', 'adminUsername'].forEach(id => {
    const b = $('#' + id);
    let tag = b.parentElement.querySelector('.role-tag');
    if (!tag) {
      tag = document.createElement('span');
      tag.className = 'tag role-tag';
      tag.style.marginLeft = '6px';
      b.after(tag);
    }
    tag.textContent = ROLE_LABELS[state.role] || '';
  });
  // viewer 只读模式：隐藏一切写入口
  document.body.classList.toggle('role-viewer', state.role === 'viewer');
  document.body.classList.toggle('role-operator', state.role === 'operator');
  // 用户管理入口仅 super 可见（游戏/直播组各一个）
  ['usersNavBtn'].forEach(id =>
    $('#' + id).classList.toggle('hidden', state.role !== 'super'));
  // operator（场控）/ viewer 均无游戏管理入口需要区分：场控隐藏游戏管理卡片（其模块全在直播组）
  $('#gameModuleCard').classList.toggle('hidden', state.role === 'operator');
  // 员工全景含银行/身份证等敏感人事信息：场控不可见（与 HR_MODULES 白名单一致）
  $('#panoModuleCard').classList.toggle('hidden', state.role === 'operator');
  showView('portalView');
}

function enterModuleGroup(group) {
  // 导航分组：game=游戏模块，live=直播模块，互不混显
  state.moduleGroup = group;
  $$('.sidebar-nav .side-btn').forEach(b => {
    const isUsersBtn = b.id === 'usersNavBtn';
    // 用户管理：分组 + 角色（仅 super）双重条件；group=all 的按钮两个分组都显示
    // hr/operator：仅白名单模块可见；viewer：全部模块但隐藏 用户管理/操作日志
    const _mods = roleModules(state.role);
    const roleBlocked = (_mods && !_mods.includes(b.dataset.module)) || (state.role === 'viewer' && (b.dataset.module === 'logs' || b.id === 'usersNavBtn'));
    const hide = (b.dataset.group !== group && b.dataset.group !== 'all') || (isUsersBtn && state.role !== 'super') || roleBlocked;
    b.classList.toggle('hidden', hide);
  });
  const GROUP_NAMES = { game: '游戏管理', live: '直播管理', staff: '员工中心' };
  const gname = GROUP_NAMES[group] || '游戏管理';
  $('#sidebarBrand').textContent = t(gname);
  document.title = t(gname) + ' - ' + t('员工管理后台');
  showView('adminView');
  if (group === 'live') refreshInboxBadge();
}

$('#gameModuleCard').addEventListener('click', () => {
  enterModuleGroup('game');
  switchModule('employees');
});

$('#liveModuleCard').addEventListener('click', () => {
  enterModuleGroup('live');
  switchModule('live_employees');
});

// 员工全景：第三入口，落入「员工中心」分组侧边栏（含员工全景/员工表单）
$('#panoModuleCard').addEventListener('click', () => {
  enterModuleGroup('staff');
  switchModule('pano');
});

$('#backToPortalBtn').addEventListener('click', () => showView('portalView'));

function openPwdModal() {
  $('#oldPassword').value = '';
  $('#newPassword').value = '';
  $('#newPassword2').value = '';
  $('#pwdError').classList.add('hidden');
  openModal('pwdModal');
}
$('#portalChangePwdBtn').addEventListener('click', openPwdModal);
$('#adminChangePwdBtn').addEventListener('click', openPwdModal);
// 双语切换（中/越南语）：localStorage 记忆，重渲染当前模块
(function(){
  var b = document.getElementById('langToggleBtn');
  if (b) b.addEventListener('click', function(){ setLang(getLang() === 'zh' ? 'vi' : 'zh'); });
  updateLangBtn();
})();

$('#pwdSaveBtn').addEventListener('click', async () => {
  const oldPwd = $('#oldPassword').value;
  const newPwd = $('#newPassword').value;
  const errEl = $('#pwdError');
  errEl.classList.add('hidden');
  if (!oldPwd || !newPwd) {
    errEl.textContent = '请填写完整';
    errEl.classList.remove('hidden');
    return;
  }
  if (newPwd !== $('#newPassword2').value) {
    errEl.textContent = '两次输入的新密码不一致';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    await api('change-password', { method: 'POST', json: { old_password: oldPwd, new_password: newPwd } });
    closeModal('pwdModal');
    showToast('密码已修改', 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// 侧边栏导航


// ---------- 打卡日报 ----------

function escHtml(s) {
  if (s == null) return "";
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

var checkinSettings = null;
var _checkinFilterDate = null;  // 日历筛选日期 YYYY-MM-DD，null=全部
var _checkinCalMonth = null;    // 日历显示的月份 YYYY-MM，null=当前月
var _streamerColors = {};       // 主播自定义颜色 { name: '#hex' }
try {
  var saved = localStorage.getItem('streamerColors');
  if (saved) _streamerColors = JSON.parse(saved);
} catch(e) {}



// Open settings modal
async function openCheckinSettings() {
  // Use cache if available, otherwise fetch from server
  var settings = checkinSettings;
  if (!settings || Object.keys(settings).length === 0) {
    try {
      settings = await api('checkin/settings');
      if (settings) checkinSettings = settings;
    } catch (e) {
      showToast('无法加载设置: ' + e.message, 'error');
      return;
    }
  }
  var html = '<div class="modal-overlay" onclick="closeCheckinSettings()"></div>';
  html += '<div class="modal-content" style="max-width:420px;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:300">';
  html += '<div class="modal-header"><h3>' + t('设置') + '</h3><button type="button" class="modal-close" onclick="closeCheckinSettings()">&times;</button></div>';
  html += '<div class="modal-body">';

  var autoStart = (settings.auto_start_enabled === '1');
  // 推送开关（新键优先，旧键兜底兼容迁移期）
  var pushFeishu = (settings.push_feishu_notify !== undefined) ? (settings.push_feishu_notify === '1') : (settings.push_session_notify === '1');
  var pushDiscord = (settings.push_discord_notify !== undefined) ? (settings.push_discord_notify === '1') : (settings.push_join_notify === '1');
  var excluded = (settings.excluded_users || '');

  html += '<label class="field" style="display:flex;align-items:center;gap:10px;margin-bottom:12px">';
  html += '<span style="flex:1">' + t('自动创建场次') + ' <span style="font-size:11px;color:#999;font-weight:400">' + t('（主播进入专属语音频道后自动创建）') + '</span></span>';
  html += '<label style="position:relative;display:inline-block;width:44px;height:24px;cursor:pointer">';
  html += '<input type="checkbox" id="settingAutoStart" ' + (autoStart ? 'checked' : '') + ' style="opacity:0;width:0;height:0">';
  html += '<span class="toggle-slider"></span></label></label>';

  html += '<div style="border-top:1px solid #ddd;margin:6px 0"></div>';

  html += '<label class="field" style="display:flex;align-items:center;gap:10px;margin-bottom:12px">';
  html += '<span style="flex:1">' + t('飞书推送通知') + ' <span style="font-size:11px;color:#999;font-weight:400">' + t('（开播 / 结束 / 取消）') + '</span></span>';
  html += '<label style="position:relative;display:inline-block;width:44px;height:24px;cursor:pointer">';
  html += '<input type="checkbox" id="settingPushFeishu" ' + (pushFeishu ? 'checked' : '') + ' style="opacity:0;width:0;height:0">';
  html += '<span class="toggle-slider"></span></label></label>';

  html += '<label class="field" style="display:flex;align-items:center;gap:10px;margin-bottom:12px">';
  html += '<span style="flex:1">' + t('Discord 频道通知') + ' <span style="font-size:11px;color:#999;font-weight:400">' + t('（开播 / 结束 / 加入，语音频道聊天区）') + '</span></span>';
  html += '<label style="position:relative;display:inline-block;width:44px;height:24px;cursor:pointer">';
  html += '<input type="checkbox" id="settingPushDiscord" ' + (pushDiscord ? 'checked' : '') + ' style="opacity:0;width:0;height:0">';
  html += '<span class="toggle-slider"></span></label></label>';

  html += '<div style="border-top:1px solid #ddd;margin:6px 0"></div>';



  html += '<div class="field" style="margin-bottom:8px">';
  html += '<div style="font-size:13px;font-weight:600;margin-bottom:2px">' + t('冷却期（分钟）') + '</div>';
  html += '<div style="font-size:10px;color:#999;margin-bottom:4px">' + t('场次结束后，同一语音频道在此时间内不再自动创建新场次（取消场次、不足15分钟短场次不触发）') + '</div>';
  html += '<input id="settingCooldown" type="number" min="1" max="1440" value="' + (settings.auto_create_cooldown_minutes || '60') + '" style="width:80px;padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px">';
  html += '</div>';

  html += '<div class="field" style="text-align:left">';
  html += '<div style="font-size:13px;font-weight:600;margin-bottom:2px">' + t('排除人员') + '</div><div style="font-size:10px;color:#999;margin-bottom:6px">' + t('从缓存列表选择，勾选后不计入语音时长统计、不生成自动打卡，且在签到列表中隐藏') + '</div>';
  html += '<input id="excludeSearchInput" type="text" style="width:100%;padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px;margin-bottom:4px" placeholder="' + t('搜索昵称...') + '" oninput="filterExcludeList(this.value)">';
  html += '<div id="excludeChecklist" style="max-height:150px;overflow-y:auto;border:1px solid #eee;border-radius:4px;margin-bottom:4px;padding:4px"></div>';
  html += '<div id="excludeSelectedTags" style="display:flex;flex-wrap:wrap;gap:3px;margin-top:4px"></div>';
  html += '</div>';
  html += '<div class="modal-footer">';
  html += '<button type="button" class="btn" onclick="closeCheckinSettings()">' + t('取消') + '</button>';
  html += '<button type="button" class="btn btn-primary" onclick="saveCheckinSettings()">' + t('保存') + '</button>';
  html += '</div></div>';

  var overlay = document.createElement('div');
  overlay.id = 'checkinSettingsOverlay';
  overlay.innerHTML = html;
  overlay.style.cssText = 'position:fixed;inset:0;z-index:300';
  document.body.appendChild(overlay);

  // Load cached nicknames for exclude selection
  _loadExcludeChecklist(excluded);
  setTimeout(updateExcludeTags, 500);
}

// 加载排除人员选择列表
async function _loadExcludeChecklist(selectedStr) {
  var container = document.getElementById('excludeChecklist');
  if (!container) return;
  var selected = {};
  if (selectedStr) {
    selectedStr.split(',').forEach(function(s) {
      selected[s.trim()] = true;
    });
  }
  try {
    var data = await api('checkin/user-nicknames');
    if (!data || data.length === 0) {
      container.innerHTML = '<div style="color:#999;font-size:12px;padding:8px;text-align:center">陪玩列表为空，请先在陪玩列表中同步</div>';
      return;
    }
    var cacheNames = {};
    data.forEach(function(u) { cacheNames[u.nickname] = true; });
    container.innerHTML = data.map(function(u) {
      var checked = selected[u.nickname] ? ' checked' : '';
      var uidSuffix = u.user_id && /^\d+$/.test(u.user_id) ? '#' + u.user_id.slice(-6) : '';
      return '<label style="display:flex;align-items:center;gap:4px;padding:2px 4px;cursor:pointer;font-size:12px;border-radius:2px;background:#f5f5f5;width:100%;box-sizing:border-box">' +
        '<input type="checkbox" value="' + escHtml(u.nickname) + '"' + checked + ' style="flex-shrink:0;width:auto;padding:0;margin:0" onchange="updateExcludeTags()">' +
        '<span style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + escHtml(u.nickname) + ' <span style="font-size:10px;color:#999">' + uidSuffix + '</span></span></label>';
    }).join('');
    // Show warning for excluded users not in cache
    var missing = Object.keys(selected).filter(function(n) { return !cacheNames[n]; });
    if (missing.length > 0) {
      container.innerHTML += '<div style="color:#dc2626;font-size:11px;padding:4px;margin-top:4px;border:1px dashed #fca5a5;border-radius:3px;background:#fef2f2">' +
        '以下排除人员不在陪玩列表中，但已保留：<br>' +
        missing.map(function(n) { return '<span style="display:inline-block;padding:0 4px;font-weight:600">' + escHtml(n) + '</span>'; }).join(', ') +
        '</div>';
    }
  } catch(e) {
    container.innerHTML = '<div style="color:#dc2626;font-size:12px;padding:8px">加载失败: ' + e.message + '</div>';
  }
}

// 过滤排除人员列表
function filterExcludeList(query) {
  var q = query.toLowerCase().trim();
  document.querySelectorAll('#excludeChecklist label').forEach(function(label) {
    label.style.display = (!q || label.textContent.toLowerCase().indexOf(q) >= 0) ? '' : 'none';
  });
}


function closeCheckinSettings() {
  var el = document.getElementById('checkinSettingsOverlay');
  if (el) el.remove();
}

async function saveCheckinSettings() {
  // Always reload current DB values first, so we never lose data
  var current = {};
  try {
    current = await api('checkin/settings');
  } catch (e) {
    current = {};
  }

  // Read toggle states from DOM
  var autoStart = document.getElementById('settingAutoStart').checked ? '1' : '0';
  var pushFeishu = document.getElementById('settingPushFeishu').checked ? '1' : '0';
  var pushDiscord = document.getElementById('settingPushDiscord').checked ? '1' : '0';

  // Merge excluded users: DB values + checkbox selections
  var currentExcluded = (current.excluded_users || '');
  var kept = {};
  currentExcluded.split(',').forEach(function(s) {
    var t = s.trim();
    if (t) kept[t] = true;
  });
  document.querySelectorAll('#excludeChecklist input[type=checkbox]').forEach(function(cb) {
    if (cb.checked) {
      kept[cb.value] = true;
    } else {
      delete kept[cb.value];
    }
  });
  var excluded = Object.keys(kept).join(',');

  try {
    await api('checkin/settings', { method: 'POST', json: { key: 'auto_start_enabled', value: autoStart } });
    await api('checkin/settings', { method: 'POST', json: { key: 'push_feishu_notify', value: pushFeishu } });
    await api('checkin/settings', { method: 'POST', json: { key: 'push_discord_notify', value: pushDiscord } });
    await api('checkin/settings', { method: 'POST', json: { key: 'auto_create_cooldown_minutes', value: document.getElementById('settingCooldown').value || '60' } });
    await api('checkin/settings', { method: 'POST', json: { key: 'excluded_users', value: excluded } });
    // 更新缓存 + DB 一致
    checkinSettings = { auto_start_enabled: autoStart, push_feishu_notify: pushFeishu, push_discord_notify: pushDiscord, auto_create_cooldown_minutes: document.getElementById('settingCooldown').value || '60', excluded_users: excluded };
    closeCheckinSettings();
    showToast('设置已保存', 'success');
  } catch (e) {
    showToast('保存失败: ' + e.message, 'error');
  }
}

// Export CSV
function exportCheckinCSV() {
  var data = window._checkinExportData;
  if (!data || data.length === 0) {
    showToast('没有可导出的数据，请先加载场次列表', 'error');
    return;
  }
  var rows = [];
  // Header
  rows.push(['日期', '场次编号', '主播', '昵称', 'ID后6位', '时长(min)', '标签']);
  data.forEach(function(s) {
    if (!s.checkins || s.checkins.length === 0) return;
    s.checkins.forEach(function(c) {
      var uidSuffix = c.user_id && /^\d+$/.test(c.user_id) ? '#' + c.user_id.slice(-6) : '';
      var tag = c.is_streamer ? '主播' : (c.checked_in ? '有效' : '无效');
      // Escape CSV fields
      function esc(v) {
        var s = String(v || '');
        if (s.indexOf(',') >= 0 || s.indexOf('"') >= 0 || s.indexOf('\n') >= 0) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      }
      var dateStr = s.start_time ? s.start_time.split(' ')[0] : '';
      rows.push([
        esc(dateStr),
        esc(s.session_no),
        esc(s.streamer_name),
        esc(c.nickname),
        esc(uidSuffix),
        esc(c.duration),
        esc(tag)
      ]);
    });
  });
  // Generate CSV content
  var csv = rows.map(function(row) { return row.join(','); }).join('\n');
  // Download
  var blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = 'checkin_export_' + new Date().toISOString().slice(0, 10) + '.csv';
  a.click();
  URL.revokeObjectURL(url);
}

// Soft delete a session
async function deleteSession(sessionId, sessionNo, status) {
  if (status === 'active') {
    if (!confirm('确定结束场次 ' + sessionNo + ' 吗？已签到数据保留。')) return;
    if (!confirm('再确认一次：结束场次 ' + sessionNo + ' 后不可撤销。')) return;
  } else {
    if (!confirm('确定删除场次 ' + sessionNo + ' 吗？将不再显示在列表中。')) return;
    if (!confirm('再确认一次：删除场次 ' + sessionNo + ' 不可撤销。')) return;
  }
  try {
    var res = await api('checkin/sessions/' + sessionId, { method: 'DELETE' });
    var ended = res && res.new_status === 'ended';
    showToast('场次 ' + sessionNo + (ended ? ' 已结束' : ' 已删除'), 'success');
    renderCheckinPage();
  } catch (e) {
    showToast('操作失败: ' + e.message, 'error');
  }
}

// Retroactively fix session start time
async function retroSession(sessionNo) {
  if (!confirm('【追溯修正】场次 ' + sessionNo + '\n将根据场次期间首个非滞留成员的语音进入时间修正 start_time。\n注意：仅对 Bot 启动后创建的场次有效，历史场次数据可能不准。\n确定继续吗？')) return;
  try {
    var res = await api('checkin/retro/' + sessionNo, { method: 'POST' });
    if (res.old_start && res.new_start) {
      showToast('场次 ' + sessionNo + ' start_time 已从 ' + res.old_start + ' 修正为 ' + res.new_start, 'success');
      renderCheckinPage();
    } else {
      showToast(res.error || '追溯失败', 'error');
    }
  } catch (e) {
    showToast('追溯失败: ' + e.message, 'error');
  }
}// 场次卡片：无效人员（场次签到 0%）折叠区展开/收起切换
function toggleInvalidTags(sessionId, el) {
  var box = document.getElementById('invTags' + sessionId);
  if (!box) return;
  var open = box.style.display !== 'none';
  box.style.display = open ? 'none' : 'flex';
  if (el) el.innerHTML = t('无效') + ' ' + box.childElementCount + ' ' + t('人') + ' <i class="fas fa-caret-' + (open ? 'down' : 'up') + '" style="font-size:9px"></i>';
  // 瀑布流重排：展开/收起改变卡片高度，必须重新定位（否则被 overflow:hidden 裁剪看不到）
  var card = box.closest('.streamer-card');
  var grid = card && card.closest('.masonry-grid');
  if (grid) layoutMasonryGrid(grid);
}

// Open checkin manager modal for a session
async function openCheckinManager(sessionId, sessionNo, checkins) {
  window._mgrSessionId = sessionId;
  window._mgrSessionNo = sessionNo;
  if (!checkins && window._checkinData) checkins = window._checkinData[sessionId] || [];
  var html = '<div class="modal-overlay" onclick="closeCheckinManager()"></div>';
  html += '<div class="modal-content" style="max-width:500px;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:300">';
  html += '<div class="modal-header"><h3>' + t('签到管理') + ' - ' + escHtml(sessionNo) + '</h3><button type="button" class="modal-close" onclick="closeCheckinManager()">&times;</button></div>';
  html += '<div class="modal-body">';

  // Existing checkins
  html += '<div style="margin-bottom:16px">';
  html += '<div style="font-weight:600;font-size:14px;margin-bottom:8px">' + t('现有签到记录') + ' (' + checkins.length + ')</div>';
  if (checkins.length === 0) {
    html += '<div style="color:#999;font-size:13px;padding:8px">' + t('暂无签到记录') + '</div>';
  } else {
    html += '<div style="max-height:200px;overflow-y:auto">';
    checkins.forEach(function(c) {
      var methodEmoji = { slash: '💬', button: '🔘', voice: '🎤', manual: '✏️' };
      var emoji = methodEmoji[c.method] || '❓';
      var isStr = c.is_streamer;
      var meta = window._sessionMeta && window._sessionMeta[sessionId] || {};
      var sessionDur = meta.duration_minutes || 0;
      var ratio = sessionDur > 0 && c.duration ? Math.round((c.duration / sessionDur) * 100) : 0;
      var tier = ratio >= 87.5 ? 100 : (ratio >= 62.5 ? 75 : (ratio >= 37.5 ? 50 : (ratio >= 12.5 ? 25 : 0)));
      var below = !c.checked_in && (!c.duration || c.duration < 60);
      var isInvalid = !isStr && tier === 0;
      var rowBg = isStr ? ';background:#fef3c7' : (isInvalid ? ';background:#f3f4f6' : (below ? ';background:#fef2f2' : ''));
      html += '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 8px;border-bottom:1px solid #f0f0f0;font-size:13px' + rowBg + '">';
      var _uid2 = c.user_id && /^\d+$/.test(c.user_id) ? '#' + c.user_id.slice(-6) : '';
      var rowStyle = isStr ? 'color:#92400e' : (isInvalid ? 'color:#9ca3af' : (below ? 'color:#dc2626' : ''));
      html += '<span style="' + rowStyle + '">';
      if (isStr) { html += '<i class="fas fa-star" style="font-size:10px;margin-right:3px;color:#d97706"></i> '; }
      else if (isInvalid) { html += '<i class="fas fa-minus-circle" style="font-size:10px;margin-right:3px;color:#9ca3af"></i> '; }
      else if (below) { html += '<i class="fas fa-exclamation-triangle" style="font-size:10px;margin-right:3px;color:#dc2626"></i> '; }
      var tierColors = { 100:'#16a34a', 75:'#2563eb', 50:'#ca8a04', 25:'#dc2626', 0:'#6b7280' };
      var tierBgs = { 100:'#dcfce7', 75:'#dbeafe', 50:'#fef08a', 25:'#fee2e2', 0:'#f3f4f6' };
      var tierColor = tierColors[tier] || '#999';
      var tierBg = tierBgs[tier] || '#f5f5f5';
      html += emoji + ' ' + escHtml(c.nickname) + ' <span style="font-size:10px;color:#999">' + _uid2 + '</span> ' + (c.duration ? c.duration + 'min' : '-') +
        ' <span style="font-size:10px;font-weight:600;color:' + tierColor + ';background:' + tierBg + ';padding:0 5px;border-radius:3px;display:inline-block">' + tier + '%</span></span>';
      if (c.checked_in && c.id) {
        html += '<button class="btn btn-sm" style="font-size:11px;padding:1px 6px;color:#991b1b;background:#fee2e2;border-color:#fecaca" onclick="deleteSessionCheckin(' + sessionId + ',' + c.id + ',\'' + escHtml(c.nickname) + '\')" title="删除"><i class="fas fa-trash-alt"></i></button>';
      } else if (isInvalid) {
        html += '<span style="font-size:11px;color:#9ca3af">无效</span>';
      } else {
        html += '<span style="font-size:11px;color:#dc2626">未达标</span>';
      }
      html += '</div>';
    });
    html += '</div>';
  }
  html += '</div>';

  // 语音参与者（实算时长，可标记达标修复 bot 宕机/重启导致的时长失真）
  html += '<div style="margin-bottom:16px">';
  html += '<div style="font-weight:600;font-size:14px;margin-bottom:4px">在场人员（实算时长）</div>';
  html += '<div style="font-size:10px;color:#999;margin-bottom:6px">按进出语音频道的记录，实算每个人在本场的在场分钟数（与上方签到记录相互独立）。若时长因 bot 宕机/重启偏短，可「标记达标」补记一条达标签到，不修改实际时长。排除人员置灰展示，不可标记。</div>';
  html += '<div id="participantsList" style="max-height:180px;overflow-y:auto"><div style="color:#999;font-size:12px;padding:8px">加载中…</div></div>';
  html += '</div>';

  // Add new checkins - selection from cache
  html += '<div style="margin-bottom:8px">';
  html += '<div style="font-weight:600;font-size:14px;margin-bottom:6px">补签 <span style="font-size:10px;color:#999;font-weight:400">从缓存列表选择，或手动输入</span></div>';
  html += '<input id="cacheSearchInput" type="text" style="width:100%;padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px;margin-bottom:4px" placeholder="搜索昵称..." oninput="filterCacheList(this.value)">';
  html += '<div id="cacheChecklist" style="max-height:150px;overflow-y:auto;border:1px solid #eee;border-radius:4px;margin-bottom:6px;padding:4px"></div>';
  html += '<div id="cacheSelectedTags" style="display:flex;flex-wrap:wrap;gap:3px;margin-bottom:4px"></div>';
  html += '<div style="display:flex;gap:4px;align-items:center">';
  html += '<input id="manualNicknameInput" type="text" style="flex:1;padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px" placeholder="手动输入昵称（不在缓存中的）">';
  html += '<button class="btn btn-sm" style="padding:3px 8px;font-size:11px" onclick="addManualNickname()">添加</button>';
  html += '</div>';
  html += '<div id="pendingNicknames" style="display:flex;flex-wrap:wrap;gap:3px;margin-top:6px"></div>';
  html += '</div>';
  html += '<div style="font-size:11px;color:#999;margin-bottom:8px">补签时间为当前时间，方式标记为 manual。已签到的昵称会自动跳过。</div>';

  html += '</div>';
  html += '<div class="modal-footer">';
  html += '<button type="button" class="btn" onclick="closeCheckinManager()">取消</button>';
  html += '<button type="button" class="btn btn-primary" onclick="batchAddCheckins(' + sessionId + ')">保存补签 (<span id="selectedCount">0</span>)</button>';
  html += '</div></div>';

  var overlay = document.createElement('div');
  overlay.id = 'checkinManagerOverlay';
  overlay.innerHTML = html;
  overlay.style.cssText = 'position:fixed;inset:0;z-index:300';
  document.body.appendChild(overlay);

  // Load cached nicknames and render checklist
  _loadCacheChecklist();
  setTimeout(updateCacheTags, 500);
  _loadSessionParticipants(sessionId);
}

// 加载语音参与者（实算时长）列表
async function _loadSessionParticipants(sessionId) {
  var container = document.getElementById('participantsList');
  if (!container) return;
  try {
    // 注意：api() 已解包返回 body.data 本身，勿再取 .data
    var list = (await api('checkin/sessions/' + sessionId + '/participants')) || [];
    var excludedUsers = [];
    if (checkinSettings && checkinSettings.excluded_users) {
      excludedUsers = checkinSettings.excluded_users.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
    }
    var html = '';
    list.forEach(function(p) {
      // 排除人员置灰展示（不给标记按钮），不再整条隐藏，避免审计时误会为无记录
      var isExcluded = excludedUsers.indexOf(p.nickname) >= 0;
      var uidSuffix = p.user_id && /^\d+$/.test(p.user_id) ? '#' + p.user_id.slice(-6) : '';
      var nickAttr = String(p.nickname).replace(/'/g, "\\'");
      var grayStyle = isExcluded ? ';color:#9ca3af' : '';
      html += '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 8px;border-bottom:1px solid #f0f0f0;font-size:13px' + grayStyle + '">';
      html += '<span>';
      if (p.is_streamer) html += '<i class="fas fa-star" style="font-size:10px;margin-right:3px;color:#d97706"></i> ';
      html += escHtml(p.nickname) + ' <span style="font-size:10px;color:#999">' + uidSuffix + '</span> ';
      html += '<span style="font-size:11px;color:' + (isExcluded ? '#9ca3af' : '#666') + '">' + p.minutes + 'min</span>';
      html += '</span>';
      if (p.is_streamer) {
        html += '<span style="font-size:11px;color:#92400e">' + t('主播') + '</span>';
      } else if (isExcluded) {
        html += '<span style="font-size:11px;color:#9ca3af">' + t('已排除') + '</span>';
      } else if (p.checked_in) {
        html += '<span style="font-size:11px;color:#16a34a"><i class="fas fa-check" style="font-size:10px"></i> ' + t('已达标') + '</span>';
      } else {
        html += '<button class="btn btn-sm btn-write" style="font-size:11px;padding:1px 8px;color:#166534;background:#dcfce7;border-color:#bbf7d0" onclick="markQualified(' + sessionId + ',\'' + p.user_id + '\',\'' + nickAttr + '\')" title="' + t('标记达标') + '"><i class="fas fa-check"></i> ' + t('标记达标') + '</button>';
      }
      html += '</div>';
    });
    container.innerHTML = html || '<div style="color:#999;font-size:12px;padding:8px">无语音参与记录</div>';
  } catch(e) {
    container.innerHTML = '<div style="color:#dc2626;font-size:12px;padding:8px">加载失败: ' + e.message + '</div>';
  }
}

// 手动标记达标：生成 manual 签到记录（修复时长失真，幂等）
async function markQualified(sessionId, userId, nickname) {
  if (!confirm('将 ' + nickname + ' 标记为达标？\n\n将生成一条 manual 签到记录（不修改实际时长），用于修复 bot 宕机/重启导致的时长失真。')) return;
  try {
    await api('checkin/sessions/' + sessionId + '/mark-qualified', { method: 'POST', json: { user_id: userId } });
    showToast('已标记达标: ' + nickname, 'success');
    closeCheckinManager();
    if (typeof renderCheckinPage === 'function') { await renderCheckinPage(); }
    openCheckinManager(sessionId, window._mgrSessionNo);
  } catch (e) {
    showToast('标记失败: ' + e.message, 'error');
  }
}

// 加载昵称缓存列表到复选框
async function _loadCacheChecklist() {
  var container = document.getElementById('cacheChecklist');
  if (!container) return;
  try {
    var data = await api('checkin/user-nicknames');
    if (!data || data.length === 0) {
      container.innerHTML = '<div style="color:#999;font-size:12px;padding:8px;text-align:center">缓存为空，<button class="btn btn-sm" style="font-size:11px;padding:1px 6px;margin-left:4px" onclick="syncNicknamesFromCache()"><i class="fas fa-sync"></i> 同步昵称</button></div>';
      return;
    }
    container.innerHTML = data.map(function(u) {
      var uidSuffix = u.user_id && /^\d+$/.test(u.user_id) ? '#' + u.user_id.slice(-6) : '';
      return '<label style="display:flex;align-items:center;gap:4px;padding:2px 4px;cursor:pointer;font-size:12px;border-radius:2px;width:100%;box-sizing:border-box" class="cache-list-item">' +
        '<input type="checkbox" value="' + escHtml(u.nickname) + '" onchange="updateSelectedCount();updateCacheTags()" style="flex-shrink:0;width:auto;padding:0;margin:0">' +
        '<span style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + escHtml(u.nickname) + ' <span style="font-size:10px;color:#999">' + uidSuffix + '</span></span></label>';
    }).join('');
    updateSelectedCount();
  } catch(e) {
    container.innerHTML = '<div style="color:#dc2626;font-size:12px;padding:8px">加载失败: ' + e.message + '</div>';
  }
}

// 过滤缓存列表
function filterCacheList(query) {
  var q = query.toLowerCase().trim();
  document.querySelectorAll('#cacheChecklist label').forEach(function(label) {
    label.style.display = (!q || label.textContent.toLowerCase().indexOf(q) >= 0) ? '' : 'none';
  });
}

// 添加手动输入的昵称
function addManualNickname() {
  var input = document.getElementById('manualNicknameInput');
  if (!input) return;
  var nick = input.value.trim();
  if (!nick) { showToast('请输入昵称', 'error'); return; }
  // Check if already in pending
  var existing = document.querySelectorAll('#pendingNicknames .pending-tag');
  for (var i = 0; i < existing.length; i++) {
    if (existing[i].getAttribute('data-nickname') === nick) {
      showToast('已在列表中', 'info');
      input.value = '';
      return;
    }
  }
  var container = document.getElementById('pendingNicknames');
  var tag = document.createElement('span');
  tag.className = 'pending-tag';
  tag.setAttribute('data-nickname', nick);
  tag.style.cssText = 'display:inline-flex;align-items:center;gap:2px;padding:1px 6px;font-size:11px;background:#e0e7ff;color:#3730a3;border-radius:3px';
  tag.innerHTML = escHtml(nick) + ' <span style="cursor:pointer;font-size:10px;margin-left:2px" onclick="this.parentElement.remove();updateSelectedCount()">&times;</span>';
  container.appendChild(tag);
  input.value = '';
  updateSelectedCount();
}

// 更新选中计数
// 更新排除人员标签显示
function updateExcludeTags() {
  var container = document.getElementById('excludeSelectedTags');
  if (!container) return;
  var names = [];
  document.querySelectorAll('#excludeChecklist input[type=checkbox]:checked').forEach(function(cb) {
    names.push(cb.value);
  });
  if (names.length === 0) { container.innerHTML = ''; return; }
  container.innerHTML = names.map(function(n) {
    return '<span style="display:inline-flex;align-items:center;gap:2px;padding:1px 6px;font-size:11px;background:#fef3c7;color:#92400e;border-radius:3px">' + escHtml(n) + '</span>';
  }).join('');
}

// 更新补签缓存列表标签显示
function updateCacheTags() {
  var container = document.getElementById('cacheSelectedTags');
  if (!container) return;
  var names = [];
  document.querySelectorAll('#cacheChecklist input[type=checkbox]:checked').forEach(function(cb) {
    names.push(cb.value);
  });
  if (names.length === 0) { container.innerHTML = ''; return; }
  container.innerHTML = names.map(function(n) {
    return '<span style="display:inline-flex;align-items:center;gap:2px;padding:1px 6px;font-size:11px;background:#dbeafe;color:#1e40af;border-radius:3px">' + escHtml(n) + '</span>';
  }).join('');
}


function updateSelectedCount() {
  var count = 0;
  document.querySelectorAll('#cacheChecklist input[type=checkbox]:checked').forEach(function() { count++; });
  count += document.querySelectorAll('#pendingNicknames .pending-tag').length;
  var el = document.getElementById('selectedCount');
  if (el) el.textContent = count;
}


function closeCheckinManager() {
  var el = document.getElementById('checkinManagerOverlay');
  if (el) el.remove();
  renderCheckinPage();
}

async function batchAddCheckins(sessionId) {
  var nicknames = [];
  // Collect from checklist checkboxes
  document.querySelectorAll('#cacheChecklist input[type=checkbox]:checked').forEach(function(cb) {
    nicknames.push(cb.value);
  });
  // Collect from pending tags
  document.querySelectorAll('#pendingNicknames .pending-tag').forEach(function(el) {
    nicknames.push(el.getAttribute('data-nickname'));
  });
  // Deduplicate
  nicknames = nicknames.filter(function(n, i) { return nicknames.indexOf(n) === i; });
  if (nicknames.length === 0) { showToast('请选择或输入要补签的昵称', 'error'); return; }
  try {
    var result = await api('checkin/sessions/' + sessionId + '/checkins', {
      method: 'POST',
      json: { nicknames: nicknames }
    });
    var data = result.data || {};
    var added = data.added || [];
    var skipped = data.skipped || [];
    var msg = '补签成功: ' + added.length + ' 人';
    if (skipped.length > 0) msg += '，跳过(已存在): ' + skipped.join(', ');
    showToast(msg, 'success');
    closeCheckinManager();
  } catch (e) {
    showToast('补签失败: ' + e.message, 'error');
  }
}

async function deleteSessionCheckin(sessionId, checkinId, nickname) {
  if (!confirm('确定删除 ' + nickname + ' 的签到记录吗？')) return;
  try {
    await api('checkin/sessions/' + sessionId + '/checkins/' + checkinId, { method: 'DELETE' });
    showToast('已删除 ' + nickname + ' 的签到', 'success');
    // Reopen the modal to refresh
    closeCheckinManager();
  } catch (e) {
    showToast('删除失败: ' + e.message, 'error');
  }
}


// 同步 Discord 昵称到本地缓存
async function syncNicknames() {
    if (!confirm('确定从 Discord 同步所有成员昵称到本地缓存？\n\n首次同步可能需要 1-2 分钟。')) return;
    var btn = document.querySelector('button[onclick="syncNicknamesFromCache()"]');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 同步中...'; }
    try {
        var res = await api('checkin/sync-nicknames');
        if (res && res.synced !== undefined) {
            alert('同步完成！\n已更新 ' + (res.synced || 0) + ' 条昵称记录');
        } else {
            alert('同步失败: ' + (res && res.error || '未知错误'));
        }
    } catch(e) {
        alert('请求失败: ' + e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-sync"></i> 同步昵称'; }
    }
}


// 显示本地昵称缓存列表
async function openNicknameCache() {
    var data;
    try {
        data = await api('checkin/user-nicknames');
    } catch(e) {
        showToast('获取缓存列表失败: ' + e.message, 'error');
        return;
    }
    if (!data || data.length === 0) {
        closeNicknameCache();
        syncNicknames();
        return;
    }
    var html = '<div class="modal-overlay" onclick="closeNicknameCache()"></div>';
    html += '<div class="modal-content" style="max-width:500px;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:300">';
    html += '<div class="modal-header"><h3>陪玩列表 (' + data.length + ')</h3><div style="display:flex;gap:4px;align-items:center"><button class="btn btn-sm" style="font-size:11px;padding:1px 6px" onclick="syncNicknamesFromCache()"><i class="fas fa-sync"></i> 同步</button><button type="button" class="modal-close" onclick="closeNicknameCache()">&times;</button></div></div>';
    html += '<div class="modal-body">';
    html += '<div style="max-height:400px;overflow-y:auto">';
    data.forEach(function(u) {
        var uidSuffix = u.user_id && /^\d+$/.test(u.user_id) ? '#' + u.user_id.slice(-6) : '';
        html += '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 8px;border-bottom:1px solid #f0f0f0;font-size:13px">';
        html += '<span><i class="fas fa-user"></i> ' + escHtml(u.nickname) + ' <span style="font-size:10px;color:#999">' + uidSuffix + '</span></span>';
        html += '<span style="font-size:10px;color:#999">' + (u.updated_at || '') + '</span>';
        html += '</div>';
    });
    html += '</div></div></div></div>';

    var overlay = document.createElement('div');
    overlay.id = 'nicknameCacheOverlay';
    overlay.innerHTML = html;
    overlay.style.cssText = 'position:fixed;inset:0;z-index:300';
    document.body.appendChild(overlay);
}

// 从缓存弹窗内同步昵称，完成后刷新列表
async function syncNicknamesFromCache() {
    var btn = event && event.target && event.target.closest ? event.target.closest('button') : null;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 同步中...'; }
    try {
        var res = await api('checkin/sync-nicknames');
        if (res && res.synced !== undefined) {
            showToast('同步完成！已更新 ' + (res.synced || 0) + ' 条', 'success');
        } else {
            showToast('同步失败: ' + (res && res.error || '未知错误'), 'error');
        }
    } catch(e) {
        showToast('请求失败: ' + e.message, 'error');
    } finally {
        closeNicknameCache();
        openNicknameCache();
    }
}


function closeNicknameCache() {
    var el = document.getElementById('nicknameCacheOverlay');
    if (el) el.remove();
}



// ========== Calendar Navigation ==========
function renderCalendar(byDate) {
  var now = new Date();
  var year = _checkinCalMonth ? parseInt(_checkinCalMonth.split('-')[0]) : now.getFullYear();
  var month = _checkinCalMonth ? parseInt(_checkinCalMonth.split('-')[1]) : now.getMonth() + 1;
  var firstDay = new Date(year, month - 1, 1).getDay(); // 0=Sun
  var daysInMonth = new Date(year, month, 0).getDate();
  var todayStr = now.toISOString().split('T')[0];
  var monthKey = year + '-' + String(month).padStart(2, '0');

  // Compute daily data from byDate
  var dailyData = {};  // { dateKey: { streamers: [[name, sessions], ...], total: N } }
  Object.keys(byDate).forEach(function(dateKey) {
    var streamers = byDate[dateKey];
    var names = Object.keys(streamers).sort();
    var list = [];
    var totalSessions = 0;
    names.forEach(function(name) {
      var g = streamers[name];
      var count = (g.active || []).length + (g.ended || []).length;
      totalSessions += count;
      list.push([name, count]);
    });
    dailyData[dateKey] = { streamers: list, total: totalSessions };
  });

  var MAX_VISIBLE = 5;  // Max streamers to show in a cell
  var prevMonth = month === 1 ? (year - 1) + '-12' : year + '-' + String(month - 1).padStart(2, '0');
  var nextMonth = month === 12 ? (year + 1) + '-01' : year + '-' + String(month + 1).padStart(2, '0');

  var h = '<div class="checkin-calendar">';
  h += '<div class="cal-nav">';
  h += '<button class="cal-nav-btn" onclick="calNavMonth(\'' + prevMonth + '\')">\u25C0</button>';
  h += '<span class="cal-nav-title">' + (getLang() === 'vi' ? (month + '/' + year) : (year + '\u5E74' + month + '\u6708')) + '</span>';
  h += '<button class="cal-nav-btn" onclick="calNavMonth(\'' + nextMonth + '\')">\u25B6</button>';
  if (_checkinFilterDate !== null && _checkinFilterDate !== '__all__') {
    h += '<button class="cal-nav-btn cal-clear" onclick="calClearFilter()">\u2716 ' + t('\u6E05\u9664\u7B5B\u9009') + '</button>';
  }
  h += '</div>';
  h += '<table class="cal-grid"><tr>';
  ['\u65E5','\u4E00','\u4E8C','\u4E09','\u56DB','\u4E94','\u516D'].forEach(function(d) { h += '<th class="cal-th">' + d + '</th>'; });
  h += '</tr><tr>';

  // Empty cells before first day
  for (var i = 0; i < firstDay; i++) {
    h += '<td class="cal-cell cal-empty"></td>';
  }

  for (var d = 1; d <= daysInMonth; d++) {
    var dateStr = monthKey + '-' + String(d).padStart(2, '0');
    var classes = 'cal-cell';
    if (dateStr === todayStr) classes += ' today';
    if (dateStr === _checkinFilterDate) classes += ' selected';
    if (dailyData[dateStr] && dailyData[dateStr].total > 0) classes += ' has-session';

    h += '<td class="' + classes + '" data-date="' + dateStr + '">';
    h += '<div class="cal-day-badge">' + d + '</div>';
    // Show streamer chips
    var dd = dailyData[dateStr];
    if (dd && dd.streamers.length > 0) {
      h += '<div class="cal-streamer-chips">';
      var shown = dd.streamers;  // 全部展示，chips 自动换行（2026-08-22 用户确认：去掉 5 个上限截断）
      shown.forEach(function(item) {
        var name = escHtml(item[0]);
        var count = item[1];
        // Truncate name to 3 Chinese chars
        if (name.length > 6) name = name.slice(0, 6) + '.';
        // Check custom color override, else use hash-based palette
        var bg = _streamerColors[item[0]];
        if (!bg) {
          var palette = ['#e53935','#f4511e','#fb8c00','#43a047','#00897b','#00acc1','#1e88e5','#3949ab','#8e24aa','#d81b60'];
          var colorIdx = 0;
          for (var ci = 0; ci < item[0].length; ci++) {
            colorIdx = (colorIdx * 31 + item[0].charCodeAt(ci)) >>> 0;
          }
          bg = palette[colorIdx % palette.length];
        }
        h += '<span class="cal-chip" style="background:' + bg + '">' + name + '<span class="cal-chip-count">x' + count + '</span></span>';
      });
      h += '</div>';
    }
    h += '</td>';
    if ((firstDay + d) % 7 === 0 && d < daysInMonth) {
      h += '</tr><tr>';
    }
  }

  // Fill remaining cells
  var totalCells = firstDay + daysInMonth;
  var remaining = (7 - (totalCells % 7)) % 7;
  for (var i = 0; i < remaining; i++) {
    h += '<td class="cal-cell cal-empty"></td>';
  }

  h += '</tr></table>';
  h += '</div>';
  return h;
}

function calNavMonth(monthKey) {
  _checkinCalMonth = monthKey;
  _checkinFilterDate = '__all__';  // Show all when navigating months
  renderCheckinPage();
}

function calSelectDate(dateStr) {
  _checkinFilterDate = dateStr;
  renderCheckinPage();
}

function calClearFilter() {
  _checkinFilterDate = '__all__';  // Show all sessions
  _checkinCalMonth = null;
  renderCheckinPage();
}

/* ================= 按月统计 · 主播场次对比（20261121） ================= */
function openMonthlyStats() {
  const w = document.getElementById('monthlyStatsWrap');
  if (!w) return;
  const show = w.style.display === 'none';
  w.style.display = show ? 'block' : 'none';
  if (show) {
    // 默认近 3 个月
    const now = new Date();
    for (let i = 1; i <= 3; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - (i - 1), 1);
      const el = document.getElementById('msMonth' + i);
      if (el && !el.value) el.value = d.toISOString().slice(0, 7);
    }
    if (!document.getElementById('monthlyStatsResult').innerHTML) monthlyStatsRun();
  }
}

async function monthlyStatsRun() {
  const months = [];
  for (let i = 1; i <= 3; i++) {
    const v = (document.getElementById('msMonth' + i) || {}).value;
    if (v && months.indexOf(v) < 0) months.push(v);
  }
  const wrap = document.getElementById('monthlyStatsResult');
  if (!months.length) { showToast('请至少选择一个月份', 'error'); return; }
  wrap.innerHTML = '<p style="color:#6b7280">统计中…</p>';
  let d;
  try {
    d = await api('checkin/monthly-stats?months=' + months.join(','));
  } catch (e) {
    wrap.innerHTML = '<p style="color:#dc2626">' + esc(e.message) + '</p>';
    return;
  }
  const ms = d.months || [];
  let h = '<table class="data-table"><thead><tr><th>主播</th>';
  ms.forEach(m => { h += '<th style="text-align:right">' + m + '</th>'; });
  h += '<th style="text-align:right">合计</th></tr></thead><tbody>';
  let totals = ms.map(() => 0);
  (d.streamers || []).forEach(s => {
    h += '<tr><td>' + esc(s.name) + '</td>';
    ms.forEach((m, i) => {
      const v = (s.by_month || {})[m] || 0;
      totals[i] += v;
      h += '<td style="text-align:right">' + (v || '<span style="color:#d1d5db">0</span>') + '</td>';
    });
    h += '<td style="text-align:right;font-weight:600">' + s.total + '</td></tr>';
  });
  h += '</tbody>';
  if ((d.streamers || []).length) {
    h += '<tfoot><tr style="font-weight:600;background:#f9fafb"><td>合计</td>';
    totals.forEach(t => { h += '<td style="text-align:right">' + t + '</td>'; });
    h += '<td style="text-align:right">' + totals.reduce((a, b) => a + b, 0) + '</td></tr></tfoot>';
  }
  h += '</table>';
  wrap.innerHTML = h;
}

/* ================= 排班 × 考勤对照（20261103） ================= */
function openSchedCompare() {
  const w = document.getElementById('schedCompareWrap');
  if (w) w.style.display = w.style.display === 'none' ? 'block' : 'none';
}

async function schedSyncData() {
  if (!confirm('从主播统计库同步排班模板与主播休息日？\n（覆盖本地副本，幂等可重跑）')) return;
  try {
    const r = await api('schedule/sync', { method: 'POST', json: {} });
    showToast('已同步：班次 ' + r.schedules + ' 条 / 主播 ' + r.streamers + ' 人', 'success');
  } catch (e) {
    showToast('同步失败：' + e.message, 'error');
  }
}

async function schedCompareRun() {
  const mEl = document.getElementById('schedCompareMonth');
  const month = mEl ? mEl.value : '';
  if (!month) { showToast('请选择月份', 'error'); return; }
  const wrap = document.getElementById('schedCompareResult');
  if (!wrap) return;
  wrap.innerHTML = '<p style="color:#6b7280">计算中…</p>';
  let d;
  try {
    d = await api('schedule/attendance-compare?month=' + month);
  } catch (e) {
    wrap.innerHTML = '<p style="color:#dc2626">' + esc(e.message) + '</p>';
    return;
  }
  let h = '<p style="font-size:12px;color:#6b7280;margin:0 0 10px">排班数据同步于 ' + esc(d.synced_at || '未知') + ' ｜ 口径：排班日无场次＝缺勤，休息日有场次＝加班 ｜ 无历史排班版本切换，全月用当前模板</p>';
  h += '<table class="data-table"><thead><tr><th>主播</th><th>越南真名</th><th>休息日</th><th>应播天</th><th>实播天</th><th>缺勤天</th><th>加班天</th></tr></thead><tbody>';
  (d.streamers || []).forEach(function(s) {
    const ab = s.absent_days ? '<b style="color:#dc2626">' + s.absent_days + '</b>' : '0';
    h += '<tr><td>' + esc(s.nick_name) + '</td><td>' + esc(s.streamer_name) + '</td><td>' + esc(s.day_off_label) + '</td><td>' + s.planned_days + '</td><td>' + s.attended_days + '</td><td>' + ab + '</td><td>' + (s.extra_days || 0) + '</td></tr>';
  });
  h += '</tbody></table>';
  const abs = [];
  (d.streamers || []).forEach(function(s) { (s.absents || []).forEach(function(a) { abs.push({ nick: s.nick_name, date: a.date, weekday: a.weekday, n: a.planned_shifts }); }); });
  if (abs.length) {
    h += '<h4 style="margin:14px 0 6px">缺勤明细（应播未播）</h4><table class="data-table"><thead><tr><th>主播</th><th>日期</th><th>星期</th><th>应播</th></tr></thead><tbody>';
    abs.forEach(function(a) { h += '<tr><td>' + esc(a.nick) + '</td><td>' + a.date + '</td><td>' + a.weekday + '</td><td>' + a.n + ' 场</td></tr>'; });
    h += '</tbody></table>';
  }
  const exs = [];
  (d.streamers || []).forEach(function(s) { (s.extras || []).forEach(function(x) { exs.push({ nick: s.nick_name, date: x.date, weekday: x.weekday, n: x.sessions }); }); });
  if (exs.length) {
    h += '<h4 style="margin:14px 0 6px">加班明细（休息日开播）</h4><table class="data-table"><thead><tr><th>主播</th><th>日期</th><th>星期</th><th>场次数</th></tr></thead><tbody>';
    exs.forEach(function(x) { h += '<tr><td>' + esc(x.nick) + '</td><td>' + x.date + '</td><td>' + x.weekday + '</td><td>' + x.n + ' 场</td></tr>'; });
    h += '</tbody></table>';
  }
  if (d.unplanned && d.unplanned.length) {
    h += '<h4 style="margin:14px 0 6px">有考勤无排班（不纳入对照）</h4><table class="data-table"><thead><tr><th>场次主播名</th><th>天数</th><th>总场次</th></tr></thead><tbody>';
    d.unplanned.forEach(function(u) { h += '<tr><td>' + esc(u.streamer_name) + '</td><td>' + u.days + '</td><td>' + u.sessions + '</td></tr>'; });
    h += '</tbody></table>';
  }
  wrap.innerHTML = h;
}

// Calendar date click via event delegation
document.addEventListener('click', function(e) {
  var calCell = e.target.closest('.cal-cell');
  if (calCell && !calCell.classList.contains('cal-empty')) {
    var ds = calCell.dataset.date;
    if (ds) { calSelectDate(ds); }
  }
});
function fmtGmt7(t) {
  // 库存为 UTC+8 naive；固定按 GMT+7 显示（与 play_detail 同刻度），不随查看者浏览器时区变化
  if (!t) return '';
  var m = String(t).match(/(\d{1,2}):(\d{2})/);
  if (!m) return String(t);
  var mins = parseInt(m[1], 10) * 60 + parseInt(m[2], 10) - 60;
  if (mins < 0) mins += 1440;
  var hh = Math.floor(mins / 60), mm = mins % 60;
  return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
}

// ---------- 主播卡片瀑布流（保持从左到右阅读顺序，卡片填入当前最短的列） ----------
var MASONRY_CARD_W = 320, MASONRY_GAP = 8, MASONRY_PAD = 8;
var _masonryObservers = [];

function layoutMasonryGrid(el) {
  if (!el || !el.isConnected) return;
  var cards = el.querySelectorAll('.streamer-card');
  if (!cards.length) { el.style.height = ''; return; }
  var W = el.clientWidth;
  if (W < 10) return; // 容器隐藏（如日期组折叠）时跳过，展开后由 ResizeObserver 触发
  var cols = Math.max(1, Math.floor((W - MASONRY_PAD * 2 + MASONRY_GAP) / (MASONRY_CARD_W + MASONRY_GAP)));
  var heights = [];
  for (var i = 0; i < cols; i++) heights.push(0);
  for (var k = 0; k < cards.length; k++) {
    var c = cards[k];
    var col = 0;
    for (var j = 1; j < cols; j++) if (heights[j] < heights[col]) col = j;
    c.style.left = (MASONRY_PAD + col * (MASONRY_CARD_W + MASONRY_GAP)) + 'px';
    c.style.top = (MASONRY_PAD + heights[col]) + 'px';
    heights[col] += c.offsetHeight + MASONRY_GAP;
  }
  el.style.height = (MASONRY_PAD * 2 + Math.max.apply(null, heights) - MASONRY_GAP) + 'px';
}

function initMasonryObservers() {
  _masonryObservers.forEach(function(o) { o.disconnect(); });
  _masonryObservers = [];
  document.querySelectorAll('.masonry-grid').forEach(function(el) {
    var lastW = -1;
    var ro = new ResizeObserver(function(entries) {
      var w = entries[0].contentRect.width;
      if (w < 10) { lastW = -1; return; }
      // 只响应宽度变化；布局导致的容器高度变化不触发重排（防 ResizeObserver 循环）
      if (lastW >= 0 && Math.abs(w - lastW) < 2) return;
      lastW = w;
      layoutMasonryGrid(el);
    });
    ro.observe(el);
    _masonryObservers.push(ro);
  });
}

async function renderCheckinPage() {
  const main = $('#adminMain');
  main.innerHTML = '<div class="loading">' + t('加载中...') + '</div>';

  try {
    // Load settings (cache or fetch)
    if (checkinSettings === null || (typeof checkinSettings === 'object' && Object.keys(checkinSettings).length === 0)) {
      try { checkinSettings = await api('checkin/settings'); } catch (e) { checkinSettings = null; }
    }

    // Parse excluded users list
    var excludedUsers = [];
    if (checkinSettings && checkinSettings.excluded_users) {
      excludedUsers = checkinSettings.excluded_users.split(',').map(function(s) { return s.trim(); }).filter(function(s) { return s; });
    }

    // 预加载校对报告日期集合（日历单元格徽标 / 卡片 header 提示用，缓存 promise 供多次渲染复用）
    window._verifyReportDates = window._verifyReportDates || {};
    if (!window._verifyDatesLoaded) {
      window._verifyDatesLoaded = api('verify/reports?page=1&page_size=200').then(function(res) {
        var dates = {};
        (res && res.items || []).forEach(function(it) { dates[it.report_date] = it.summary; });
        window._verifyReportDates = dates;
      }).catch(function() {});
    }

    // 默认显示当天，点击日历可切换日期
    if (typeof _checkinFilterDate === 'undefined' || _checkinFilterDate === null) {
      _checkinFilterDate = new Date().toISOString().split('T')[0];
    }
    // 清除筛选时显示全部

    const from = $('#sessionDateFrom') ? $('#sessionDateFrom').value : '';
    const to = $('#sessionDateTo') ? $('#sessionDateTo').value : '';
    // 历史场次共 700+，默认上限放大到 1000，否则翻日历/看全部时 8-10 月初数据被截断（20261101）
    let params = 'page=1&page_size=1000';
    if (from) params += '&from=' + from;
    if (to) params += '&to=' + to;

    const data = await api('checkin/sessions?' + params);
    const items = data.items || [];
    window._checkinExportData = items;
    const total = data.total || 0;

    // Filter out excluded users from checkins
    items.forEach(function(s) {
      if (s.checkins && excludedUsers.length > 0) {
        s.checkins = s.checkins.filter(function(c) {
          return excludedUsers.indexOf(c.nickname) < 0;
        });

      }
    });



    // Group by date -> streamer (unfiltered for calendar, filtered for cards)
    var byDate = {};
    items.forEach(function(s) {
      var dateKey = s.start_time ? s.start_time.split(' ')[0] : 'Unknown';
      if (!byDate[dateKey]) byDate[dateKey] = {};
      var name = s.streamer_name || 'Unknown';
      if (!byDate[dateKey][name]) byDate[dateKey][name] = { active: [], ended: [] };
      if (s.status === 'active') {
        byDate[dateKey][name].active.push(s);
      } else {
        byDate[dateKey][name].ended.push(s);
      }
    });

    var html = '';

    // Render calendar (always uses unfiltered byDate)
    html += renderCalendar(byDate);

    // Filter byDate for cards if _checkinFilterDate is set (but not '__all__')
    if (_checkinFilterDate !== null && _checkinFilterDate !== '__all__') {
      var filteredByDate = {};
      if (byDate[_checkinFilterDate]) {
        filteredByDate[_checkinFilterDate] = byDate[_checkinFilterDate];
      }
      byDate = filteredByDate;
    }

    // Filter bar + settings + export
    html += '<div class="card" style="margin-bottom:20px">';
    html += '<div class="card-header" style="display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:#f8f9fa;border-radius:6px 6px 0 0;font-weight:600">';
    html += '<span><i class="fas fa-video"></i> ' + t('场次签到') + ' <span style="font-size:10px;color:#999;font-weight:400">' + t('时间均为 GMT+7（越南）') + ' <span style="color:#92400e;background:#fef3c7;padding:0 3px;border-radius:2px">' + t('主播') + '</span> <span style="color:#1e40af;background:#dbeafe;padding:0 3px;border-radius:2px">' + t('已签到') + '</span> <span style="color:#991b1b;background:#fee2e2;padding:0 3px;border-radius:2px">' + t('未达标') + '</span> <span style="color:#6b7280;background:#e5e7eb;padding:0 3px;border-radius:2px">' + t('无效') + '</span></span></span>';
    html += '<div style="display:flex;gap:8px;align-items:center">';
    html += '<button class="btn btn-sm btn-outline" onclick="renderCheckinPage()" style="font-size:16px;padding:2px 8px" title="' + t('刷新') + '"><i class="fas fa-redo-alt"></i></button>';
    html += '<button class="btn btn-sm btn-outline" onclick="exportCheckinCSV()" title="' + t('导出') + ' CSV"><i class="fas fa-download"></i> ' + t('导出') + '</button>';
    html += '<button class="btn btn-sm btn-outline btn-write" onclick="openCheckinSettings()" title="' + t('设置') + '"><i class="fas fa-cog"></i> ' + t('设置') + '</button>';
    html += '<button class="btn btn-sm btn-outline" onclick="openStreamerColorManager()" title="' + t('主播列表') + '"><i class="fas fa-palette"></i> ' + t('主播列表') + '</button>';
    html += '<button class="btn btn-sm btn-outline" onclick="openVerifyReports()" title="' + t('数据校对') + '"><i class="fas fa-clipboard-check"></i> ' + t('数据校对') + '</button>';
  html += '<button class="btn btn-sm btn-outline" onclick="openSchedCompare()" title="排班考勤对照"><i class="fas fa-calendar-check"></i> 排班对照</button>';
  html += '<button class="btn btn-sm btn-outline" onclick="openMonthlyStats()" title="按月统计主播场次对比"><i class="fas fa-chart-bar"></i> 按月统计</button>';
    html += '<button class="btn btn-sm btn-outline" onclick="openCheckinHelp()" title="' + t('说明') + '"><i class="fas fa-question-circle"></i> ' + t('说明') + '</button>';
    html += '</div></div></div>';

  // 按月统计面板（默认折叠，20261121）
  html += '<div id="monthlyStatsWrap" style="display:none;margin-bottom:16px" class="card">';
  html += '<div class="card-header" style="padding:10px 16px;background:#f8f9fa;font-weight:600"><i class="fas fa-chart-bar"></i> 按月统计 · 主播直播场次对比（不含已取消）</div>';
  html += '<div style="padding:12px 16px">';
  html += '<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap">';
  html += '<input type="month" id="msMonth1" style="padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff">';
  html += '<input type="month" id="msMonth2" style="padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff">';
  html += '<input type="month" id="msMonth3" style="padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff">';
  html += '<button class="btn btn-primary btn-sm" onclick="monthlyStatsRun()">统计</button>';
  html += '<span style="font-size:12px;color:#6b7280">默认近 3 个月，可改任意 1-3 个月对比</span>';
  html += '</div><div id="monthlyStatsResult"></div></div></div>';

  // 排班 × 考勤对照面板（默认折叠，20261103）
  html += '<div id="schedCompareWrap" style="display:none;margin-bottom:16px" class="card">';
  html += '<div class="card-header" style="padding:10px 16px;background:#f8f9fa;font-weight:600"><i class="fas fa-calendar-check"></i> 排班 × 考勤对照</div>';
  html += '<div style="padding:12px 16px">';
  html += '<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap">';
  html += '<input type="month" id="schedCompareMonth" value="' + new Date().toISOString().slice(0, 7) + '" style="padding:6px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:#fff">';
  html += '<button class="btn btn-primary btn-sm" onclick="schedCompareRun()">生成对照</button>';
  html += '<button class="btn btn-sm btn-outline btn-write" onclick="schedSyncData()" title="从主播统计库同步排班模板与休息日"><i class="fas fa-sync"></i> 同步排班数据</button>';
  html += '<span style="font-size:12px;color:#6b7280">数据源：主播统计库 live_session / streamer_user，每日 05:10 自动同步</span>';
  html += '</div><div id="schedCompareResult"></div></div></div>';

    // Session card rendering helper
    function renderSession(s) {
      var isActive = s.status === 'active';
      var isCancelled = s.status === 'cancelled';
      var statusClass = isCancelled ? 'cancelled' : (isActive ? 'active' : 'ended');
      var badgeClass = isCancelled ? 'badge-cancelled' : (isActive ? 'badge-active' : 'badge-done');
      var badgeText = isCancelled ? t('已取消') : (isActive ? t('进行中') : 'End');
      var endStr = s.end_time ? fmtGmt7(s.end_time) : '🟠 ' + t('进行中');
      var durStr = s.duration_minutes > 0 ? (Math.floor(s.duration_minutes / 60) + 'h ' + (s.duration_minutes % 60) + 'm') : '-';

      if (!window._checkinData) window._checkinData = {};
      if (!window._sessionMeta) window._sessionMeta = {};
    window._checkinData[s.id] = s.checkins;
    window._sessionMeta[s.id] = { duration_minutes: s.duration_minutes || 0 };
    var h = '<div class="session-card ' + statusClass + '">';
      h += '<div style="display:flex;justify-content:space-between;align-items:center">';
      h += '<div style="font-weight:500;font-size:12px">';
      h += '<code>' + escHtml(s.session_no) + '</code>';
      h += ' <span style="color:#666;font-size:11px">⏱ ' + durStr + '</span>';
      h += '</div>';
      h += '<div style="display:flex;gap:3px;align-items:center">';
            // Compute counts by category（无效 = 场次签到占比吸附 0%，字体/背景置灰）
      var strCount = 0, chkCount = 0, belCount = 0, invCount = 0;
      if (s.checkins) {
        s.checkins.forEach(function(cc) {
          if (cc.is_streamer) { strCount++; return; }
          var ccRatio = s.duration_minutes > 0 && cc.duration ? Math.round((cc.duration / s.duration_minutes) * 100) : 0;
          var ccTier = ccRatio >= 87.5 ? 100 : (ccRatio >= 62.5 ? 75 : (ccRatio >= 37.5 ? 50 : (ccRatio >= 12.5 ? 25 : 0)));
          if (ccTier === 0) invCount++;
          else if (cc.checked_in || cc.duration >= (s.min_minutes || 60)) chkCount++;
          else belCount++;
        });
      }
      h += '<span style="font-size:11px;display:inline-flex;gap:4px;align-items:center">';
      if (strCount > 0) h += '<span style="color:#92400e;background:#fef3c7;padding:0 4px;border-radius:3px;font-weight:600">' + strCount + '</span>';
      if (chkCount > 0) h += '<span style="color:#1e40af;background:#dbeafe;padding:0 4px;border-radius:3px;font-weight:600">' + chkCount + '</span>';
      if (belCount > 0) h += '<span style="color:#991b1b;background:#fee2e2;padding:0 4px;border-radius:3px;font-weight:600">' + belCount + '</span>';
      if (invCount > 0) h += '<span style="color:#6b7280;background:#e5e7eb;padding:0 4px;border-radius:3px;font-weight:600">' + invCount + '</span>';
      h += '</span>';
      h += '<button class="btn btn-sm" style="font-size:11px;padding:1px 6px;color:#1e40af;background:#dbeafe;border-color:#bfdbfe" onclick="openCheckinManager(' + s.id + ',\'' + escHtml(s.session_no) + '\')" title="签到管理"><i class="fas fa-pen"></i></button>';
      h += '<span class="' + badgeClass + '">' + badgeText + '</span>';
      // Delete / Force end button (only for ended; cancelled 已由后端过滤，前端不可见)
      if (!isCancelled) {
        h += '<button class="btn btn-sm btn-write" style="font-size:11px;padding:1px 6px;';
      if (isActive) {
        h += 'color:#b45309;background:#fef3c7;border-color:#fde68a';
      } else {
        h += 'color:#991b1b;background:#fee2e2;border-color:#fecaca';
      }
      h += '" onclick="deleteSession(' + s.id + ',\'' + escHtml(s.session_no) + '\',\'' + s.status + '\')" title="';
      h += isActive ? t('强行结束') : t('删除场次');
      h += '">';
      h += isActive ? '<i class="fas fa-stop-circle"></i>' : '<i class="fas fa-trash-alt"></i>';
      h += '</button>';
      h += '<button class="btn btn-sm btn-write" style="font-size:11px;padding:1px 6px;color:#6b7280;background:#f3f4f6;border-color:#d1d5db" onclick="retroSession(\'' + escHtml(s.session_no) + '\')" title="' + t('追溯修正') + '"><i class="fas fa-history"></i></button>';
      }
      h += '</div>';
      h += '</div>';
      h += '<div style="font-size:10px;color:#999;margin:2px 0 3px">';
      h += fmtGmt7(s.start_time) + ' → ' + endStr;
      if (s.min_minutes) h += ' | ' + t('最低') + ' ' + s.min_minutes + ' ' + t('分钟');
      h += '</div>';
      if (s.checkins && s.checkins.length > 0) {
        var methodEmoji = { slash: '<i class="fas fa-comment"></i>', button: '<i class="fas fa-circle"></i>', voice: '<i class="fas fa-microphone"></i>' };
        // 单人标签构建（无效 = 非主播且场次签到占比吸附 0%，灰显）
        var buildTag = function(c) {
          var emoji = methodEmoji[c.method] || '<i class="fas fa-question-circle"></i>';
          var dur = c.duration ? c.duration + 'min' : '-';
          var _uid = c.user_id && /^\d+$/.test(c.user_id) ? '#' + c.user_id.slice(-6) : '';
          var _ratio = s.duration_minutes > 0 && c.duration ? Math.round((c.duration / s.duration_minutes) * 100) : 0;
          var _tier = _ratio >= 87.5 ? 100 : (_ratio >= 62.5 ? 75 : (_ratio >= 37.5 ? 50 : (_ratio >= 12.5 ? 25 : 0)));
          var tagStyle = '';
          if (c.is_streamer) { tagStyle = 'color:#92400e;background:#fef3c7;'; }
          else if (_tier === 0) { tagStyle = 'color:#9ca3af;background:#e5e7eb;opacity:.85;'; }
          else if (!c.checked_in) { tagStyle = 'color:#dc2626;background:#fef2f2;'; }
          var t = '<span class="checkin-tag" style="' + tagStyle + '">';
          if (c.is_streamer) { t += '<i class="fas fa-star" style="font-size:10px;margin-right:2px;color:#d97706"></i>'; }
          else if (_tier === 0) { t += '<i class="fas fa-minus-circle" style="font-size:10px;margin-right:2px"></i>'; }
          else if (!c.checked_in) { t += '<i class="fas fa-exclamation-triangle" style="font-size:10px;margin-right:2px"></i>'; }
          var _tierColors = { 100:'#16a34a', 75:'#2563eb', 50:'#ca8a04', 25:'#dc2626', 0:'#6b7280' };
          var _tierBgs = { 100:'#dcfce7', 75:'#dbeafe', 50:'#fef08a', 25:'#fee2e2', 0:'#f3f4f6' };
          t += emoji + ' ' + escHtml(c.nickname) + ' <span style="font-size:9px;color:#999">' + _uid + '</span> ' + dur +
            ' <span style="font-size:9px;font-weight:600;color:' + _tierColors[_tier] + ';background:' + _tierBgs[_tier] + ';padding:0 4px;border-radius:2px;display:inline-block">' + _tier + '%</span></span>';
          return t;
        };
        // 无效人员折叠：默认收起为「无效 N 人」，点击就地展开
        var validTags = [], invalidTags = [];
        s.checkins.forEach(function(c) {
          var r = s.duration_minutes > 0 && c.duration ? Math.round((c.duration / s.duration_minutes) * 100) : 0;
          var t = r >= 87.5 ? 100 : (r >= 62.5 ? 75 : (r >= 37.5 ? 50 : (r >= 12.5 ? 25 : 0)));
          if (!c.is_streamer && t === 0) invalidTags.push(c); else validTags.push(c);
        });
        h += '<div style="display:flex;flex-wrap:wrap;gap:2px">';
        validTags.forEach(function(c) { h += buildTag(c); });
        if (invalidTags.length > 0) {
          h += '<span onclick="toggleInvalidTags(' + s.id + ',this)" title="' + t('点击展开/收起无效人员（场次签到 0%）') + '" style="cursor:pointer;color:#9ca3af;background:#e5e7eb;font-size:10px;padding:0 5px;border-radius:3px;align-self:center;font-weight:600">' + t('无效') + ' ' + invalidTags.length + ' ' + t('人') + ' <i class="fas fa-caret-down" style="font-size:9px"></i></span>';
        }
        h += '</div>';
        if (invalidTags.length > 0) {
          h += '<div id="invTags' + s.id + '" style="display:none;flex;flex-wrap:wrap;gap:2px;margin-top:2px">';
          invalidTags.forEach(function(c) { h += buildTag(c); });
          h += '</div>';
        }
      }
      h += '</div>';
      return h;
    }

    // Date-grouped streamer cards
    var dateKeys = Object.keys(byDate).sort().reverse();
    if (dateKeys.length === 0) {
      html += '<div style="padding:40px;text-align:center;color:#999">' + t('暂无场次') + '</div>';
    } else {
      dateKeys.forEach(function(dateKey) {
        var streamers = byDate[dateKey];
        var streamerNames = Object.keys(streamers).sort();
        var dayTotal = 0, checkedInPeople = {}, checkedInCount = 0;
        streamerNames.forEach(function(n) {
          var g = streamers[n];
          (g.active || []).concat(g.ended || []).forEach(function(s) {
            dayTotal++;
            if (s.checkins) {
              s.checkins.forEach(function(cc) {
                if (cc.checked_in || (cc.duration && cc.duration >= (s.min_minutes || 60))) {
                  checkedInCount++;
                  if (cc.user_id) checkedInPeople[cc.user_id] = true;
                }
              });
            }
          });
        });
        var checkedInPeopleCount = Object.keys(checkedInPeople).length;
        var todayStr = new Date().toISOString().split('T')[0];
        var isExpanded = true;

        html += '<div class="card" style="margin-bottom:16px">';
        html += '<div class="date-header" data-date="' + dateKey + '">';
        html += '<span><i class="fas fa-calendar-alt"></i> ' + dateKey + ' <span style="font-size:13px;color:#666;font-weight:400">' + dayTotal + ' ' + t('场') + '</span>' +
          '  <span style="font-size:12px;color:#999;margin-left:4px">' + streamerNames.length + ' ' + t('主播') + '</span>' +
          '  <span style="font-size:12px;color:#1e40af;background:#dbeafe;padding:0 5px;border-radius:3px;margin-left:6px">' + t('签到') + ' ' + checkedInPeopleCount + ' ' + t('人') + '</span>' +
          '  <span style="font-size:12px;color:#1e40af;background:#dbeafe;padding:0 5px;border-radius:3px;margin-left:3px">' + checkedInCount + ' ' + t('人次') + '</span>';
        if (window._verifyReportDates && window._verifyReportDates[dateKey]) {
          html += '  <span style="font-size:12px;color:#3f51b5;background:#e8eaf6;padding:0 6px;border-radius:3px;margin-left:6px;cursor:pointer" onclick="event.stopPropagation();openVerifyReports(\'' + dateKey + '\')" title="' + t('查看该日校对报告') + '">\uD83D\uDCCA ' + t('校对') + '</span>';
        }
        html += '</span>';
        html += '<span class="arrow">▼</span>';
        html += '</div>';
        html += '<div class="date-body">';
        html += '<div class="masonry-grid">';

        streamerNames.forEach(function(name) {
          var g = streamers[name];
          var totalSessions = g.active.length + g.ended.length;

          var streamerColor = _streamerColors[name];
          if (!streamerColor) {
            var palette = ['#e53935','#f4511e','#fb8c00','#43a047','#00897b','#00acc1','#1e88e5','#3949ab','#8e24aa','#d81b60'];
            var colorIdx = 0;
            for (var ci = 0; ci < name.length; ci++) {
              colorIdx = (colorIdx * 31 + name.charCodeAt(ci)) >>> 0;
            }
            streamerColor = palette[colorIdx % palette.length];
          }
          html += '<div class="streamer-card" style="--streamer-color:' + streamerColor + '">';
          html += '<div class="streamer-header"><i class="fas fa-microphone"></i> ' + escHtml(name) + '</div>';
          html += '<div style="font-size:11px;color:#999;padding:0 12px 2px">' + totalSessions + ' ' + t('场次') + '</div>';

          g.active.forEach(function(s) { html += renderSession(s); });
          g.ended.forEach(function(s) { html += renderSession(s); });

          html += '</div>';
        });

        html += '</div>';
        html += '</div>';
        html += '</div>';
      });
    }

    main.innerHTML = html;
    // 瀑布流：先同步布局一帧避免闪烁，再挂 ResizeObserver 监听容器宽度变化
    document.querySelectorAll('.masonry-grid').forEach(layoutMasonryGrid);
    initMasonryObservers();
    // 报告日期集合就绪后，给日历单元格补「📊 校对」徽标（无报告日期不显示）
    attachVerifyCalBadges();
  } catch (e) {
    main.innerHTML = '<div class="error" style="padding:40px;text-align:center;color:red">加载失败: ' + escHtml(e.message) + '</div>';
  }
}

function attachVerifyCalBadges() {
  if (!window._verifyDatesLoaded) return;
  Promise.resolve(window._verifyDatesLoaded).then(function() {
    if (!window._verifyReportDates) return;
    document.querySelectorAll('.checkin-calendar .cal-cell[data-date]').forEach(function(td) {
      var date = td.dataset.date;
      if (!window._verifyReportDates[date]) return;
      if (td.querySelector('.cal-verify-badge')) return;
      var b = document.createElement('span');
      b.className = 'cal-verify-badge';
      b.title = '数据校对报告已生成，点击查看';
      b.textContent = '\u6821\u5BF9';  // 校对（纯文字，无 emoji）
      b.addEventListener('click', function(e) { e.stopPropagation(); openVerifyReports(date); });
      td.appendChild(b);
    });
  });
}

$$('.sidebar-nav .side-btn').forEach(btn => {
  btn.addEventListener('click', () => switchModule(btn.dataset.module));
});



// ── 签到判断逻辑说明 ──
// ========== 主播列表 ==========
function openStreamerColorManager() {
  var streamerMap = {};
  if (window._checkinExportData) {
    window._checkinExportData.forEach(function(s) {
      if (!s.streamer_name) return;
      if (!streamerMap[s.streamer_name]) {
        streamerMap[s.streamer_name] = { discordNick: '', sessions: 0 };
      }
      streamerMap[s.streamer_name].sessions++;
      if (s.checkins) {
        s.checkins.forEach(function(c) {
          if (c.is_streamer && c.nickname && !streamerMap[s.streamer_name].discordNick) {
            streamerMap[s.streamer_name].discordNick = c.nickname;
          }
        });
      }
    });
  }
  var names = Object.keys(streamerMap).sort();
  var palette = ['#e53935','#f4511e','#fb8c00','#43a047','#00897b','#00acc1','#1e88e5','#3949ab','#8e24aa','#d81b60'];

  function getDefaultColor(name) {
    var idx = 0;
    for (var ci = 0; ci < name.length; ci++) {
      idx = (idx * 31 + name.charCodeAt(ci)) >>> 0;
    }
    return palette[idx % palette.length];
  }

  var modal = document.createElement('div');
  modal.className = 'modal';
  modal.style.zIndex = '300';
  modal.onclick = function(e) { if (e.target === modal) modal.remove(); };

  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  modal.appendChild(overlay);

  var content = document.createElement('div');
  content.style.cssText = 'position:relative;z-index:1;background:#fff;border-radius:8px;max-width:600px;width:90vw;box-shadow:0 8px 32px rgba(0,0,0,.2);max-height:80vh;display:flex;flex-direction:column';

  var h = '<div style="display:flex;justify-content:space-between;align-items:center;padding:14px 16px;border-bottom:1px solid #e5e7eb">';
  h += '<h3 style="margin:0;font-size:15px"><i class="fas fa-palette"></i> 主播列表</h3>';
  h += '<button class="btn btn-sm btn-outline" onclick="this.closest(\'.modal\').remove()">✕</button>';
  h += '</div>';

  h += '<div style="padding:8px 16px;overflow-y:auto;flex:1">';
  h += '<div style="font-size:11px;color:#888;margin-bottom:6px">点击色块更换主播颜色，修改自动保存。</div>';

  if (names.length === 0) {
    h += '<div style="padding:30px;text-align:center;color:#bbb;font-size:13px">暂无主播数据，请先加载场次</div>';
  } else {
    names.forEach(function(name) {
      var info = streamerMap[name];
      var cur = _streamerColors[name] || getDefaultColor(name);
      h += '<div class="streamer-row" data-name="' + escHtml(name) + '" style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid #f3f4f6">';
      h += '<span class="streamer-preview" style="flex-shrink:0;width:24px;height:24px;border-radius:4px;background:' + cur + '"></span>';
      h += '<div style="flex:1;min-width:0">';
      h += '<div style="font-size:13px;font-weight:600;color:#1f2937">' + escHtml(name) + '</div>';
      if (info.discordNick) {
        h += '<div style="font-size:11px;color:#9ca3af">Discord: ' + escHtml(info.discordNick) + '</div>';
      }
      h += '</div>';
      h += '<div style="display:flex;gap:2px;flex-wrap:wrap;align-items:center;flex-shrink:0">';
      palette.forEach(function(p) {
        var sel = p === cur ? 'outline:2px solid #333;outline-offset:1px' : '';
        h += '<span class="palette-swatch" data-color="' + p + '" style="display:inline-block;width:18px;height:18px;border-radius:3px;background:' + p + ';cursor:pointer' + (sel ? ';' + sel : '') + '" onclick="setStreamerColor(\'' + escHtml(name) + '\',\'' + p + '\')" title="' + p + '"></span>';
      });
      h += '<input type="color" value="' + cur + '" style="width:22px;height:18px;padding:0;border:none;cursor:pointer" onchange="setStreamerColor(\'' + escHtml(name) + '\',this.value)">';
      if (cur !== getDefaultColor(name)) {
        h += '<span class="streamer-reset" style="font-size:11px;color:#999;cursor:pointer;padding:0 4px" onclick="resetStreamerColor(\'' + escHtml(name) + '\')" title="恢复默认">↺</span>';
      }
      h += '</div></div>';
    });
  }
  h += '</div>';

  content.innerHTML = h;
  modal.appendChild(content);
  document.body.appendChild(modal);
}

function setStreamerColor(name, color) {
  _streamerColors[name] = color;
  try { localStorage.setItem('streamerColors', JSON.stringify(_streamerColors)); } catch(e) {}
  // Update modal content in-place instead of recreating
  var rows = document.querySelectorAll('.streamer-row');
  rows.forEach(function(row) {
    if (row.dataset.name === name) {
      // Update color preview
      var preview = row.querySelector('.streamer-preview');
      if (preview) preview.style.background = color;
      // Update palette selection
      var swatches = row.querySelectorAll('.palette-swatch');
      swatches.forEach(function(s) {
        s.style.outline = s.dataset.color === color ? '2px solid #333' : '';
        s.style.outlineOffset = s.dataset.color === color ? '1px' : '';
      });
    }
  });
  renderCheckinPage();
}

function resetStreamerColor(name) {
  delete _streamerColors[name];
  try { localStorage.setItem('streamerColors', JSON.stringify(_streamerColors)); } catch(e) {}
  var rows = document.querySelectorAll('.streamer-row');
  rows.forEach(function(row) {
    if (row.dataset.name === name) {
      // Recompute default color
      var palette = ['#e53935','#f4511e','#fb8c00','#43a047','#00897b','#00acc1','#1e88e5','#3949ab','#8e24aa','#d81b60'];
      var idx = 0;
      for (var ci = 0; ci < name.length; ci++) {
        idx = (idx * 31 + name.charCodeAt(ci)) >>> 0;
      }
      var defaultColor = palette[idx % palette.length];
      var preview = row.querySelector('.streamer-preview');
      if (preview) preview.style.background = defaultColor;
      var swatches = row.querySelectorAll('.palette-swatch');
      swatches.forEach(function(s) {
        s.style.outline = s.dataset.color === defaultColor ? '2px solid #333' : '';
        s.style.outlineOffset = s.dataset.color === defaultColor ? '1px' : '';
      });
      // Hide reset button
      var resetBtn = row.querySelector('.streamer-reset');
      if (resetBtn) resetBtn.style.display = 'none';
    }
  });
  renderCheckinPage();
}

function openCheckinHelp() {
  var html = '<div class="modal-overlay" onclick="closeCheckinHelp()"></div>';
  html += '<div class="modal-content" style="max-width:680px;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:300;max-height:90vh;overflow-y:auto">';
  html += '<div class="modal-header"><h3>签到全自动判断逻辑说明</h3><button type="button" class="modal-close" onclick="closeCheckinHelp()">&times;</button></div>';
  html += '<div class="modal-body" style="font-size:13px;line-height:1.7">';

  // 1. 场次创建
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">1. 场次创建</h4>';
  html += '<ul style="margin:0 0 8px;padding-left:20px">';
  html += '<li><b>主逻辑：</b>只有当前频道对应的主播本人进入语音频道，延迟 1 分钟确认后自动创建场次（防串频道 / 短暂进出误建）</li>';
  html += '<li><b>兜底推定（次要）：</b>主播驻留频道一直未退出时，近 10 分钟内非主播成员涌入 ≥ 2 人（陪玩 / 玩家重新进频道），推定主播开播，自动创建场次</li>';
  html += '<li>冷却期：场次结束后同一频道进入冷却（默认 120 分钟），期间不自动创建；被取消（cancelled）的场次不进入冷却</li>';
  html += '<li>主播可用 /live start 手动创建场次</li>';
  html += '</ul>';

  // 2. 自动签到
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">2. 自动签到</h4>';
  html += '<ul style="margin:0 0 8px;padding-left:20px">';
  html += '<li>用户离开语音频道时，Bot 自动检测其语音时长</li>';
  html += '<li>时长 ≥ 最低要求（默认 60 分钟），自动写入签到记录（method=voice）</li>';
  html += '<li>时长不足，不写签到记录，但语音数据仍保留</li>';
  html += '<li>已签到的不重复写入</li>';
  html += '</ul>';

  // 3. 主播标记
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">3. 主播标记（4 级优先级）</h4>';
  html += '<p style="margin:4px 0 8px">每个场次标注一个主播，按以下优先级判断：</p>';
  html += '<table style="width:100%;border-collapse:collapse;margin:4px 0 8px;font-size:12px">';
  html += '<tr style="background:#f5f5f5"><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">优先级</th><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">判断方式</th><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">示例</th></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">① 昵称匹配</td><td style="padding:4px 8px;border:1px solid #ddd">签到昵称 == streamer_name（频道名）</td><td style="padding:4px 8px;border:1px solid #ddd">"Heni" 频道 → 签到昵称为 "Heni" 的人</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">② 缓存表</td><td style="padding:4px 8px;border:1px solid #ddd">查 streamer_cache（别名 → user_id）</td><td style="padding:4px 8px;border:1px solid #ddd">"Heni" → 792639136065912862</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">③ 员工库</td><td style="padding:4px 8px;border:1px solid #ddd">查 live_employees，找到后自动写入缓存</td><td style="padding:4px 8px;border:1px solid #ddd">别名 Heni → discord Ngoanxikiu → user_id</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">④ 创建者</td><td style="padding:4px 8px;border:1px solid #ddd">回退到场次创建者（creator_id）</td><td style="padding:4px 8px;border:1px solid #ddd">谁开的场次谁就是主播</td></tr>';
  html += '</table>';

  // 4. 参与比例
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">4. 参与比例档位</h4>';
  html += '<p style="margin:4px 0 8px">每个人的语音时长占场次总时长的百分比：</p>';
  html += '<table style="width:100%;border-collapse:collapse;margin:4px 0 8px;font-size:12px">';
  html += '<tr style="background:#f5f5f5"><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">档位</th><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">条件</th><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">颜色</th></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">100%</td><td style="padding:4px 8px;border:1px solid #ddd">比例 ≥ 87.5%</td><td style="padding:4px 8px;border:1px solid #ddd;color:#16a34a">绿色</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">75%</td><td style="padding:4px 8px;border:1px solid #ddd">比例 ≥ 62.5%</td><td style="padding:4px 8px;border:1px solid #ddd;color:#2563eb">蓝色</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">50%</td><td style="padding:4px 8px;border:1px solid #ddd">比例 ≥ 37.5%</td><td style="padding:4px 8px;border:1px solid #ddd;color:#ca8a04">黄色</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">25%</td><td style="padding:4px 8px;border:1px solid #ddd">比例 ≥ 0%</td><td style="padding:4px 8px;border:1px solid #ddd;color:#dc2626">红色</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">0%</td><td style="padding:4px 8px;border:1px solid #ddd">时长不足最低要求</td><td style="padding:4px 8px;border:1px solid #ddd;color:#6b7280">灰色</td></tr>';
  html += '</table>';

  // 5. 未达标
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">5. 未达标判定</h4>';
  html += '<ul style="margin:0 0 8px;padding-left:20px">';
  html += '<li>在语音频道中，但时长 < 最低要求（默认 60 分钟）→ 未签到，标记为"未达标"</li>';
  html += '<li>签到管理弹窗中仅显示"未达标"标签，无删除按钮</li>';
  html += '<li>场次统计计数：主播 / 已签到 / 未达标 / 无效 四类分别计数；场次签到占比吸附为 0% 的人员计入「无效」，字体与背景置灰展示</li>';
  html += '</ul>';

  // 6. 无效场次治理与自动结束
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">6. 无效场次治理与自动结束</h4>';
  html += '<p style="margin:4px 0 8px;font-size:12px;color:#555">无效场次（驻留误建 / 空场 / 无达标）会被及时取消，避免占用并阻塞后续真实开播：</p>';
  html += '<ul style="margin:0 0 8px;padding-left:20px">';
  html += '<li>建场 10 分钟后，除主播外没有任何人进入过 → 自动取消（no_participants）</li>';
  html += '<li>主播离开频道持续 10 分钟 → 自动取消（streamer_absent）</li>';
  html += '<li>场次进行 30 分钟后仍无任何达标成员（含主播 + 1 陪玩未达标）→ 自动取消（invalid）</li>';
  html += '<li>同一频道 / 同一主播出现多个活跃场次 → 只保留最新，其余自动取消（duplicate）</li>';
  html += '<li>被取消的场次 30 分钟内不触发兜底推定建场（防循环）</li>';
  html += '<li>到期自动结束：场次创建时记录 auto_end_at，到时自动结束，飞书推送含全量签到人数、每人在线分钟与参与占比</li>';
  html += '</ul>';

  // 7. 数据源
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">7. 数据源</h4>';
  html += '<table style="width:100%;border-collapse:collapse;margin:4px 0 8px;font-size:12px">';
  html += '<tr style="background:#f5f5f5"><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">表</th><th style="padding:4px 8px;border:1px solid #ddd;text-align:left">用途</th></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">sessions</td><td style="padding:4px 8px;border:1px solid #ddd">场次信息（频道、主播、时间、状态）</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">checkins</td><td style="padding:4px 8px;border:1px solid #ddd">签到记录（达标用户）</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">voice_sessions</td><td style="padding:4px 8px;border:1px solid #ddd">语音会话（所有进频道的人，含未达标）</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">user_nicknames</td><td style="padding:4px 8px;border:1px solid #ddd">Discord 昵称缓存（user_id → 昵称）</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">streamer_cache</td><td style="padding:4px 8px;border:1px solid #ddd">主播别名映射（别名 → user_id）</td></tr>';
  html += '<tr><td style="padding:4px 8px;border:1px solid #ddd">live_employees（员工库）</td><td style="padding:4px 8px;border:1px solid #ddd">员工信息，含主播岗位的 Discord 昵称</td></tr>';

  html += '</table>';


  // 8. 语音记录初始化
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">8. 语音记录初始化</h4>';
  html += '<p style="margin:4px 0 8px;font-size:12px;color:#555">解决的问题：场次正在进行中，Bot 才启动场次记录（如 Bot 崩溃重启、Bot 刚部署等），导致已在语音频道内的人员没有 join_time 记录。追溯修正时需要这些人的进入时间来校准场次开启时间。同时排除上一场次滞留未退出的人员，防止错误校准。</p>';
  html += '<p style="color:#d32f2f;font-size:12px;margin:4px 0 8px">⚠ 不能真正解决的场景：Bot 崩溃重启后，重启前已存在的场次——成员 join_time 被设为重启时间，不是真实进入时间，追溯修正仍不准。因为 Discord API 不提供成员进入频道的历史时间。</p>';
  html += '<p style="margin:4px 0 8px;font-size:12px;color:#555">真实解决的场景：Bot 启动后新创建的场次——所有成员的 join_time 从启动/进入时刻开始记录，数据准确，追溯修正有效。</p>';
  html += '<ul style="margin:0 0 8px;padding-left:20px">';
  html += '<li>Bot 启动时，遍历所有语音频道所有成员，记录 voice_sessions（join_time = 启动时间）</li>';
  html += '<li>用户进出频道时，on_voice_state_update 实时记录真实进入/离开时间</li>';
  html += '<li>主播进入频道时自动创建场次，不再覆盖现有成员的 voice_sessions</li>';
  html += '<li>启动初始化后创建的场次才具备准确的时间数据，追溯修正才有意义</li>';
  html += '</ul>';

  // 9. 追溯修正场次开启时间
  html += '<h4 style="color:#1976d2;margin:12px 0 6px">9. 追溯修正场次开启时间</h4>';
  html += '<p style="margin:4px 0 8px;font-size:12px;color:#555">解决的问题：场次创建时 start_time 记录的是 Bot 创建时间，但主播/成员可能更早就在频道中。需要根据 voice_sessions 中首个非滞留成员的进入时间校准 start_time，使场次时间反映实际工作时长。</p>';
  html += '<p style="margin:4px 0 8px">点击场次卡片的 <i class="fas fa-history"></i> 按钮触发：</p>';
  html += '<ol style="margin:0 0 8px;padding-left:20px">';
  html += '<li>查询场次期间 voice_sessions 中所有人的首次进入时间</li>';
  html += '<li>查询本频道上一场次的结束时间（prev_end_time）</li>';
  html += '<li>跳过主播（creator），跳过滞留用户（join_time < prev_end_time，即上一场次遗留未退出）</li>';
  html += '<li>取首个非主播、非滞留用户的 join_time 作为 new_start</li>';
  html += '<li>如果 new_start 早于当前 start_time，则更新</li>';
  html += '</ol>';
  html += '<p style="color:#d32f2f;font-size:12px;margin:4px 0 8px">⚠ 局限性：仅对 Bot 正常启动后创建的场次有效。Bot 崩溃重启后、重启前已存在的场次无法修正——join_time 是重启时间，不是真实进入时间。</p>';
  html += '<p style="margin:4px 0 8px;font-size:12px">滞留用户判定：join_time < 上一场次 end_time → 该用户从上一场次遗留至今，不作为校准依据。</p>';


  html += '<p style="color:#999;font-size:11px;border-top:1px solid #eee;padding-top:8px;margin-top:8px">更新于 2026-08-28</p>';
  html += '</div></div></div>';

  var div = document.createElement('div');
  div.id = 'checkinHelpModal';
  div.innerHTML = html;
  document.body.appendChild(div);
}

function closeCheckinHelp() {
  var el = document.getElementById('checkinHelpModal');
  if (el) el.remove();
}

/* ================= 消息中心 inbox（承接 staff_watch/reconcile 同步消息） ================= */

async function refreshInboxBadge() {
  var el = document.getElementById('inboxBadge');
  if (!el) return;
  try {
    var data = await api('inbox?status=pending');
    var n = (data && data.pending_count) || 0;
    el.style.display = n > 0 ? 'inline-block' : 'none';
    el.textContent = n > 99 ? '99+' : n;
  } catch (e) { /* 后端未就绪时静默 */ }
}

async function triggerStaffWatch() {
  // 员工页「同步员工管理信息」按钮：手动触发 staff_watch → 消息中心（幂等）
  if (!confirm('从源头（live_player/staff_info）同步员工管理信息？\n\n新员工 → 待建档，离职标记 → 待确认，写入消息中心（每日 04:50 自动跑同款）。')) return;
  var btn = document.getElementById('staffWatchBtn');
  if (btn) btn.disabled = true;
  try {
    var d = await api('sync/staff-watch', { method: 'POST', json: {} });
    showToast('同步完成：新员工 ' + d.new_employees + '，疑似离职 ' + d.offboard + '，新增消息 ' + d.inbox_added + ' 条', 'success');
    refreshInboxBadge();
  } catch (e) {
    showToast('同步失败：' + e.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function renderInboxPage() {
  refreshInboxBadge();
  var main = $('#adminMain');
  main.innerHTML = '';

  var bar = document.createElement('div');
  bar.className = 'filter-bar';
  var sel = document.createElement('select');
  sel.style.width = '140px';
  var opts = [['pending', '待处理'], ['all', '全部'], ['done', '已处理'], ['dismissed', '已忽略']];
  opts.forEach(function(o) {
    var op = document.createElement('option');
    op.value = o[0]; op.textContent = o[1];
    sel.appendChild(op);
  });
  sel.value = 'pending';
  sel.onchange = function() { loadInboxList(sel.value); };
  bar.appendChild(sel);
  bar.appendChild((function() {
    var sp = document.createElement('span');
    sp.id = 'inboxHint';
    sp.style.cssText = 'font-size:11px;color:#999;margin-left:8px';
    sp.textContent = '每日 04:50 staff 源头对账 + 20:05 uid 对账自动落库；处理后不浮回待办';
    return sp;
  })());
  main.appendChild(bar);

  var wrap = document.createElement('div');
  wrap.id = 'inboxList';
  wrap.style.cssText = 'padding:12px;background:#fafafa;border:1px solid #eee;border-radius:6px;min-height:300px';
  wrap.innerHTML = '<div style="color:#999;font-size:12px;padding:8px">加载中...</div>';
  main.appendChild(wrap);
  loadInboxList('pending');
}

var _inboxStatus = 'pending';

async function loadInboxList(status) {
  _inboxStatus = status || 'pending';
  var box = document.getElementById('inboxList');
  if (!box) return;
  box.innerHTML = '<div style="color:#999;font-size:12px;padding:8px">加载中...</div>';
  try {
    var data = await api('inbox?status=' + encodeURIComponent(_inboxStatus));
    renderInboxList(data || { items: [], pending_count: 0 });
  } catch (e) {
    box.innerHTML = '<div style="color:#dc2626;font-size:12px;padding:8px">加载失败: ' + escHtml(e.message) + '</div>';
  }
}

var INBOX_SOURCE_LABEL = { staff_watch: 'staff 源头对账', reconcile: 'uid 对账' };
var INBOX_CAT_LABEL = {
  new_employee: '新员工', offboard_suspect: '疑似离职', transfer_suspect: '待确认转正',
  unclaimed_uid: '未认领 uid', rename: '改名/新昵称', stale_id: '疑似过期 ID',
  field_update: '字段有更新'
};

function inboxLinkHtml(link_hint) {
  if (link_hint === 'claim_page') {
    return '<button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#1e40af;background:#dbeafe;border-color:#bfdbfe" onclick="openClaimManager()">去认领</button>';
  }
  if (link_hint === 'employee_new') {
    return '<button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#065f46;background:#d1fae5;border-color:#a7f3d0" onclick="switchModule(\'live_employees\')">去员工表建档</button>';
  }
  if (link_hint === 'employee_edit') {
    return '<button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#92400e;background:#fef3c7;border-color:#fde68a" onclick="switchModule(\'live_employees\')">去员工表核实</button>';
  }
  return '';
}

function renderInboxList(data) {
  var box = document.getElementById('inboxList');
  if (!box) return;
  var items = data.items || [];
  var html = '';
  html += '<div style="font-size:12px;margin-bottom:8px">';
  html += '<b>' + (data.pending_count || 0) + '</b> 条待处理<span style="color:#999">（共 ' + data.total + ' 条）</span></div>';
  if (!items.length) {
    html += '<div style="color:#16a34a;font-size:12px;padding:20px;text-align:center">✅ ' +
      (_inboxStatus === 'pending' ? '没有待处理消息' : '该状态下无消息') + '</div>';
    box.innerHTML = html;
    return;
  }
  html += '<table style="width:100%;border-collapse:collapse;font-size:12px">';
  html += '<tr style="background:#f3f4f6">';
  html += '<th style="padding:6px;border:1px solid #e5e7eb;text-align:left;width:110px">来源</th>';
  html += '<th style="padding:6px;border:1px solid #e5e7eb;text-align:left;width:70px">类别</th>';
  html += '<th style="padding:6px;border:1px solid #e5e7eb;text-align:left">内容</th>';
  html += '<th style="padding:6px;border:1px solid #e5e7eb;text-align:left;width:130px">时间</th>';
  html += '<th style="padding:6px;border:1px solid #e5e7eb;text-align:left;width:190px">操作</th>';
  html += '</tr>';
  items.forEach(function(it) {
    var isPending = it.status === 'pending';
    var badge = '';
    if (it.category === 'new_employee') badge = '<span style="background:#dcfce7;color:#166534;border-radius:3px;padding:0 5px;font-size:10px">待建档</span>';
    else if (it.category === 'offboard_suspect' || it.category === 'transfer_suspect') badge = '<span style="background:#fef3c7;color:#92400e;border-radius:3px;padding:0 5px;font-size:10px">待确认</span>';
    else if (isPending) badge = '<span style="background:#fee2e2;color:#991b1b;border-radius:3px;padding:0 5px;font-size:10px">待处理</span>';
    html += '<tr style="' + (isPending ? 'background:#fff' : 'opacity:.6') + '">';
    html += '<td style="padding:6px;border:1px solid #eee">' + escHtml(INBOX_SOURCE_LABEL[it.source] || it.source) + '</td>';
    html += '<td style="padding:6px;border:1px solid #eee">' + escHtml(INBOX_CAT_LABEL[it.category] || it.category) + '<br>' + badge + '</td>';
    html += '<td style="padding:6px;border:1px solid #eee"><b>' + escHtml(it.title) + '</b><br><span style="color:#666;font-size:11px">' + escHtml(it.detail || '') + '</span></td>';
    html += '<td style="padding:6px;border:1px solid #eee;font-size:11px;color:#555">' + escHtml(it.created_at || '') + '</td>';
    html += '<td style="padding:6px;border:1px solid #eee;white-space:nowrap">';
    html += inboxLinkHtml(it.link_hint);
    if (isPending && it.category === 'field_update') {
      var empNo = (it.title || '').split(/[：:\s]+/)[1] || '';
      html += ' <button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#1e40af;background:#dbeafe;border-color:#bfdbfe" onclick="openFieldDiff(' + it.id + ',\'' + empNo + '\')">比对处理</button>';
    }
    if (isPending) {
      html += ' <button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#065f46;background:#d1fae5;border-color:#a7f3d0" onclick="inboxMark(' + it.id + ',\'done\')">已完成</button>';
      html += ' <button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#6b7280;background:#f3f4f6;border-color:#d1d5db" onclick="inboxMark(' + it.id + ',\'dismissed\')">忽略</button>';
    } else {
      html += '<span style="color:#999;font-size:10px">' + (it.resolved_by ? (it.resolved_by + ' · ' + (it.resolved_at || '')) : '') + '</span>';
    }
    html += '</td></tr>';
  });
  html += '</table>';
  box.innerHTML = html;
}

async function inboxMark(id, status) {
  try {
    await api('inbox/' + id + '/status', { method: 'POST', json: { status: status } });
    showToast(status === 'done' ? '已标记完成' : '已忽略', 'success');
    loadInboxList(_inboxStatus);
    refreshInboxBadge();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

/* 字段更新「比对处理」：逐字段 MA vs 源，选择用哪个值，确认后写回档案并销项 */
async function openFieldDiff(inboxId, empNo) {
  if (!empNo) { showToast('无法从标题解析员工编号', 'error'); return; }
  let detail;
  try {
    detail = await api('source/staff/' + empNo);
  } catch (e) {
    showToast('获取源数据失败：' + e.message, 'error');
    return;
  }
  const diffs = detail.field_diff || [];
  if (!diffs.length) {
    showToast('当前已与源一致，自动销项', 'success');
    inboxMark(inboxId, 'done');
    return;
  }
  if (!detail.ma_id) { showToast('MA 无此员工档案', 'error'); return; }

  // 弹层
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center';
  const box = document.createElement('div');
  box.style.cssText = 'background:#fff;border-radius:12px;width:640px;max-height:82vh;overflow:auto;padding:18px 20px;font-size:13px';
  box.innerHTML = '<div style="font-weight:700;font-size:15px;margin-bottom:4px">字段比对：' + escHtml(empNo) + ' ' + escHtml(detail.nick_name || detail.name_vn || '') +
    '</div><div style="color:#6b7280;font-size:12px;margin-bottom:12px">逐字段选择采用值（默认保留 MA 现值），确认后写回员工档案</div>';

  const choices = [];  // {field, label, src, radio}
  const tbl = document.createElement('table');
  tbl.style.cssText = 'width:100%;border-collapse:collapse';
  tbl.innerHTML = '<tr style="background:#f3f4f6;text-align:left">' +
    '<th style="padding:6px 8px;border:1px solid #e5e7eb;width:90px">字段</th>' +
    '<th style="padding:6px 8px;border:1px solid #e5e7eb">MA 现值</th>' +
    '<th style="padding:6px 8px;border:1px solid #e5e7eb">源值</th>' +
    '<th style="padding:6px 8px;border:1px solid #e5e7eb;width:150px">采用</th></tr>';
  diffs.forEach(function(d) {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td');
    td1.style.cssText = 'padding:6px 8px;border:1px solid #eee;font-weight:600';
    td1.textContent = d.label;
    const td2 = document.createElement('td');
    td2.style.cssText = 'padding:6px 8px;border:1px solid #eee;color:#374151';
    td2.textContent = d.ma || '（空）';
    const td3 = document.createElement('td');
    td3.style.cssText = 'padding:6px 8px;border:1px solid #eee;color:#1d4ed8';
    td3.textContent = d.src;
    const td4 = document.createElement('td');
    td4.style.cssText = 'padding:6px 8px;border:1px solid #eee;white-space:nowrap';
    const name = 'fd_' + d.field;
    td4.innerHTML = '<label style="margin-right:8px;cursor:pointer"><input type="radio" name="' + name + '" value="keep" checked> 保留MA</label>' +
      '<label style="cursor:pointer"><input type="radio" name="' + name + '" value="src"> 用源值</label>';
    tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3); tr.appendChild(td4);
    tbl.appendChild(tr);
    choices.push({ field: d.field, src: d.src, name: name });
  });
  box.appendChild(tbl);

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'margin-top:14px;text-align:right;display:flex;gap:8px;justify-content:flex-end';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn btn-sm';
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', () => overlay.remove());
  const okBtn = document.createElement('button');
  okBtn.className = 'btn btn-sm btn-primary';
  okBtn.textContent = '确认并写回';
  okBtn.addEventListener('click', async () => {
    const payload = {};
    let n = 0;
    choices.forEach(c => {
      const r = box.querySelector('input[name="' + c.name + '"]:checked');
      if (r && r.value === 'src') { payload[c.field] = c.src; n++; }
    });
    if (!n) { showToast('全部保留 MA 现值，直接销项', 'success'); inboxMark(inboxId, 'done'); overlay.remove(); return; }
    okBtn.disabled = true; okBtn.textContent = '写入中…';
    try {
      await api('live_employees/' + detail.ma_id, { method: 'PUT', json: payload });
      showToast('已写回 ' + n + ' 个字段', 'success');
      overlay.remove();
      inboxMark(inboxId, 'done');
    } catch (e) {
      showToast('写回失败：' + e.message, 'error');
      okBtn.disabled = false; okBtn.textContent = '确认并写回';
    }
  });
  btnRow.appendChild(cancelBtn); btnRow.appendChild(okBtn);
  box.appendChild(btnRow);
  overlay.appendChild(box);
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
}


/* ================= 启动 ================= */

(async function init() {
  try {
    const data = await api('me');
    if (data && data.username) {
      state.username = data.username;
      state.role = data.role || '';
      enterPortal();
      return;
    }
  } catch (e) { /* 未登录 */ }
  showView('loginView');
})();

// ========== 待认领人员（C' 方案③修复层：绑定/排除，与每日对账推送同口径。无「外聘」概念，全站移除） ==========
async function openClaimManager() {
  var html = '<div class="modal-overlay" onclick="closeClaimManager()"></div>';
  html += '<div class="modal-content" style="max-width:760px;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:300;max-height:85vh;display:flex;flex-direction:column">';
  html += '<div class="modal-header" style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#f8f9fa;border-radius:6px 6px 0 0;font-weight:600"><span><i class="fas fa-user-tag"></i> 待认领人员 <span style="font-size:10px;color:#999;font-weight:400">口径与每日对账推送一致；操作即时生效并记审计</span></span><button type="button" class="modal-close" onclick="closeClaimManager()" style="font-size:18px;background:none;border:none;cursor:pointer">&times;</button></div>';
  html += '<div id="claimBody" style="flex:1;overflow-y:auto;padding:12px;background:#fafafa;font-size:12px"><div style="color:#999">加载中...</div></div>';
  html += '</div>';
  var overlay = document.createElement('div');
  overlay.id = 'claimOverlay';
  overlay.innerHTML = html;
  overlay.style.cssText = 'position:fixed;inset:0;z-index:300';
  document.body.appendChild(overlay);
  await loadClaimPending();
}

function closeClaimManager() {
  var el = document.getElementById('claimOverlay');
  if (el) el.remove();
}

async function loadClaimPending() {
  var box = document.getElementById('claimBody');
  if (!box) return;
  box.innerHTML = '<div style="color:#999;font-size:12px;padding:8px">加载中...</div>';
  try {
    var data = await api('claim/pending');
    var empList = [];
    try {
      empList = await api('options/live_employees') || [];
    } catch (e) { /* 下拉为空时仅影响绑定操作 */ }
    renderClaimList(data || {}, empList);
  } catch (e) {
    box.innerHTML = '<div style="color:#dc2626;font-size:12px;padding:8px">加载失败: ' + escHtml(e.message) + '</div>';
  }
}

function renderClaimList(data, empList) {
  var box = document.getElementById('claimBody');
  if (!box) return;
  var html = '';
  var unclaimed = data.unclaimed || [], renamed = data.renamed || [], stale = data.stale || [];

  html += '<div style="font-weight:600;margin-bottom:6px;color:#991b1b">🔴 未认领 uid（' + unclaimed.length + '）</div>';
  if (!unclaimed.length) {
    html += '<div style="color:#16a34a;font-size:12px;margin-bottom:12px">✅ 近 7 天无未认领 uid</div>';
  } else {
    html += '<table style="width:100%;border-collapse:collapse;margin-bottom:12px">';
    html += '<tr style="background:#f3f4f6"><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">uid</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">最近昵称</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">活动</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">参与场次</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">操作</th></tr>';
    unclaimed.forEach(function(u) {
      var uid6 = String(u.user_id).slice(-6);
      html += '<tr>';
      html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px"><code style="font-size:10px">' + escHtml(u.user_id) + '</code></td>';
      html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + escHtml(u.nickname || '（无昵称）') + '<br><span style="color:#999;font-size:10px">最近 ' + escHtml(u.last_seen || '') + '</span></td>';
      html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">签到' + u.checkins + '次<br>语音' + u.voice_minutes + 'min</td>';
      html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + sessCell(u.sessions) + '</td>';
      html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;white-space:nowrap">';
      html += '<select id="claimEmp_' + u.user_id + '" style="font-size:11px;padding:1px 2px;max-width:150px">';
      html += '<option value="">绑定到员工...</option>';
      empList.forEach(function(e) { html += '<option value="' + escHtml(e.id) + '">' + escHtml(e.label) + '</option>'; });
      html += '</select>';
      html += ' <button class="btn btn-sm btn-write" style="font-size:10px;padding:1px 6px;color:#1e40af;background:#dbeafe;border-color:#bfdbfe" onclick="claimBind(\'' + u.user_id + '\',\'' + escHtml(u.nickname || '').replace(/'/g, "\\'") + '\')">' + t('绑定') + '</button>';
      html += ' <button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#6b7280;background:#f3f4f6;border-color:#d1d5db" onclick="claimExclude(\'' + u.user_id + '\',\'' + escHtml(u.nickname || '').replace(/'/g, "\\'") + '\')">' + t('排除') + '</button>';
      html += '</td></tr>';
    });
    html += '</table>';
  }

  html += '<div style="font-weight:600;margin:8px 0 6px;color:#92400e">🟡 改名/新昵称（' + renamed.length + '）<span style="font-weight:400;font-size:10px;color:#999">已知 uid 使用了映射表外的名字，仅需留意</span></div>';
  if (renamed.length) {
    renamed.forEach(function(u) {
      html += '<div style="padding:3px 6px;border-bottom:1px solid #f0f0f0;font-size:11px">ID <code style="font-size:10px">' + escHtml(u.user_id) + '</code> ' + escHtml(u.nickname) + ' <span style="color:#999">（映射：' + escHtml(u.mapped_to) + '）</span></div>';
    });
  } else {
    html += '<div style="color:#999;font-size:11px;margin-bottom:8px">无</div>';
  }

  html += '<div style="font-weight:600;margin:8px 0 6px;color:#6b7280">⚪ 疑似过期 ID（' + stale.length + '）<span style="font-weight:400;font-size:10px;color:#999">映射在库但 14 天无活动。确认换号后把【新 uid 追加】到该员工（待认领区绑定），旧 uid 必须保留——历史签到/语音记录靠它识别</span></div>';
  if (stale.length) {
    stale.forEach(function(u) {
      var nickCur = u.nickname || '（无昵称）';
      var nickOld = (u.old_nickname && u.old_nickname !== u.nickname) ? ('老昵称：' + u.old_nickname) : '';
      html += '<div style="padding:3px 6px;border-bottom:1px solid #f0f0f0;font-size:11px">';
      html += 'ID <code style="font-size:10px">' + escHtml(u.user_id) + '</code>';
      html += ' 当前昵称：' + escHtml(nickCur);
      if (nickOld) html += ' <span style="color:#999">（' + escHtml(nickOld) + '）</span>';
      html += ' → 映射 ' + escHtml(u.mapped_to) + ' <span style="color:#999">最近活动 ' + escHtml(u.last_seen || '无') + '</span>';
      html += '</div>';
    });
  } else {
    html += '<div style="color:#999;font-size:11px">无</div>';
  }
  // 本次会话已绑定记录（绑定后 uid 进入已知集合不再告警，本地保留确认信息）
  var bound = window._claimBound || [];
  if (bound.length) {
    html += '<div style="font-weight:600;margin:8px 0 6px;color:#16a34a">✅ 本次已绑定（' + bound.length + '）</div>';
    bound.forEach(function(b) {
      html += '<div style="padding:3px 6px;border-bottom:1px solid #d1fae5;background:#f0fdf4;font-size:11px">';
      html += 'ID <code style="font-size:10px">' + escHtml(b.uid) + '</code>';
      html += ' ' + escHtml(b.nickname || '') + ' → ' + escHtml(b.emp_no);
      html += ' <span style="color:#999">已写入该员工 discord_user_id</span></div>';
    });
  }
  box.innerHTML = html;
}

async function claimBind(uid, nickname) {
  var sel = document.getElementById('claimEmp_' + uid);
  var empNo = sel ? sel.value : '';
  if (!empNo) { showToast('请先选择员工', 'error'); return; }
  if (!confirm('将 ID ' + uid + ' ' + (nickname || '') + ' 绑定到员工 ' + empNo + '？\n\n写入 live_employees.discord_user_id（只增不改），记审计。')) return;
  try {
    await api('claim/bind', { method: 'POST', json: { user_id: uid, emp_no: empNo, nickname: nickname } });
    showToast('已绑定 ' + empNo, 'success');
    // 本地保留已绑定记录（uid 已进已知集合，重新拉取将不再出现，但需可见可回溯）
    if (!window._claimBound) window._claimBound = [];
    window._claimBound.push({ uid: uid, nickname: nickname || '', emp_no: empNo });
    await loadClaimPending();
  } catch (e) { showToast('绑定失败: ' + e.message, 'error'); }
}

async function claimExclude(uid, nickname) {
  if (!confirm('将 #' + String(uid).slice(-6) + ' ' + (nickname || '') + ' 加入排除名单？\n\n对账与展示均不再出现（写入 excluded_user_ids）。')) return;
  try {
    await api('claim/exclude', { method: 'POST', json: { user_id: uid } });
    showToast('已排除', 'success');
    await loadClaimPending();
  } catch (e) { showToast('排除失败: ' + e.message, 'error'); }
}

// ========== Discord 绑定管理（方案 A 独立模块：待绑定 + 已绑定全量） ==========
var _bindingTab = 'tab1';
var _bindingSearch = '';
var _bindingCache = null;  // { unclaimed:[], bound:[], empList:[] }
var _bindingEmp = [];      // /api/binding/employees 富信息员工列表（选择器数据源）
var _bindingEmpSel = {};   // uid -> emp_no（Tab1 每行当前选定员工）

async function renderBindingPage() {
  $('#adminModuleTitle').textContent = t('Discord 绑定');
  var main = $('#adminMain');
  main.innerHTML = '';
  var bar = document.createElement('div');
  bar.className = 'filter-bar';
  bar.innerHTML = ''
    + '<button type="button" class="btn ' + (_bindingTab === 'tab1' ? 'btn-primary' : 'btn-outline') + '" onclick="bindingSwitchTab(\'tab1\')" style="font-size:12px">' + t('待绑定') + '</button>'
    + ' <button type="button" class="btn ' + (_bindingTab === 'tab2' ? 'btn-primary' : 'btn-outline') + '" onclick="bindingSwitchTab(\'tab2\')" style="font-size:12px">' + t('已绑定全量') + '</button>'
    + ' <input id="bindingSearch" placeholder="' + t('搜索 uid 尾号 / 昵称 / 归属') + '" value="' + escHtml(_bindingSearch) + '" style="margin-left:10px;padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px;width:220px" oninput="bindingOnSearch(this.value)">'
    + ' <button class="btn btn-sm" onclick="bindingReload()" style="font-size:11px"><i class="fas fa-sync"></i> 刷新</button>'
    + ' <span id="bindingHint" style="font-size:11px;color:#999;margin-left:8px"></span>';
  main.appendChild(bar);
  var wrap = document.createElement('div');
  wrap.id = 'bindingBody';
  wrap.style.marginTop = '10px';
  main.appendChild(wrap);
  await bindingLoad();
}

function bindingSwitchTab(tab) {
  _bindingTab = tab;
  $('#bindingSearch').value = '';
  _bindingSearch = '';
  var bar = document.querySelector('#adminMain .filter-bar');
  if (bar) {
    var btns = bar.querySelectorAll('button[onclick^="bindingSwitchTab"]');
    btns.forEach(function(b) {
      b.className = 'btn ' + (b.getAttribute('onclick').indexOf(tab) >= 0 ? 'btn-primary' : 'btn-outline');
    });
  }
  bindingRenderBody();
}

function bindingOnSearch(v) {
  _bindingSearch = (v || '').trim();
  bindingRenderBody();
}

function bindingReload() {
  bindingLoad();
}

async function bindingLoad() {
  var box = $('#bindingBody') || $('#bindingBodyFallback');
  var hint = document.getElementById('bindingHint');
  if (hint) hint.textContent = '加载中...';
  try {
    var empList = [];
    try { empList = await api('binding/employees') || []; } catch(e) {}
    var pet = await api('claim/pending');
    var bd = await api('binding/list');
    _bindingEmp = empList;
    _bindingCache = {
      unclaimed: (pet && pet.unclaimed) || [],
      renamed: (pet && pet.renamed) || [],
      stale: (pet && pet.stale) || [],
      bound: (bd && bd.bound) || []
    };
    if (hint) hint.textContent = '待认领 ' + _bindingCache.unclaimed.length + ' ｜ 已绑定 ' + _bindingCache.bound.length;
    bindingRenderBody();
  } catch (e) {
    if (hint) hint.textContent = '加载失败: ' + e.message;
  }
}

function bindingFilter(list) {
  if (!_bindingSearch) return list;
  var q = _bindingSearch.toLowerCase();
  return list.filter(function(x) {
    return String(x.user_id).toLowerCase().indexOf(q) >= 0
      || String(x.nickname || '').toLowerCase().indexOf(q) >= 0
      || String(x.discord_name || '').toLowerCase().indexOf(q) >= 0
      || String(x.owner || x.mapped_to || '').toLowerCase().indexOf(q) >= 0;
  });
}

function bindingRenderBody() {
  var wrap = document.getElementById('bindingBody');
  if (!wrap) return;
  var data = _bindingCache || { unclaimed: [], bound: [] };
  if (_bindingTab === 'tab1') {
    var ul = bindingFilter(data.unclaimed || []);
    var html = '';
    // 改名/新昵称告警（reconcile.renamed：已知 uid 近 7 天昵称不在历史名字集合）
    var rn = data.renamed || [];
    if (rn.length) {
      html += '<div style="font-weight:600;margin:4px 0 6px;color:#92400e">🟡 改名/新昵称（' + rn.length + '）<span style="font-weight:400;font-size:10px;color:#999">已知 uid 使用了映射外的名字，注意可能是改昵称或换人</span></div>';
      html += '<table style="width:100%;border-collapse:collapse;margin-bottom:12px;background:#fffbeb">';
      html += '<tr style="background:#fef3c7"><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">uid</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">当前昵称</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">原昵称</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">归属员工</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">最近活跃</th></tr>';
      for (var ri=0;ri<rn.length;ri++) {
        var r0 = rn[ri];
        html += '<tr><td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px"><code style="font-size:10px">' + escHtml(r0.user_id) + '</code></td>';
        html += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px;font-weight:600">' + escHtml(r0.nickname || '') + '</td>';
        html += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px">' + escHtml(r0.prev_nickname || '—') + '</td>';
        html += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px">' + empLabelText(r0.mapped_to || '') + '</td>';
        html += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px">' + escHtml(r0.last_seen || '') + '</td></tr>';
      }
      html += '</table>';
    }
    html += '<div style="font-weight:600;margin:4px 0 6px;color:#991b1b">🔴 待认领 uid（' + (data.unclaimed||[]).length + '）</div>';
    if (!ul.length) {
      html += '<div style="color:#16a34a;font-size:12px;margin-bottom:10px">✅ 暂无未认领 uid</div>';
    } else {
      html += '<table style="width:100%;border-collapse:collapse;margin-bottom:12px;background:#fff">';
      html += '<tr style="background:#f3f4f6"><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">uid</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">昵称</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">活动</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">参与场次</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">操作</th></tr>';
      for (var i=0;i<ul.length;i++) {
        var u = ul[i];
        html += '<tr>';
        html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px"><code style="font-size:10px">' + escHtml(u.user_id) + '</code></td>';
        html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + escHtml(u.nickname || '') + '<br><span style="color:#999;font-size:10px">最近 ' + escHtml(u.last_seen || '') + '</span></td>';
        html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">签' + u.checkins + ' / 语' + u.voice_minutes + 'min</td>';
        html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + sessCell(u.sessions) + '</td>';
        html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;white-space:nowrap">';
        var selEmp = _bindingEmpSel[u.user_id];
        var selLabel = selEmp ? empLabelText(selEmp) : '';
        html += '<span id="bindEmpTag_' + u.user_id + '" style="font-size:10px;display:inline-block;margin-right:4px;color:#1e40af">' + (selLabel ? '已选：' + escHtml(selLabel) : '未选员工') + '</span> ';
        html += '<button class="btn btn-sm" style="font-size:10px;padding:1px 6px;color:#1e40af;background:#dbeafe;border-color:#bfdbfe" onclick="openBindingEmpPicker(\'' + u.user_id + '\',\'' + escHtml(u.nickname||'').replace(/'/g,"\\'") + '\')">选员工</button>';
        html += ' <button class="btn btn-sm btn-write" style="font-size:10px;padding:1px 6px;color:#166534;background:#dcfce7;border-color:#bbf7d0" onclick="bindingDoBind(\'' + u.user_id + '\',\'' + escHtml(u.nickname||'').replace(/'/g,"\\'") + '\')">' + t('绑定') + '</button>';
        html += ' <button class="btn btn-sm btn-write" style="font-size:10px;padding:1px 6px;color:#6b7280;background:#f3f4f6;border-color:#d1d5db" onclick="bindingDoExclude(\'' + u.user_id + '\',\'' + escHtml(u.nickname||'').replace(/'/g,"\\'") + '\')">' + t('排除') + '</button>';
        html += '</td></tr>';
      }
      html += '</table>';
    }
    wrap.innerHTML = html;
  } else {
    var list2 = bindingFilter(data.bound || []);
    var grouped = {};  // uid -> {user_id, sources:[...], owners:set, discord_name}
    (list2 || []).forEach(function(b){
      if (!grouped[b.user_id]) grouped[b.user_id] = { user_id: b.user_id, sources: [], owners: {}, discord_name: '' };
      grouped[b.user_id].sources.push({ source: b.source, owner_key: b.owner_key, owner: b.owner });
      grouped[b.user_id].owners[b.norm_owner || b.owner_key] = 1;
      if (!grouped[b.user_id].discord_name && b.discord_name) grouped[b.user_id].discord_name = b.discord_name;
    });
    var gArr = Object.keys(grouped).map(function(k){ return grouped[k]; });
    var html2 = '';
    // 改名/新昵称告警（与 Tab1 同口径）
    var rn2 = data.renamed || [];
    if (rn2.length) {
      html2 += '<div style="font-weight:600;margin:4px 0 6px;color:#92400e">🟡 改名/新昵称（' + rn2.length + '）<span style="font-weight:400;font-size:10px;color:#999">已知 uid 使用了映射外的名字，注意可能是改昵称或换人</span></div>';
      html2 += '<table style="width:100%;border-collapse:collapse;margin-bottom:12px;background:#fffbeb">';
      html2 += '<tr style="background:#fef3c7"><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">uid</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">当前昵称</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">原昵称</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">归属员工</th><th style="padding:4px 6px;border:1px solid #fde68a;text-align:left;font-size:11px">最近活跃</th></tr>';
      for (var rj=0;rj<rn2.length;rj++) {
        var r1 = rn2[rj];
        html2 += '<tr><td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px"><code style="font-size:10px">' + escHtml(r1.user_id) + '</code></td>';
        html2 += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px;font-weight:600">' + escHtml(r1.nickname || '') + '</td>';
        html2 += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px">' + escHtml(r1.prev_nickname || '—') + '</td>';
        html2 += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px">' + empLabelText(r1.mapped_to || '') + '</td>';
        html2 += '<td style="padding:4px 6px;border:1px solid #fde68a;font-size:11px">' + escHtml(r1.last_seen || '') + '</td></tr>';
      }
      html2 += '</table>';
    }
    html2 += '<div style="font-weight:600;margin:4px 0 6px;color:#1e40af">🔗 已绑定 uid（按 uid 合并，' + data.bound.length + ' 条来源 → ' + gArr.length + ' 个 uid）</div>';
    html2 += '<table style="width:100%;border-collapse:collapse;background:#fff">';
    html2 += '<tr style="background:#f3f4f6"><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">uid</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">Discord昵称</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">归属</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">来源</th><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">操作</th></tr>';
    for (var k=0;k<gArr.length;k++) {
      var g = gArr[k];
      var b0 = g.sources[0];
      var conflict = Object.keys(g.owners).length > 1;
      html2 += '<tr' + (conflict ? ' style="background:#fef2f2"' : '') + '>';
      html2 += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px"><code style="font-size:10px">' + escHtml(g.user_id) + '</code>' + (conflict ? '<br><span style="color:#b91c1c;font-size:10px;font-weight:700">⚠ 冲突：多归属</span>' : '') + '</td>';
      html2 += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + escHtml(g.discord_name || '') + '</td>';
      html2 += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + (conflict ? escHtml(g.sources.map(function(s){return s.owner;}).join(' ｜ ')) : ownerLabel(b0)) + '</td>';
      html2 += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + g.sources.map(function(s){ return escHtml(srcCell(s)); }).join('<br>') + '</td>';
      html2 += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;white-space:nowrap">';
      html2 += ' <button class="btn btn-sm btn-write" style="font-size:10px;padding:1px 6px;color:#b91c1c;background:#fee2e2;border-color:#fecaca" onclick="bindingDoUnbindGroup(\'' + g.user_id + '\',' + JSON.stringify(g.sources) + ')">' + t('解绑') + '</button>';
      html2 += '</td></tr>';
    }
    html2 += '</table>';
    wrap.innerHTML = html2;
  }
}

function srcCell(b) {
  var m = { 'live_employees.discord_id':'员工·discord_id', 'live_employees.discord_user_id':'员工·discord_user_id', 'player_mapping.discord_id':'陪玩映射·discord_id' };
  return m[b.source] || b.source || '';
}

// 已绑定全量·归属列富信息：live_employees 来源 owner 仅存编号，这里映射出可读信息；
// player_mapping 来源直接展示（外聘/编号+昵称）。owner_key 可能含空格需裁剪。
function ownerLabel(b) {
  var kw = String(b.owner_key || '').trim();
  // 员工来源（owner_key = emp_no）：尽可能展开为 编号+昵称+中文名+岗位+状态
  if (kw && (b.source === 'live_employees.discord_id' || b.source === 'live_employees.discord_user_id')) {
    var e = _bindingEmp.find(function(x){ return String(x.emp_no) === kw; });
    if (e) return empRich(e);
    return escHtml(kw || b.owner || '');
  }
  // 陪玩映射来源：owner 已是 编号/昵称 或 昵称，直接展示，并可尝试展开编号部分
  var o = String(b.owner || '');
  if (o.indexOf('/') > 0) {
    var no = o.split('/')[0].trim();
    var nm = o.replace(o.split('/')[0], '').replace('/', '').trim();
    if (no) {
      var e2 = _bindingEmp.find(function(x){ return String(x.emp_no) === no; });
      if (e2) return empRich(e2, nm);
    }
  }
  return esc(o);
}

function empRich(e, extra) {
  var parts = [String(e.emp_no)];
  if (e.nickname) parts.push(e.nickname);
  if (e.cn_name) parts.push('（' + e.cn_name + '）');
  if (e.position) parts.push(e.position);
  if (e.status === '离职') parts.push('·已离职');
  var h = esc(parts.join(' '));
  if (extra) h += '<span style="color:#999"> / ' + esc(extra) + '</span>';
  return h;
}

function sessCell(sessions) {
  if (!sessions || !sessions.length) return '<span style="color:#bbb;font-size:10px">—</span>';
  return sessions.slice(0,3).map(function(s){
    var t = escHtml(s.session_no || '');
    if (s.streamer_name) t += ' · ' + escHtml(s.streamer_name);
    if (s.date) t += ' <span style="color:#bbb">' + escHtml(s.date) + '</span>';
    return '<div style="font-size:10px;color:#374151;line-height:1.5">' + t + '</div>';
  }).join('') + (sessions.length > 3 ? '<span style="color:#999;font-size:10px">+还有 ' + (sessions.length-3) + ' 场</span>' : '');
}

function empLabelText(empNo) {
  if (!empNo) return '';
  var e = _bindingEmp.find(function(x){ return String(x.emp_no) === String(empNo); });
  if (!e) return empNo;
  var parts = [String(e.emp_no)];
  if (e.nickname) parts.push(e.nickname);
  if (e.cn_name) parts.push(e.cn_name);
  if (e.position) parts.push(e.position);
  return parts.join(' ');
}


// 通用富信息员工选择器：弹层表格（编号/昵称/别名/中文名/真实姓名/Discord/岗位/状态），选中后 callback(emp)
async function openRichEmpPicker(callback) {
  var rows = [];
  try { rows = await api('binding/employees') || []; }
  catch(e) { showToast('员工列表加载失败：' + e.message, 'error'); return; }
  var selectedNo = null;

  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:1070;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)';
  overlay.addEventListener('click', function(e){ if (e.target === overlay) overlay.remove(); });

  var box = document.createElement('div');
  box.style.cssText = 'background:#fff;border-radius:10px;max-width:820px;width:94%;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.25)';

  var head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid #e5e7eb;background:#f8f9fa;border-radius:10px 10px 0 0';
  var hTitle = document.createElement('h3');
  hTitle.style.cssText = 'margin:0;font-size:15px';
  hTitle.textContent = t('选择员工');
  head.appendChild(hTitle);
  var closeX = document.createElement('button');
  closeX.type = 'button';
  closeX.textContent = '×';
  closeX.style.cssText = 'background:none;border:none;font-size:20px;cursor:pointer;color:#666';
  closeX.addEventListener('click', function(){ overlay.remove(); });
  head.appendChild(closeX);
  box.appendChild(head);

  var searchRow = document.createElement('div');
  searchRow.style.cssText = 'padding:10px 16px;display:flex;gap:8px;border-bottom:1px solid #eee';
  var inp = document.createElement('input');
  inp.placeholder = t('搜索') + '：' + t('编号') + ' / ' + t('昵称') + ' / ' + t('别名') + ' / ' + t('中文名') + ' / ' + t('真实姓名') + ' / Discord / ' + t('岗位');
  inp.style.cssText = 'flex:1;padding:7px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:13px';
  searchRow.appendChild(inp);
  var searchBtn = document.createElement('button');
  searchBtn.className = 'btn btn-sm';
  searchBtn.textContent = t('搜索');
  searchBtn.addEventListener('click', function(){ renderRows(); });
  inp.addEventListener('keyup', function(e){ if (e.key === 'Enter') renderRows(); });
  searchRow.appendChild(searchBtn);
  box.appendChild(searchRow);

  var list = document.createElement('div');
  list.style.cssText = 'overflow:auto;flex:1;min-height:220px';
  box.appendChild(list);

  var foot = document.createElement('div');
  foot.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-top:1px solid #e5e7eb';
  var selInfo = document.createElement('span');
  selInfo.style.cssText = 'font-size:12px;color:#666';
  foot.appendChild(selInfo);
  var btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px';
  var cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-sm';
  cancelBtn.textContent = t('取消');
  cancelBtn.addEventListener('click', function(){ overlay.remove(); });
  btnRow.appendChild(cancelBtn);
  var confirmBtn = document.createElement('button');
  confirmBtn.className = 'btn btn-sm btn-primary';
  confirmBtn.textContent = t('确认选中');
  confirmBtn.disabled = true;
  confirmBtn.style.opacity = '0.5';
  confirmBtn.addEventListener('click', function(){
    if (!selectedNo) { showToast(t('请先选择员工'), 'error'); return; }
    var emp = rows.find(function(x){ return String(x.emp_no) === String(selectedNo); });
    overlay.remove();
    if (callback) callback(emp || { emp_no: selectedNo });
  });
  btnRow.appendChild(confirmBtn);
  foot.appendChild(btnRow);
  box.appendChild(foot);

  var updateInfo = function(){
    confirmBtn.disabled = !selectedNo;
    confirmBtn.style.opacity = selectedNo ? '1' : '0.5';
    selInfo.textContent = selectedNo ? t('已选中') + '：' + empLabelText(selectedNo) : t('请先选择员工');
  };

  var renderRows = function(){
    var q = (inp.value || '').trim().toLowerCase();
    var filtered = rows;
    if (q) {
      filtered = rows.filter(function(r){
        return [r.emp_no, r.nickname, r.alias, r.real_name, r.cn_name, r.position, r.discord, r.status]
          .some(function(v){ return v && String(v).toLowerCase().indexOf(q) >= 0; });
      });
    }
    list.innerHTML = '';
    if (!filtered.length) {
      list.innerHTML = '<p style="padding:24px;text-align:center;color:#999">' + t('无匹配员工') + '</p>';
      updateInfo();
      return;
    }
    var table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:13px';
    var thead = document.createElement('thead');
    thead.innerHTML = '<tr style="text-align:left;background:#f3f4f6">'
      + '<th style="padding:8px 10px;width:28px"></th>'
      + '<th style="padding:8px 10px">' + t('编号') + '</th><th style="padding:8px 10px">' + t('昵称') + '</th>'
      + '<th style="padding:8px 10px">' + t('别名') + '</th><th style="padding:8px 10px">' + t('中文名') + '</th><th style="padding:8px 10px">' + t('真实姓名') + '</th>'
      + '<th style="padding:8px 10px">Discord</th>'
      + '<th style="padding:8px 10px">' + t('岗位') + '</th><th style="padding:8px 10px">' + t('状态') + '</th></tr>';
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    filtered.forEach(function(r){
      var tr = document.createElement('tr');
      tr.style.cssText = 'cursor:pointer;border-bottom:1px solid #f0f0f0';
      var paintRow = function(){
        var isSel = String(r.emp_no) === String(selectedNo);
        tr.style.background = isSel ? '#e8f0fe' : '';
        var c = tr.querySelector('.sel-check');
        if (c) c.textContent = isSel ? '✔' : '';
      };
      tr.addEventListener('mouseenter', function(){
        if (String(r.emp_no) !== String(selectedNo)) tr.style.background = '#f5f9ff';
      });
      tr.addEventListener('mouseleave', paintRow);
      tr.addEventListener('click', function(){
        selectedNo = (selectedNo && String(selectedNo) === String(r.emp_no)) ? null : String(r.emp_no);
        tbody.querySelectorAll('tr').forEach(function(t){
          var isSel = t.dataset.no === selectedNo;
          t.style.background = isSel ? '#e8f0fe' : '';
          var c = t.querySelector('.sel-check');
          if (c) c.textContent = isSel ? '✔' : '';
        });
        updateInfo();
      });
      tr.dataset.no = r.emp_no;
      tr.innerHTML = '<td class="sel-check" style="padding:8px 10px;width:28px;color:#1a73e8;font-weight:700"></td>'
        + '<td style="padding:8px 10px;font-weight:600">' + String(empEscape(r.emp_no)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.nickname)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.alias)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.cn_name)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.real_name)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.discord)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.position)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.status)) + '</td>';
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    list.appendChild(table);
    updateInfo();
  };
  renderRows();

  overlay.appendChild(box);
  document.body.appendChild(overlay);
}

async function openBindingEmpPicker(uid, nickname) {
  if (!_bindingEmp.length) {
    try { _bindingEmp = await api('binding/employees') || []; } catch(e) {
      showToast('员工列表加载失败：' + e.message, 'error'); return;
    }
  }
  var rows = _bindingEmp;
  var selKey = String(uid);
  var selectedNo = _bindingEmpSel[selKey] || null;

  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:1060;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)';
  overlay.addEventListener('click', function(e){ if (e.target === overlay) overlay.remove(); });

  var box = document.createElement('div');
  box.style.cssText = 'background:#fff;border-radius:10px;max-width:760px;width:94%;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.25)';

  var head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid #e5e7eb;background:#f8f9fa;border-radius:10px 10px 0 0';
  var hTitle = document.createElement('h3');
  hTitle.style.cssText = 'margin:0;font-size:15px';
  hTitle.textContent = '选择绑定员工（uid ' + uid + (nickname ? ' · ' + nickname : '') + '）';
  head.appendChild(hTitle);
  var closeX = document.createElement('button');
  closeX.type = 'button';
  closeX.textContent = '×';
  closeX.style.cssText = 'background:none;border:none;font-size:20px;cursor:pointer;color:#666';
  closeX.addEventListener('click', function(){ overlay.remove(); });
  head.appendChild(closeX);
  box.appendChild(head);

  var searchRow = document.createElement('div');
  searchRow.style.cssText = 'padding:10px 16px;display:flex;gap:8px;border-bottom:1px solid #eee';
  var inp = document.createElement('input');
  inp.placeholder = t('搜索') + '：' + t('编号') + ' / ' + t('昵称') + ' / ' + t('别名') + ' / ' + t('中文名') + ' / ' + t('真实姓名') + ' / Discord / ' + t('岗位');
  inp.style.cssText = 'flex:1;padding:7px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:13px';
  searchRow.appendChild(inp);
  var searchBtn = document.createElement('button');
  searchBtn.className = 'btn btn-sm';
  searchBtn.textContent = t('搜索');
  searchBtn.addEventListener('click', function(){ renderRows(); });
  inp.addEventListener('keyup', function(e){ if (e.key === 'Enter') renderRows(); });
  searchRow.appendChild(searchBtn);
  box.appendChild(searchRow);

  var list = document.createElement('div');
  list.style.cssText = 'overflow:auto;flex:1;min-height:220px';
  box.appendChild(list);

  var foot = document.createElement('div');
  foot.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-top:1px solid #e5e7eb';
  var selInfo = document.createElement('span');
  selInfo.style.cssText = 'font-size:12px;color:#666';
  foot.appendChild(selInfo);
  var btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px';
  var cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-sm';
  cancelBtn.textContent = t('取消');
  cancelBtn.addEventListener('click', function(){ overlay.remove(); });
  btnRow.appendChild(cancelBtn);
  var confirmBtn = document.createElement('button');
  confirmBtn.className = 'btn btn-sm btn-primary';
  confirmBtn.textContent = t('确认选中');
  confirmBtn.disabled = !selectedNo;
  confirmBtn.style.opacity = selectedNo ? '1' : '0.5';
  confirmBtn.addEventListener('click', function(){
    if (!selectedNo) { showToast(t('请先选择员工'), 'error'); return; }
    _bindingEmpSel[selKey] = selectedNo;
    applySelectedEmp(selKey);
    overlay.remove();
    showToast('已选中员工 ' + selectedNo + '，点击「绑定」完成', 'success');
  });
  btnRow.appendChild(confirmBtn);
  foot.appendChild(btnRow);
  box.appendChild(foot);

  var updateInfo = function(){
    confirmBtn.disabled = !selectedNo;
    confirmBtn.style.opacity = selectedNo ? '1' : '0.5';
    selInfo.textContent = selectedNo ? t('已选中') + '：' + empLabelText(selectedNo) : t('请先选择员工');
  };

  var applySelectedEmp = function(uidKey){
    var tag = document.getElementById('bindEmpTag_' + uidKey);
    if (tag) {
      var no = _bindingEmpSel[uidKey];
      tag.textContent = no ? '已选：' + empLabelText(no) : '未选员工';
    }
  };
  window._applySelEmp = applySelectedEmp;

  var renderRows = function(){
    var q = (inp.value || '').trim().toLowerCase();
    var filtered = rows;
    if (q) {
      filtered = rows.filter(function(r){
        return [r.emp_no, r.nickname, r.alias, r.real_name, r.cn_name, r.position, r.discord]
          .some(function(v){ return v && String(v).toLowerCase().indexOf(q) >= 0; });
      });
    }
    list.innerHTML = '';
    if (!filtered.length) {
      list.innerHTML = '<p style="padding:24px;text-align:center;color:#999">' + t('无匹配员工') + '</p>';
      updateInfo();
      return;
    }
    var table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:13px';
    var thead = document.createElement('thead');
    thead.innerHTML = '<tr style="text-align:left;background:#f3f4f6">'
      + '<th style="padding:8px 10px;width:28px"></th>'
      + '<th style="padding:8px 10px">编号</th><th style="padding:8px 10px">昵称</th>'
      + '<th style="padding:8px 10px">中文名</th><th style="padding:8px 10px">真实姓名</th>'
      + '<th style="padding:8px 10px">Discord</th>'
      + '<th style="padding:8px 10px">岗位</th><th style="padding:8px 10px">状态</th></tr>';
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    filtered.forEach(function(r){
      var tr = document.createElement('tr');
      tr.style.cssText = 'cursor:pointer;border-bottom:1px solid #f0f0f0';
      var paintRow = function(){
        var isSel = String(r.emp_no) === String(selectedNo);
        tr.style.background = isSel ? '#e8f0fe' : '';
        var c = tr.querySelector('.sel-check');
        if (c) c.textContent = isSel ? '✔' : '';
      };
      tr.addEventListener('mouseenter', function(){
        if (String(r.emp_no) !== String(selectedNo)) tr.style.background = '#f5f9ff';
      });
      tr.addEventListener('mouseleave', paintRow);
      tr.addEventListener('click', function(){
        selectedNo = (selectedNo && String(selectedNo) === String(r.emp_no)) ? null : String(r.emp_no);
        tbody.querySelectorAll('tr').forEach(function(t){
          var isSel = t.dataset.no === selectedNo;
          t.style.background = isSel ? '#e8f0fe' : '';
          var c = t.querySelector('.sel-check');
          if (c) c.textContent = isSel ? '✔' : '';
        });
        updateInfo();
      });
      tr.dataset.no = r.emp_no;
      tr.innerHTML = '<td class="sel-check" style="padding:8px 10px;width:28px;color:#1a73e8;font-weight:700"></td>'
        + '<td style="padding:8px 10px;font-weight:600">' + String(empEscape(r.emp_no)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.nickname)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.cn_name)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.real_name)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.discord)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.position)) + '</td>'
        + '<td style="padding:8px 10px">' + String(empEscape(r.status)) + '</td>';
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    list.appendChild(table);
    updateInfo();
  };
  renderRows();

  overlay.appendChild(box);
  document.body.appendChild(overlay);
}

function empEscape(s){ return s == null ? '' : String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

async function bindingDoBind(uid, nickname) {
  var empNo = _bindingEmpSel[uid] || '';
  if (!empNo) { showToast('请先点击「选员工」选择绑定对象', 'error'); return; }
  if (!confirm('将 ID ' + uid + '（昵称:' + nickname + '）绑定到员工 ' + empLabelText(empNo) + '？')) return;
  try {
    await api('claim/bind', { method:'POST', json:{ user_id: uid, emp_no: empNo, nickname: nickname } });
    delete _bindingEmpSel[uid];
    showToast('已绑定 ' + empNo, 'success');
    await bindingLoad();
  } catch(e) { showToast('绑定失败: ' + e.message, 'error'); }
}

async function bindingDoExclude(uid, nickname) {
  if (!confirm('将 #' + String(uid).slice(-6) + ' ' + (nickname||'') + ' 加入排除名单？')) return;
  try {
    await api('claim/exclude', { method:'POST', json:{ user_id: uid } });
    showToast('已排除', 'success');
    await bindingLoad();
  } catch(e) { showToast('排除失败: ' + e.message, 'error'); }
}

async function bindingDoUnbindGroup(user_id, sources) {
  if (!sources || !sources.length) { showToast('无可解绑来源', 'error'); return; }
  var desc = sources.map(function(s){ return srcCell(s) + (s.owner_key ? '（' + s.owner_key + '）' : ''); }).join('、');
  if (!confirm('解绑 uid ' + user_id + '？\n\n来源：' + desc + '\n\n该 uid 将回到「待认领」。')) return;
  var done = 0;
  for (var i=0;i<sources.length;i++) {
    var s = sources[i];
    try {
      await api('binding/unbind', { method:'POST', json:{ user_id: user_id, source: s.source, owner_key: s.owner_key } });
      done++;
    } catch(e) { showToast('解绑 ' + srcCell(s) + ' 失败: ' + e.message, 'error'); }
  }
  if (done) { showToast('已解绑 ' + done + ' 处来源', 'success'); await bindingLoad(); }
}

/* ================= PID 全景（live_player 全量 + 映射状态，只读 + 同步补缺） ================= */
var _pidsItems = [];
var _pidsSearch = '';
var _pidsBusy = false;

/* ===== 自定义悬浮提示（原生 title 延迟大，改用即时跟随鼠标 tooltip）===== */
var _maTipEl = null, _maTipCur = null;
function _maTipEnsure() {
  if (_maTipEl) return _maTipEl;
  var el = document.createElement('div');
  el.id = 'maTip';
  el.style.cssText = 'position:fixed;z-index:99999;display:none;pointer-events:none;max-width:420px;background:#1f2937;color:#f9fafb;font-size:11px;line-height:1.5;padding:5px 9px;border-radius:5px;box-shadow:0 2px 8px rgba(0,0,0,.25);white-space:pre-wrap;word-break:break-all';
  document.body.appendChild(el);
  _maTipEl = el;
  return el;
}
document.addEventListener('mouseover', function(e){
  var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!t || t === _maTipCur) return;
  _maTipCur = t;
  var el = _maTipEnsure();
  el.textContent = t.getAttribute('data-tip') || '';
  if (!el.textContent) { el.style.display = 'none'; return; }
  el.style.display = 'block';
  _maTipMove(e.clientX, e.clientY);
});
document.addEventListener('mousemove', function(e){
  if (_maTipCur) _maTipMove(e.clientX, e.clientY);
});
document.addEventListener('mouseout', function(e){
  if (_maTipCur && e.relatedTarget && _maTipCur.contains(e.relatedTarget)) return;
  _maTipCur = null;
  if (_maTipEl) _maTipEl.style.display = 'none';
});
function _maTipMove(x, y) {
  var el = _maTipEnsure();
  var pad = 10;
  var maxX = window.innerWidth - el.offsetWidth - pad;
  var maxY = window.innerHeight - el.offsetHeight - pad;
  el.style.left = Math.min(x + pad, Math.max(pad, maxX)) + 'px';
  el.style.top = Math.min(y + pad + 8, Math.max(pad, maxY)) + 'px';
}

/* ================= 员工全景（直播域 + 游戏域聚合，只读） =================
   数据源：GET /api/employee-panorama（两表按员工编号聚合，一行一人）
   2026-09-24 裁定：直播管理只含直播域、游戏管理只含游戏域、交叉两边都有；本页为跨域统一视图。 */

var _panoItems = [];
var _panoSearch = '';
var _panoFilter = 'all'; // all / both / live_only / game_only / game_no_no
var _panoSortDir = 'asc'; // 编号排序方向：asc 升序 / desc 降序（无编号行始终沉底）
var _panoStatus = '在职'; // 状态筛选：默认只看在职
var _panoPos = '全部'; // 岗位筛选
var _panoShowNoNo = false; // 是否显示无编号档案（默认隐藏）

var PANO_ALIGN_META = {
  both:       { label: '交叉（双域）', bg: '#dbeafe', fg: '#1e40af', border: '#bfdbfe' },
  live_only:  { label: '仅直播域',    bg: '#dcfce7', fg: '#166534', border: '#bbf7d0' },
  game_only:  { label: '仅游戏域',    bg: '#fef9c3', fg: '#854d0e', border: '#fef08a' },
  game_no_no: { label: '无编号',      bg: '#f3f4f6', fg: '#6b7280', border: '#e5e7eb' },
};

var PANO_HUMAN_FIELDS = [
  ['gender', '性别', function (v) { return genderLabel(v); }],
  ['birth_date', '出生日期'],
  ['phone_zalo', '手机/Zalo'],
  ['id_card', '身份证'],
  ['email', '电子邮箱'],
  ['address', '家庭地址'],
  ['emergency_contact', '紧急联系人'],
  ['emergency_relation', '联系人关系'],
  ['emergency_phone', '紧急联系电话'],
  ['account_holder', '账户人'],
  ['bank', '银行'],
  ['account', '银行账号'],
  ['payee_phone', '收款人手机号'],
];

async function renderEmployeePanorama() {
  await loadMeta(); // 岗位下拉需要岗位元数据
  $('#adminModuleTitle').textContent = '员工全景';
  var main = $('#adminMain');
  main.innerHTML = '';
  var bar = document.createElement('div');
  bar.className = 'filter-bar';
  bar.innerHTML = ''
    + '<input id="panoSearch" placeholder="搜索编号 / 昵称 / 姓名 / 手机 / 身份证" value="' + escHtml(_panoSearch) + '" style="padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px;width:280px" oninput="panoOnSearch(this.value)">'
    + ' <select id="panoFilterSel" onchange="panoOnFilter(this.value)" style="padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px">'
    + '<option value="all">全部对齐状态</option>'
    + '<option value="both">交叉（双域都有档案）</option>'
    + '<option value="live_only">仅直播域</option>'
    + '<option value="game_only">仅游戏域</option>'
    + '<option value="game_no_no">游戏域无编号</option>'
    + '</select>'
    + ' <select id="panoStatusSel" onchange="panoOnStatus(this.value)" style="padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px">'
    + '<option value="在职"' + (_panoStatus === '在职' ? ' selected' : '') + '>在职</option>'
    + '<option value="离职"' + (_panoStatus === '离职' ? ' selected' : '') + '>离职</option>'
    + '<option value="其他"' + (_panoStatus === '其他' ? ' selected' : '') + '>其他</option>'
    + '<option value="全部"' + (_panoStatus === '全部' ? ' selected' : '') + '>全部状态</option>'
    + '</select>'
    + ' <select id="panoPosSel" onchange="panoOnPos(this.value)" style="padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px">'
    + '<option value="全部"' + (_panoPos === '全部' ? ' selected' : '') + '>全部岗位</option>'
    + panoPosOptions().map(function (p) { return '<option value="' + escHtml(p) + '"' + (_panoPos === p ? ' selected' : '') + '>' + escHtml(p) + '</option>'; }).join('')
    + '</select>'
    + ' <label style="font-size:12px;margin-left:6px;cursor:pointer"><input type="checkbox" id="panoNoNoChk"' + (_panoShowNoNo ? ' checked' : '') + ' onchange="panoOnNoNo(this.checked)" style="vertical-align:middle"> 显示无编号</label>'
    + ' <button class="btn btn-sm" id="panoBackBtn" onclick="showView(\'portalView\')" style="font-size:11px"><i class="fas fa-arrow-left"></i> 返回入口</button>'
    + ' <button class="btn btn-sm" onclick="panoReload()" style="font-size:11px"><i class="fas fa-refresh"></i> 刷新</button>'
    + ' <span id="panoHint" style="font-size:11px;color:#999;margin-left:8px"></span>'
    + ' <div style="font-size:10px;color:#6b7280;margin-top:4px">本页只读聚合：修改请到「直播管理 → 员工」或「游戏管理 → 员工」</div>';
  main.appendChild(bar);
  var wrap = document.createElement('div');
  wrap.id = 'panoBody';
  wrap.style.marginTop = '10px';
  main.appendChild(wrap);
  await panoLoad();
}

function panoOnSearch(v) {
  _panoSearch = (v || '').trim();
  panoRenderBody();
}

function panoOnFilter(v) {
  _panoFilter = v || 'all';
  panoRenderBody();
}

function panoOnStatus(v) {
  _panoStatus = v || '在职';
  panoRenderBody();
}

function panoOnPos(v) {
  _panoPos = v || '全部';
  panoRenderBody();
}

function panoPosOptions() {
  var set = {};
  // 从系统岗位元数据生成（渲染时数据可能尚未加载，不能用 _panoItems）
  (state.meta && state.meta.positions || []).forEach(function (p) { set[p] = 1; });
  (state.meta && state.meta.live_positions || []).forEach(function (p) { set[p] = 1; });
  return Object.keys(set).sort();
}

function panoOnNoNo(checked) {
  _panoShowNoNo = !!checked;
  panoRenderBody();
}

function panoReload() { panoLoad(); }

async function panoLoad() {
  var box = document.getElementById('panoBody');
  var hint = document.getElementById('panoHint');
  if (!box) return;
  if (hint) hint.textContent = '加载中...';
  try {
    var res = await api('employee-panorama');
    _panoItems = (res && res.items) || [];
    if (hint) {
      var c = _panoItems.reduce(function (a, x) { a[x.align] = (a[x.align] || 0) + 1; return a; }, {});
      hint.textContent = '共 ' + _panoItems.length + ' 人｜交叉 ' + (c.both || 0)
        + '｜仅直播 ' + (c.live_only || 0) + '｜仅游戏 ' + (c.game_only || 0)
        + '｜游戏无编号 ' + (c.game_no_no || 0);
    }
    panoRenderBody();
  } catch (e) {
    if (hint) hint.textContent = '加载失败: ' + e.message;
  }
}

function panoFiltered() {
  var list = _panoItems;
  if (_panoFilter !== 'all') list = list.filter(function (x) { return x.align === _panoFilter; });
  // 默认只看在职；想看离职/其他时选状态或全部
  if (_panoStatus !== '全部') list = list.filter(function (x) { return (x.status || '') === _panoStatus; });
  // 按岗位筛选（两域任一岗位匹配即命中：如阿发 直播侧=陪玩、游戏侧=GS）
  if (_panoPos !== '全部') list = list.filter(function (x) {
    var lp = (x.live && x.live.position) || '';
    var gp = (x.game && x.game.position) || '';
    return lp === _panoPos || gp === _panoPos;
  });
  // 默认隐藏无编号档案；勾选「显示无编号」后出现
  if (!_panoShowNoNo) list = list.filter(function (x) { return x.emp_no; });
  if (_panoSearch) {
    var q = _panoSearch.toLowerCase();
    list = list.filter(function (x) {
      var h = x.human || {};
      return [x.emp_no, x.nickname, x.alias, x.cn_name, x.real_name,
              h.phone_zalo, h.id_card, h.bank, h.account].some(function (v) {
        return String(v == null ? '' : v).toLowerCase().indexOf(q) >= 0;
      });
    });
  }
  // 编号排序（默认升序；无编号行恒沉底，按 id 排）
  var dir = (_panoSortDir === 'desc') ? -1 : 1;
  return list.slice().sort(function (a, b) {
    var x = String(a.emp_no || ''), y = String(b.emp_no || '');
    if (!x && !y) return (a.game_id || 0) - (b.game_id || 0);
    if (!x) return 1;
    if (!y) return -1;
    if (x === y) return 0;
    return (x < y ? -1 : 1) * dir;
  });
}

function panoToggleNoSort() {
  _panoSortDir = (_panoSortDir === 'asc') ? 'desc' : 'asc';
  panoRenderBody();
}

function panoAlignBadge(align) {
  var m = PANO_ALIGN_META[align] || PANO_ALIGN_META.game_no_no;
  return '<span style="background:' + m.bg + ';color:' + m.fg + ';border:1px solid ' + m.border
    + ';border-radius:9px;padding:1px 8px;font-size:11px;font-weight:600">' + m.label + '</span>';
}

function panoRenderBody() {
  var box = document.getElementById('panoBody');
  if (!box) return;
  var list = panoFiltered();
  if (!list.length) {
    box.innerHTML = '<p class="muted">没有匹配的员工。</p>';
    return;
  }
  var html = '<div class="table-wrap"><table class="data-table"><thead><tr>'
    + '<th class="sortable-th" title="点击切换升序 / 降序" onclick="panoToggleNoSort()">编号 <span class="sort-arrow active">' + (_panoSortDir === 'asc' ? '↑' : '↓') + '</span></th>'
    + '<th>昵称</th><th>别名</th><th>真实姓名</th><th>对齐状态</th>'
    + '<th>直播岗位</th><th>游戏岗位</th><th>从属军团</th><th>状态</th>'
    + '</tr></thead><tbody>';
  list.forEach(function (x, i) {
    var live = x.live || {}, game = x.game || {};
    html += '<tr style="cursor:pointer" onclick="panoOpenDetail(' + i + ')">'
      + '<td>' + esc(x.emp_no || '—') + '</td>'
      + '<td>' + esc(x.nickname || '') + '</td>'
      + '<td>' + esc(x.alias || '') + '</td>'
      + '<td>' + esc(x.real_name || '') + '</td>'
      + '<td>' + panoAlignBadge(x.align) + '</td>'
      + '<td>' + esc(live.position || '') + '</td>'
      + '<td>' + esc(game.position || '') + '</td>'
      + '<td>' + esc(game.guild_name || '') + '</td>'
      + '<td>' + esc(x.status || '') + '</td>'
      + '</tr>';
  });
  html += '</tbody></table></div>';
  box.innerHTML = html;
  box._panoList = list;
}

function panoOpenDetail(idx) {
  var box = document.getElementById('panoBody');
  var list = (box && box._panoList) || [];
  var x = list[idx];
  if (!x) return;
  var body = $('#drawerBody');
  $('#drawerTitle').textContent = '员工全景：' + (x.nickname || x.real_name || x.emp_no || '');
  body.innerHTML = '';

  // ---- 基本 ----
  var sec1 = document.createElement('div');
  sec1.className = 'drawer-section';
  sec1.innerHTML = '<h4>基本 <span style="margin-left:6px">' + panoAlignBadge(x.align) + '</span></h4>';
  var grid1 = document.createElement('div');
  grid1.className = 'detail-grid';
  [['员工编号', x.emp_no || '—'], ['昵称', x.nickname], ['别名', x.alias],
   ['中文名', x.cn_name], ['真实姓名', x.real_name], ['状态', x.status],
   ['入职日期', x.entry_date]].forEach(function (kv) {
    var d = document.createElement('div');
    d.innerHTML = '<span class="k">' + esc(kv[0]) + '：</span><span class="v">' + esc(kv[1] || '') + '</span>';
    grid1.appendChild(d);
  });
  sec1.appendChild(grid1);
  body.appendChild(sec1);

  // ---- 人事信息 ----
  var sec2 = document.createElement('div');
  sec2.className = 'drawer-section';
  sec2.innerHTML = '<h4>人事信息</h4>';
  var grid2 = document.createElement('div');
  grid2.className = 'detail-grid';
  var h = x.human || {};
  PANO_HUMAN_FIELDS.forEach(function (f) {
    var v = h[f[0]];
    if (f[2]) v = f[2](v);
    var d = document.createElement('div');
    d.innerHTML = '<span class="k">' + esc(f[1]) + '：</span><span class="v">' + esc(v == null ? '' : v) + '</span>';
    grid2.appendChild(d);
  });
  sec2.appendChild(grid2);
  body.appendChild(sec2);

  // ---- 直播域档案 ----
  body.appendChild(panoDomainSection('直播域档案', x.live, [
    ['岗位', 'position'], ['业务域', 'domain'], ['雇佣类型', 'emp_type'],
    ['状态', 'status'], ['系统角色', 'sys_role'], ['Discord', 'discord'],
    ['薪资结构', 'salary_mode'], ['入职日期', 'entry_date'], ['离职日期', 'leave_date'],
  ]));
  // ---- 游戏域档案 ----
  body.appendChild(panoDomainSection('游戏域档案', x.game, [
    ['岗位', 'position'], ['聘用类型', 'employment_type'], ['从属军团', 'guild_name'],
    ['状态', 'status'], ['入职日期', 'entry_date'], ['离职日期', 'leave_date'],
  ]));

  openModal('drawer');
}

function panoDomainSection(title, dom, fields) {
  var sec = document.createElement('div');
  sec.className = 'drawer-section';
  if (!dom) {
    sec.innerHTML = '<h4>' + esc(title) + '</h4><p class="muted">该域无档案</p>';
    return sec;
  }
  sec.innerHTML = '<h4>' + esc(title) + '</h4>';
  var grid = document.createElement('div');
  grid.className = 'detail-grid';
  fields.forEach(function (f) {
    var v = dom[f[1]];
    var d = document.createElement('div');
    d.innerHTML = '<span class="k">' + esc(f[0]) + '：</span><span class="v">' + esc(v == null ? '' : v) + '</span>';
    grid.appendChild(d);
  });
  sec.appendChild(grid);
  return sec;
}

var PIDS_STATUS_META = {
  ok:       { label: '已映射',      bg: '#dcfce7', fg: '#166534', border: '#bbf7d0' },
  no_emp:   { label: '缺员工',      bg: '#fef9c3', fg: '#854d0e', border: '#fef08a' },
  unmapped: { label: '缺映射',      bg: '#fee2e2', fg: '#b91c1c', border: '#fecaca' },
  left:     { label: '已离职',      bg: '#ede9fe', fg: '#6d28d9', border: '#ddd6fe' },
  duplicate:{ label: '重复记录',    bg: '#f3f4f6', fg: '#6b7280', border: '#e5e7eb' },
};

async function renderPidsPage() {
  $('#adminModuleTitle').textContent = 'PID 全景';
  var main = $('#adminMain');
  main.innerHTML = '';
  var bar = document.createElement('div');
  bar.className = 'filter-bar';
  bar.innerHTML = ''
    + '<input id="pidsSearch" placeholder="搜索 PID / 名称 / 昵称 / 员工编号" value="' + escHtml(_pidsSearch) + '" style="padding:4px 8px;border:1px solid #ddd;border-radius:4px;font-size:12px;width:260px" oninput="pidsOnSearch(this.value)">'
    + ' <button class="btn btn-primary btn-sm btn-write btn-write-pids" onclick="pidsSyncFill()" style="font-size:11px"><i class="fas fa-sync"></i> 同步补缺</button>'
    + ' <button class="btn btn-sm" onclick="pidsReload()" style="font-size:11px"><i class="fas fa-refresh"></i> 刷新</button>'
    + ' <span id="pidsHint" style="font-size:11px;color:#999;margin-left:8px"></span>'
    + ' <span style="font-size:10px;color:#999;margin-left:6px">缺映射=源库有此 PID 但映射表无行；缺员工=已映射但未关联员工</span>'
    + ' <span style="margin-left:10px;font-size:10px;color:#6b7280">Discord 来源：</span>'
    + ' <span style="font-size:13px;color:#166534;font-weight:800">● 员工表</span>'
    + ' <span style="font-size:10px;color:#6b7280">已联动员工表实时值</span>'
    + ' <span style="margin-left:6px"><span style="font-size:13px;color:#b91c1c;font-weight:800">● 映射快照</span>'
    + ' <span style="font-size:10px;color:#6b7280">员工表未填，仅映射表历史值</span></span>';
  main.appendChild(bar);
  var wrap = document.createElement('div');
  wrap.id = 'pidsBody';
  wrap.style.marginTop = '10px';
  main.appendChild(wrap);
  await pidsLoad();
}

function pidsOnSearch(v) {
  _pidsSearch = (v || '').trim();
  pidsRenderBody();
}

function pidsReload() {
  pidsLoad();
}

async function pidsLoad() {
  var box = document.getElementById('pidsBody');
  var hint = document.getElementById('pidsHint');
  if (!box) return;
  if (hint) hint.textContent = '加载中...';
  try {
    var res = await api('pids/panorama');
    _pidsItems = (res && res.items) || [];
    if (hint) {
      var c = _pidsItems.reduce(function(a, x){ a[x.status] = (a[x.status]||0) + 1; return a; }, {});
      hint.textContent = '全量 ' + _pidsItems.length + '｜已映射 ' + (c.ok||0) + '｜缺员工 ' + (c.no_emp||0) + '｜缺映射 ' + (c.unmapped||0) + '｜已离职 ' + (c.left||0);
    }
    pidsRenderBody();
  } catch (e) {
    if (hint) hint.textContent = '加载失败: ' + e.message;
  }
}

function pidsFilter(list) {
  if (!_pidsSearch) return list;
  var q = _pidsSearch.toLowerCase();
  return list.filter(function(x) {
    return String(x.pid).indexOf(q) >= 0
      || String(x.player_name || '').toLowerCase().indexOf(q) >= 0
      || String(x.nick_name || '').toLowerCase().indexOf(q) >= 0
      || String(x.emp_no || '').toLowerCase().indexOf(q) >= 0
      || String(x.mapping_player_name || '').toLowerCase().indexOf(q) >= 0;
  });
}

function pidsStatusBadge(status) {
  var m = PIDS_STATUS_META[status] || PIDS_STATUS_META.unmapped;
  return '<span style="background:' + m.bg + ';color:' + m.fg + ';border:1px solid ' + m.border + ';border-radius:9px;padding:1px 8px;font-size:11px;font-weight:600">' + m.label + '</span>';
}

function pidsActionCell(x) {
  var btnStyle = 'font-size:10px;padding:1px 6px';
  if (x.status === 'duplicate') {
    return '<span style="font-size:10px;color:#9ca3af" title="源库同名重复记录，已由另一条 PID 映射，无需处理">无需处理</span>';
  }
  if (x.mapping_id) {
    return '<button class="btn btn-sm btn-write btn-write-pids" style="' + btnStyle + ';color:#1e40af;background:#dbeafe;border-color:#bfdbfe" onclick="pidsEditMapping(' + x.mapping_id + ')">编辑映射</button>'
      + ' <button class="btn btn-sm btn-write btn-write-pids" style="' + btnStyle + ';color:#991b1b;background:#fee2e2;border-color:#fecaca" onclick="pidsDelMapping(' + x.mapping_id + ',\'' + escJs(x.player_name || '') + '\')">删除映射</button>';
  }
  return '<button class="btn btn-sm btn-write btn-write-pids" style="' + btnStyle + ';color:#166534;background:#dcfce7;border-color:#bbf7d0" onclick="pidsAddMapping(\'' + escJs(x.player_name) + '\',' + x.pid + ')">补映射</button>';
}

// 删除映射行（并入 PID 全景后由这里统一管理；删除后该 PID 回到「缺映射」）
async function pidsDelMapping(mappingId, playerName) {
  if (!mappingId) return;
  if (!confirm('删除映射行 #' + mappingId + '（' + playerName + '）？\n删除后该 PID 将回到「缺映射」状态，可重新补映射。')) return;
  try {
    await api('player_mapping/' + mappingId, { method: 'DELETE' });
    showToast('映射已删除：' + playerName, 'success');
    pidsReload();
  } catch (e) { showToast(e.message, 'error'); }
}

function escJs(s) {
  return String(s == null ? '' : s).replace(/'/g, "\\'");
}

// 已有映射行 → 跳转陪玩映射编辑表单（通用 openFormModal，item 需含 id + 字段值）
async function pidsEditMapping(mappingId) {
  try {
    var res = await api('player_mapping?page=1&page_size=200');
    var items = (res && res.items) || [];
    var it = items.find(function(x){ return String(x.id) === String(mappingId); });
    if (!it) { showToast('未找到该映射行', 'error'); return; }
    openFormModal('player_mapping', it);
  } catch (e) { showToast('加载映射失败: ' + e.message, 'error'); }
}

// 无映射行 → 用通用富信息浮层选员工，调专用接口补映射（写 pd_id，幂等不撞唯一约束）
async function pidsAddMapping(playerName, pid) {
  openRichEmpPicker(async function(emp){
    if (!emp || !emp.emp_no) { showToast('未选择员工', 'error'); return; }
    try {
      var r = await api('pids/mapping', { method: 'POST', json: { pid: pid, emp_no: emp.emp_no } });
      showToast('已关联 ' + emp.emp_no + '（PID #' + pid + '）', 'success');
      pidsReload();
    } catch (e) { showToast(e.message, 'error'); }
  });
}

function pidsRenderBody() {
  var wrap = document.getElementById('pidsBody');
  if (!wrap) return;
  var list = pidsFilter(_pidsItems || []);
  if (!list.length) {
    wrap.innerHTML = '<div style="color:#16a34a;font-size:12px">暂无 PID 数据</div>';
    return;
  }
  var html = '<table style="width:100%;border-collapse:collapse;background:#fff">';
  html += '<tr style="background:#f3f4f6"><th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">PID</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">状态</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">源 player_name</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">源 nick</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">操作</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">关联员工</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">员工 Discord ID</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">Discord</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">最后出现</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">备注</th>'
    + '<th style="padding:4px 6px;border:1px solid #e5e7eb;text-align:left;font-size:11px">修改时间</th></tr>';
  for (var i=0;i<list.length;i++) {
    var x = list[i];
    html += '<tr>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px"><code style="font-size:10px">' + escHtml(x.pid) + '</code></td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + pidsStatusBadge(x.status) + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;font-weight:600" data-tip="' + escHtml(x.player_name || '') + '">' + escHtml(x.player_name || '') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px" data-tip="' + escHtml(x.nick_name || '') + '">' + escHtml(x.nick_name || '') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;white-space:nowrap">' + pidsActionCell(x) + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + (x.emp_label ? escHtml(x.emp_label) : '<span class="muted">' + (x.emp_no ? escHtml(x.emp_no) : '—') + '</span>') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;font-family:monospace" data-tip="' + escHtml(x.emp_uid || '') + '">' + (x.emp_uid ? escHtml(x.emp_uid) : '<span class="muted">—</span>') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px" data-tip="' + escHtml(x.emp_disc || x.discord || '') + '">' + (x.emp_disc ? '<span style="color:#166534;font-weight:600">' + escHtml(x.emp_disc) + '</span>' : '<span style="color:#b91c1c;font-weight:600">' + escHtml(x.discord || '—') + '</span>') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px">' + (x.last_seen ? escHtml(x.last_seen) : '<span class="muted">—</span>') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;color:#6b7280;max-width:24ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" data-tip="' + escHtml(x.remark || '') + '">' + escHtml(x.remark || '') + '</td>';
    html += '<td style="padding:4px 6px;border:1px solid #eee;font-size:11px;color:#999">' + escHtml(x.updated_at || '') + '</td>';
    html += '</tr>';
  }
  html += '</table>';
  wrap.innerHTML = html;
}

async function pidsSyncFill() {
  if (_pidsBusy) return;
  if (!confirm('执行「同步补缺」：\n\n· 已有映射的 PID 跳过（不覆盖）\n· 已存在同名映射行但缺 pd_id → 只补 pd_id\n· 完全无映射行 → 新增空行（备注：自动补缺：未关联员工）\n\n幂等可重跑，确认执行？')) return;
  _pidsBusy = true;
  var hint = document.getElementById('pidsHint');
  if (hint) hint.textContent = '同步中...';
  try {
    var res = await api('pids/sync-fill', { method: 'POST' });
    if (hint) hint.textContent = '✅ 同步完成：新增 ' + (res && res.created) + '，补pd ' + (res && res.updated) + '，跳过 ' + (res && res.skipped);
    showToast('同步完成：新增 ' + (res && res.created) + ' / 补pd ' + (res && res.updated), 'success');
    await pidsLoad();
  } catch (e) {
    if (hint) hint.textContent = '同步失败: ' + e.message;
    showToast('同步失败: ' + e.message, 'error');
  } finally {
    _pidsBusy = false;
  }
}
async function openVerifyReports(initialDate) {
    window._verifyPendingDate = initialDate || null;
    var html = '<div class="modal-overlay" onclick="closeVerifyReports()"></div>';
    html += '<div class="modal-content" style="max-width:920px;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:300;max-height:85vh;display:flex;flex-direction:column">';
    html += '<div class="modal-header" style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#f8f9fa;border-radius:6px 6px 0 0;font-weight:600"><span><i class="fas fa-clipboard-check"></i> 数据校对</span><div style="display:flex;gap:6px;align-items:center">'
          + '<input type="date" id="verifyDate" value="' + verifyYesterdayStr() + '" style="padding:3px 6px;border:1px solid #ddd;border-radius:4px;font-size:12px">'
          + '<button class="btn btn-sm" onclick="runVerifyReport()" style="font-size:11px"><i class="fas fa-play"></i> 生成报告</button>'
          + '<button class="btn btn-sm" onclick="printVerifyReport()" style="font-size:11px"><i class="fas fa-file-pdf"></i> 下载 PDF</button>'
          + '<button type="button" class="modal-close" onclick="closeVerifyReports()" style="font-size:18px;background:none;border:none;cursor:pointer">&times;</button></div></div>';
    html += '<div style="display:flex;flex:1;min-height:0">';
    html += '<div id="verifyList" style="width:270px;border-right:1px solid #eee;overflow-y:auto;padding:8px;background:#fff"></div>';
    html += '<div id="verifyDetail" style="flex:1;overflow:auto;padding:12px;background:#fafafa;min-width:0"></div>';
    html += '</div></div></div>';
    var overlay = document.createElement('div');
    overlay.id = 'verifyOverlay';
    overlay.innerHTML = html;
    overlay.style.cssText = 'position:fixed;inset:0;z-index:300';
    document.body.appendChild(overlay);
    await loadVerifyList();
    if (window._verifyPendingDate) {
        var pd = window._verifyPendingDate;
        window._verifyPendingDate = null;
        await showVerifyReport(pd);
    }
}

function verifyYesterdayStr() {
    var d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
}

function closeVerifyReports() {
    var el = document.getElementById('verifyOverlay');
    if (el) el.remove();
}

async function loadVerifyList() {
    var box = document.getElementById('verifyList');
    if (!box) return;
    box.innerHTML = '<div style="color:#999;font-size:12px;padding:8px">加载中...</div>';
    try {
        var res = await api('verify/reports?page=1&page_size=50');
        var items = (res && res.items) || [];
        // 按当前语言过滤报告：zh 显示主键，vi 优先 .vi 键；无对应语言报告时回退全部（避免列表空白，20261122）
        var isVi = getLang() === 'vi';
        if (isVi) {
            var viItems = items.filter(function(it) { return it.report_date.indexOf('.vi') > 0; });
            if (viItems.length) items = viItems;
        } else {
            items = items.filter(function(it) { return it.report_date.indexOf('.vi') < 0; });
        }
        if (!items.length) { box.innerHTML = '<div style="color:#999;font-size:12px;padding:8px">' + (isVi ? 'Chưa có báo cáo (tiếng Việt), bấm「Tạo báo cáo」' : '暂无报告，点击「生成报告」创建') + '</div>'; return; }
        box.innerHTML = items.map(function(it) {
            var s = {};
            try { s = JSON.parse(it.summary || '{}'); } catch(e) {}
            var line = (s.sessions !== undefined)
                ? ('场次' + s.sessions + ' | 匹配' + s.matched_persons + '(' + s.match_rate + '%) | 差' + (s.avg_diff != null ? s.avg_diff + 'pp' : '-'))
                : '';
            return '<div class="verify-item" data-date="' + it.report_date + '" style="padding:6px 8px;margin-bottom:4px;border-radius:4px;cursor:pointer;font-size:12px;background:#fff;border:1px solid #eee" onclick="showVerifyReport(\'' + it.report_date.replace('.vi','') + '\')">'
                + '<div style="font-weight:600">' + escHtml(it.report_date.replace('.vi','')) + '</div>'
                + '<div style="color:#888;font-size:11px">' + escHtml(line) + '</div>'
                + '</div>';
        }).join('');
    } catch(e) {
        box.innerHTML = '<div style="color:#dc2626;font-size:12px;padding:8px">加载失败: ' + escHtml(e.message) + '</div>';
    }
}

async function showVerifyReport(date) {
    var box = document.getElementById('verifyDetail');
    if (!box) return;
    var key = (getLang() === 'vi') ? date + '.vi' : date;   // 越语版独立存储键
    box.innerHTML = '<div style="color:#999;font-size:12px">加载中...</div>';
    try {
        var res = await api('verify/reports/' + key);
        if (!res || !res.report_date) { box.innerHTML = '<div style="color:#dc2626;font-size:12px">未找到报告（当前语言版本可能未生成）</div>'; return; }
        document.querySelectorAll('.verify-item').forEach(function(el) {
            el.style.background = (el.dataset.date === key) ? '#e3f2fd' : '#fff';
        });
        window._verifyContentCache = window._verifyContentCache || {};
        window._verifyContentCache[key] = res.content;
        window._verifyCurrentDate = key;
        box.innerHTML = renderReportMd(res.content || '');
    } catch(e) {
        box.innerHTML = '<div style="color:#dc2626;font-size:12px">加载失败: ' + escHtml(e.message) + '</div>';
    }
}

async function runVerifyReport() {
    var date = document.getElementById('verifyDate').value;
    if (!date) { showToast('请选择日期', 'error'); return; }
    var btn = event && event.target && event.target.closest ? event.target.closest('button') : null;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 生成中...'; }
    try {
        var d = await api('verify/reports/run', { method: 'POST', json: { date: date, lang: getLang() } });
        if (!d || !d.report_date) {
            showToast('生成失败: 报告未生成（脚本无输出）', 'error');
        } else {
            showToast('报告已生成', 'success');
            window._verifyReportDates = window._verifyReportDates || {};
            window._verifyReportDates[d.report_date] = d.summary || '{}';
            await loadVerifyList();
            await showVerifyReport(d.report_date);
        }
    } catch(e) {
        showToast('生成失败: ' + e.message, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-play"></i> 生成报告'; }
    }
}

// Markdown → HTML：优先 markdown-it（CDN，与 font-awesome 同源）；CDN 失败时降级为转义纯文本
function renderReportMd(text) {
    if (!text) return '';
    if (window.markdownit) {
        if (!renderReportMd._md) {
            renderReportMd._md = window.markdownit({
                html: false,   // 报告为可信生成内容，但仍禁用原始 HTML 输出
                linkify: true,
                typographer: false
            });
        }
        return '<div class="verify-md">' + renderReportMd._md.render(text) + '</div>';
    }
    var esc = function(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
    return '<pre style="white-space:pre-wrap;font-size:12px;padding:8px">' + esc(text) + '</pre>';
}

// 打印样式（下载 PDF 用：浏览器打印 → 另存为 PDF，零依赖）
var VERIFY_PRINT_CSS = 'body{font-family:"PingFang SC","Microsoft YaHei",sans-serif;margin:24px;color:#333}'
  + '.verify-md{font-size:12px;line-height:1.6}'
  + '.verify-md h2{font-size:16px;margin:14px 0 6px;padding-bottom:4px;border-bottom:1px solid #e5e7eb}'
  + '.verify-md h3{font-size:14px;margin:12px 0 4px}'
  + '.verify-md h4{font-size:13px;margin:8px 0 4px}'
  + '.verify-md table{border-collapse:collapse;width:100%;margin:8px 0}'
  + '.verify-md th,.verify-md td{border:1px solid #ddd;padding:4px 8px;text-align:left;white-space:nowrap;font-size:11px}'
  + '.verify-md th{background:#f5f5f5;font-weight:600}'
  + '.verify-md blockquote{margin:6px 0;padding:6px 10px;background:#f0f4f8;border-left:3px solid #90a4ae;color:#555}'
  + '.verify-md strong{color:#111}'
  + '.verify-md ul{margin:4px 0 4px 18px}'
  + '@media print{body{margin:10mm}.verify-md table{page-break-inside:auto}.verify-md tr{page-break-inside:avoid}.verify-md h2,.verify-md h3{page-break-after:avoid}}';

function printVerifyReport() {
    var date = window._verifyCurrentDate;
    if (!date) { showToast('请先打开一份报告再下载 PDF', 'error'); return; }
    var content = window._verifyContentCache && window._verifyContentCache[date];
    if (!content) { showToast('报告内容未加载，请先点击打开', 'error'); return; }
    var bodyHtml = renderReportMd(content);
    var win = window.open('', '_blank', 'width=980,height=760');
    if (!win) { showToast('浏览器拦截了弹窗，请允许后重试', 'error'); return; }
    win.document.write('<html><head><meta charset="utf-8"><title>数据校对报告 ' + date + '</title><style>' + VERIFY_PRINT_CSS + '</style></head>'
        + '<body>' + bodyHtml
        + '<script>window.onload=function(){setTimeout(function(){window.print();},400);}<\/script></body></html>');
    win.document.close();
}


/* ================= 工资代发收款码（批量 VietQR 带金额）================= */
var _paycodeBusy = false;
var paycodeTab = 'gen';
var PAY_TAB_ACTIVE = 'background:#1d4ed8;color:#fff;border-color:#1d4ed8';

function renderPayCodePage() {
  const main = $('#adminMain');
  main.innerHTML = ''
    + '<div style="display:flex;gap:8px;margin-bottom:12px">'
    +   '<button class="btn btn-sm" id="payTabGen" style="' + (paycodeTab === 'gen' ? PAY_TAB_ACTIVE : '') + '">生成收款码</button>'
    +   '<button class="btn btn-sm" id="payTabHist" style="' + (paycodeTab === 'hist' ? PAY_TAB_ACTIVE : '') + '">批次历史</button>'
    + '</div>'
    + '<div id="payUploadPane" style="' + (paycodeTab === 'gen' ? '' : 'display:none') + '">'
    +   '<div style="padding:14px 18px;background:#fff;border:1px solid #e5e7eb;border-radius:8px">'
    +     '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">'
    +       '<span style="font-weight:600">上传 Excel/CSV（列：员工编号 + 金额，金额单位 K 盾）</span>'
    +       '<input type="file" id="paycodeFile" accept=".xlsx,.xls,.csv" style="font-size:12px">'
    +       '<button class="btn btn-primary btn-sm" id="paycodeGenBtn" disabled><i class="fas fa-qrcode"></i> 生成收款码</button>'
    +       '<button class="btn btn-sm" id="paycodeTplBtn">下载模板</button>'
    +     '</div>'
    +     '<p style="font-size:12px;color:#6b7280;margin:8px 0 0">每行生成一个「带金额 VietQR」：手机银行/支付 App 扫码后自动带出收款账号+金额；逐张核对后付款，可标记【已发】留痕；每次生成自动归档为一个批次，可到「批次历史」重开。员工编号须与「直播员工-员工编号」一致（支持 57 或 00057，自动补零）；<b>金额以 K 盾为单位</b>（1 K 盾 = 1,000 VND，如 3000 表示 3,000,000 VND），导入时自动换算；<b>负数表示扣回/冲正</b>（如 -5 = -5,000 VND），负数行入库并冲减批次合计，但不生成收款码。</p>'
    +   '</div>'
    + '</div>'
    + '<div id="paycodeBody"><p style="color:#9ca3af;font-size:13px">上传文件后点击「生成收款码」，或在「批次历史」查看过往批次。</p></div>';

  $('#paycodeFile').addEventListener('change', () => {
    $('#paycodeGenBtn').disabled = !$('#paycodeFile').files.length;
  });
  $('#paycodeGenBtn').addEventListener('click', paycodeGenerate);
  $('#paycodeTplBtn').addEventListener('click', paycodeDownloadTpl);
  $('#payTabGen').addEventListener('click', () => { paycodeTab = 'gen'; setPaycodeTabUI(); $('#paycodeBody').innerHTML = '<p style="color:#9ca3af;font-size:13px">上传文件后点击「生成收款码」。</p>'; });
  $('#payTabHist').addEventListener('click', () => { paycodeTab = 'hist'; setPaycodeTabUI(); paycodeBatches(); });
  // viewer（特殊用户）：工资代发仅可查看批次历史（只读），隐藏生成入口
  if (state.role === 'viewer') {
    $('#payTabGen').style.display = 'none';
    paycodeTab = 'hist';
    setPaycodeTabUI();
    paycodeBatches();
  }
}

function setPaycodeTabUI() {
  $('#payTabGen').style.cssText = paycodeTab === 'gen' ? PAY_TAB_ACTIVE : '';
  $('#payTabHist').style.cssText = paycodeTab === 'hist' ? PAY_TAB_ACTIVE : '';
  $('#payUploadPane').style.display = paycodeTab === 'gen' ? '' : 'none';
}

function payApplyPaycodeTitle() {
  const main = $('#adminMain');
  const h = main.querySelector('.page-title');
  if (h) h.textContent = '工资代发收款码';
}

function paycodeDownloadTpl() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF员工编号,金额(K盾)\n00001,3000\n00002,4500\n'], { type: 'text/csv;charset=utf-8' }));
  a.download = '工资代发收款码模板.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

async function paycodeGenerate() {
  const input = $('#paycodeFile');
  if (!input.files || !input.files.length) { showToast('请先选择文件', 'error'); return; }
  if (_paycodeBusy) return;
  _paycodeBusy = true;
  const btn = $('#paycodeGenBtn');
  btn.disabled = true; btn.textContent = '生成中…';
  try {
    const fd = new FormData();
    fd.append('file', input.files[0]);
    const res = await fetch('api/paycode/generate', { method: 'POST', body: fd, credentials: 'same-origin' });
    const j = await res.json();
    if (!j.ok) { showToast(j.error || '生成失败', 'error'); return; }
    paycodeRender(j.data);
  } catch (e) {
    showToast('接口异常：' + e.message, 'error');
  } finally {
    _paycodeBusy = false;
    btn.disabled = false; btn.textContent = '生成收款码';
  }
}

/* 渲染收款码卡片（生成结果 / 批次详情通用）。d: {batch_id?, batch?批次信息, items:[{id,emp_no,name,bank,account,amount,payload,status,paid_at,paid_by,remark?,ok?,error?}]} */
async function paycodeRender(d) {
  const body = $('#paycodeBody');
  const items = d.items || [];
  const okItems = items.filter(i => i.payload);
  const errItems = items.filter(i => !i.payload);
  const sum = okItems.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const paidCount = okItems.filter(i => i.status === 'paid').length;
  const bBatch = d.batch;
  body.innerHTML = '';
  // 头部：批次信息 + 备注编辑 + 打印
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:10px;font-size:13px';
  const headL = document.createElement('div');
  headL.style.cssText = 'display:flex;gap:14px;align-items:center;flex-wrap:wrap';
  if (bBatch) {
    const rowsN = bBatch.total_rows || 0;
    const split = items.length > rowsN;
    headL.innerHTML = '<span style="color:#6b7280">批次 <b>#' + bBatch.id + '</b> · ' + esc(bBatch.created_at || '') + ' · 操作人 ' + esc(bBatch.created_by || '-') + '</span>'
      + '<span>共 <b>' + rowsN + '</b> 行</span>'
      + '<span>码 <b>' + items.length + '</b> 张</span>'
      + (split ? '<span style="color:#b45309">含拆分</span>' : '')
      + '<span style="color:#16a34a">已发 <b>' + paidCount + '</b> 笔</span>'
      + '<span>合计 <b style="color:#1d4ed8">' + fmtVND(sum) + '</b> VND</span>';
  } else if (d.batch_id) {
    const rowsN = d.total_rows || items.length;
    const split = okItems.length > (d.ok_count || 0);
    headL.innerHTML = '<span style="color:#6b7280">新批次 <b>#' + d.batch_id + '</b></span>'
      + '<span>共 <b>' + rowsN + '</b> 行</span>'
      + '<span style="color:#16a34a">成功 <b>' + (d.ok_count || 0) + '</b> 行</span>'
      + (errItems.length ? '<span style="color:#dc2626">失败 <b>' + errItems.length + '</b> 行</span>' : '')
      + '<span>码 <b>' + okItems.length + '</b> 张</span>'
      + (split ? '<span style="color:#b45309">含拆分</span>' : '')
      + '<span>合计 <b style="font-size:15px;color:#1d4ed8">' + fmtVND(sum) + '</b> VND</span>'
      + '<span style="color:#16a34a">已发 <b>' + paidCount + '</b> 笔</span>';
  }
  head.appendChild(headL);
  // 备注（仅批次详情可编辑）
  if (bBatch) {
    const rWrap = document.createElement('div');
    rWrap.style.cssText = 'display:flex;gap:6px;align-items:center';
    const ri = document.createElement('input');
    ri.placeholder = '添加批次备注';
    ri.value = bBatch.remark || '';
    ri.style.cssText = 'font-size:12px;width:190px;padding:2px 6px';
    const sBtn = document.createElement('button');
    sBtn.className = 'btn btn-write'; sBtn.textContent = '保存备注'; sBtn.style.cssText = 'font-size:11px;padding:1px 8px';
    sBtn.addEventListener('click', async () => {
      try { await api('paycode/batches/' + bBatch.id + '/remark', { method: 'POST', json: { remark: ri.value } }); showToast('备注已保存', 'success'); }
      catch (e) { showToast(e.message, 'error'); }
    });
    rWrap.appendChild(ri); rWrap.appendChild(sBtn);
    head.appendChild(rWrap);
  }
  // 打印 + 返回历史
  const ops = document.createElement('div');
  ops.style.cssText = 'display:flex;gap:8px;align-items:center;margin-left:auto';
  const pBtn = document.createElement('button');
  pBtn.className = 'btn btn-sm'; pBtn.textContent = '打印本页';
  pBtn.addEventListener('click', () => window.print());
  ops.appendChild(pBtn);
  const backBtn = document.createElement('button');
  backBtn.className = 'btn btn-sm'; backBtn.textContent = '批次历史';
  backBtn.addEventListener('click', () => { paycodeTab = 'hist'; setPaycodeTabUI(); paycodeBatches(); });
  ops.appendChild(backBtn);
  head.appendChild(ops);
  body.appendChild(head);

  const grid = document.createElement('div');
  grid.style.cssText = 'display:flex;flex-wrap:wrap;gap:14px';
  let openCard = null;  // 手风琴：同时只展开一张收款码
  items.forEach(it => {
    const card = document.createElement('div');
    card.style.cssText = (it.status === 'paid'
      ? 'background:#f0fdf4;border:2px solid #16a34a;border-radius:10px;padding:12px;width:230px;display:flex;flex-direction:column;align-items:center;gap:6px'
      : 'background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px;width:230px;display:flex;flex-direction:column;align-items:center;gap:6px');
    if (!it.payload) {
      // 负数行（扣回/冲正）amount 为负 VND，单位仍是 VND；同时标注 K 盾原值以免误解
      const amtVnd = (it.amount === null || it.amount === undefined || it.amount === '') ? null : Number(it.amount);
      const amtHtml = amtVnd
        ? '<span style="font-size:13px;font-weight:600">' + fmtVND(amtVnd) + ' VND</span>'
          + (amtVnd < 0
            ? '<span style="font-size:11px;color:#9ca3af">（' + fmtVND(amtVnd / 1000) + ' K盾）</span>'
            : '')
        : '';
      card.innerHTML = '<b style="font-size:13px">' + esc(it.emp_no) + '</b>'
        + (it.name ? '<span style="font-size:12px;color:#6b7280">' + esc(it.name) + '</span>' : '')
        + '<span style="font-size:12px;color:' + (it.negative ? '#b45309' : '#dc2626') + '">'
        + esc(it.error || '失败') + '</span>'
        + amtHtml;
      if (it.negative) {
        card.style.background = '#fffbeb';
        card.style.border = '1px solid #fcd34d';
      }
    } else {
      const qrWrap = document.createElement('div');
      qrWrap.style.cssText = 'display:none;margin-top:2px;text-align:center';
      card.appendChild(qrWrap);
      // 已发提示条（展开二维码时若已发则显示）
      const paidBanner = document.createElement('div');
      paidBanner.style.cssText = 'display:none;margin-top:2px;padding:4px 8px;border-radius:6px;font-size:11px;font-weight:600;color:#065f46;background:#d1fae5;border:1px solid #a7f3d0';
      paidBanner.textContent = '✓ 该笔已标记已发';
      card.appendChild(paidBanner);
      const info = document.createElement('div');
      info.style.cssText = 'font-size:12px;color:#374151;text-align:center;line-height:1.6';
      let nameLbl = esc(it.name || it.emp_no);
      if (it.split) nameLbl += ' <span style="color:#b45309;background:#fef3c7;border-radius:4px;padding:0 4px;font-size:10px">分笔 ' + it.split.idx + '/' + it.split.total + '</span>';
      info.innerHTML = '<div><b>' + nameLbl + '</b>（' + esc(it.emp_no) + '）</div>'
        + esc(it.bank) + ' · ' + esc(it.account) + '<br>'
        + '<span style="font-size:16px;color:#1d4ed8;font-weight:700">' + fmtVND(it.amount) + '</span> VND';
      card.appendChild(info);
      const hint = document.createElement('div');
      hint.style.cssText = 'font-size:11px;color:#8b5cf6;margin-top:2px';
      hint.textContent = '▸ 点击查看收款码';
      card.appendChild(hint);
      card.style.cursor = 'pointer';
      card.title = '点击展开/收起该收款码';
      let qrInited = false;
      card.addEventListener('click', () => {
        const isPaid = it.status === 'paid';
        // 自己已展开 -> 收起
        if (openCard && openCard.card === card) {
          qrWrap.style.display = 'none'; hint.textContent = '▸ 点击查看收款码';
          if (isPaid) paidBanner.style.display = 'none';
          openCard = null;
          return;
        }
        // 收起上一张
        if (openCard) {
          openCard.qrWrap.style.display = 'none';
          openCard.hint.textContent = '▸ 点击查看收款码';
          if (openCard.isPaid) openCard.paidBanner.style.display = 'none';
        }
        // 展开当前
        if (isPaid) paidBanner.style.display = 'block';
        if (!qrInited) {
          qrInited = true;
          try { new QRCode(qrWrap, { text: it.payload, width: 180, height: 180, correctLevel: QRCode.CorrectLevel.M }); }
          catch (e) { qrWrap.innerHTML = '<p style="font-size:11px;color:#ef4444;margin:0">二维码生成失败</p>'; }
          if (isPaid) paidBanner.style.display = 'block';
        }
        qrWrap.style.display = 'block'; hint.textContent = '▾ 点击收起';
        openCard = { card: card, qrWrap: qrWrap, hint: hint, paidBanner: paidBanner, isPaid: isPaid };
      });
      const stRow = document.createElement('div');
      stRow.style.cssText = 'margin-top:4px;font-size:11px;display:flex;align-items:center;gap:6px';
      const stText = document.createElement('span');
      stText.style.cssText = it.status === 'paid' ? 'color:#16a34a;font-weight:700;background:#d1fae5;padding:2px 8px;border-radius:4px' : 'color:#9ca3af';
      stText.textContent = it.status === 'paid' ? ('已发 ' + (it.paid_at || '') + ' · ' + (it.paid_by || '')) : '未发';
      const stBtn = document.createElement('button');
      stBtn.type = 'button'; stBtn.style.cssText = 'font-size:11px;padding:1px 8px;cursor:pointer';
      stBtn.className = 'btn btn-xs btn-write';
      stBtn.textContent = it.status === 'paid' ? '撤销' : '标记已发';
      stBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const to = it.status === 'paid' ? 'unpaid' : 'paid';
        try {
          const r = await api('paycode/records', { method: 'POST', json: { id: it.id, status: to } });
          it.status = r.status; it.paid_at = r.paid_at || ''; it.paid_by = r.paid_by || '';
          stText.style.cssText = r.status === 'paid' ? 'color:#16a34a;font-weight:700;background:#d1fae5;padding:2px 8px;border-radius:4px' : 'color:#9ca3af';
          card.style.border = r.status === 'paid' ? '2px solid #16a34a' : '1px solid #e5e7eb';
          card.style.background = r.status === 'paid' ? '#f0fdf4' : '#fff';
          stText.textContent = r.status === 'paid' ? ('已发 ' + (r.paid_at || '') + ' · ' + (r.paid_by || '')) : '未发';
          stBtn.textContent = r.status === 'paid' ? '撤销' : '标记已发';
          if (r.status === 'paid') { paidBanner.textContent = '✓ 该笔已标记已发'; showToast('已标记已发：' + it.emp_no, 'success'); }
          else { paidBanner.style.display = 'none'; showToast('已撤销标记：' + it.emp_no, 'success'); }
        } catch (e) { showToast(e.message, 'error'); }
      });
      stRow.appendChild(stText); stRow.appendChild(stBtn);
      card.appendChild(stRow);
    }
    grid.appendChild(card);
  });
  body.appendChild(grid);
  if (window.matchMedia && window.matchMedia('(min-width:900px)').matches) { /* 便于网格显示 */ }
}

/* 批次历史列表 */
async function paycodeBatches() {
  const body = $('#paycodeBody');
  body.innerHTML = '<p style="color:#6b7280">加载中…</p>';
  let list;
  try { list = await api('paycode/batches'); } catch (e) { body.innerHTML = '<p style="color:#dc2626">加载失败：' + esc(e.message) + '</p>'; return; }
  if (!list || !list.length) {
    body.innerHTML = '<p style="color:#9ca3af;margin-bottom:10px">暂无批次记录。</p>'
      + '<button class="btn btn-sm" onclick="paycodeTab=\'gen\';setPaycodeTabUI()">+ 新建批次</button>';
    return;
  }
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px';
  head.innerHTML = '<b style="font-size:13px">批次历史（' + list.length + '）</b>';
  const nb = document.createElement('button');
  nb.className = 'btn btn-sm'; nb.textContent = '+ 新建批次';
  nb.addEventListener('click', () => { paycodeTab = 'gen'; setPaycodeTabUI(); });
  head.appendChild(nb);
  body.innerHTML = '';
  body.appendChild(head);
  const tbl = document.createElement('table');
  tbl.className = 'tbl';
  tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;background:#fff';
  tbl.innerHTML = '<thead><tr style="background:#f9fafb;text-align:left"><th style="padding:7px">#</th><th>生成时间</th><th>操作人</th><th>行数</th><th>合计</th><th>已发</th><th>备注</th><th></th></tr></thead><tbody></tbody>';
  const tb = tbl.querySelector('tbody');
  list.forEach(b => {
    const hasPaid = (b.paid_rows || 0) > 0;
    const tr = document.createElement('tr');
    tr.style.cssText = 'border-bottom:1px solid #f1f3f5';
    const delBtn = hasPaid
      ? '<button class="btn btn-sm" style="font-size:11px;color:#d1d5db;cursor:not-allowed" disabled title="含已发记录，不可删除">删除</button>'
      : '<button class="btn btn-sm btn-write" style="font-size:11px;color:#dc2626" onclick="paycodeBatchDelete(' + b.id + ', this)">删除</button>';
    tr.innerHTML = '<td style="padding:7px">#' + b.id + '</td>'
      + '<td>' + esc(b.created_at || '') + '</td>'
      + '<td>' + esc(b.created_by || '-') + '</td>'
      + '<td>' + (b.ok_rows || 0) + '</td>'
      + '<td><b>' + fmtVND(b.total_amount || 0) + '</b> VND</td>'
      + '<td style="color:' + (hasPaid ? '#16a34a' : '#9ca3af') + '">' + (b.paid_rows || 0) + '</td>'
      + '<td>' + (b.remark ? '<span style="color:#374151">' + esc(b.remark) + '</span>' : '<span style="color:#d1d5db">—</span>') + '</td>'
      + '<td style="white-space:nowrap"><button class="btn btn-sm" style="font-size:11px" onclick="paycodeBatchOpen(' + b.id + ')">查看</button> ' + delBtn + '</td>';
    tb.appendChild(tr);
  });
  body.appendChild(tbl);
}

/* 删除批次（后端二次校验：含已发记录拒绝） */
async function paycodeBatchDelete(batchId, btn) {
  if (!confirm('删除批次 #' + batchId + '？\n该批次的收款码记录将一并删除（含失败行），不可恢复。')) return;
  if (btn) { btn.disabled = true; btn.textContent = '删除中…'; }
  try {
    const r = await api('paycode/batches/' + batchId, { method: 'DELETE' });
    showToast('批次 #' + batchId + ' 已删除（' + (r.removed_records || 0) + ' 笔记录）', 'success');
    paycodeBatches();
  } catch (e) {
    showToast('删除失败：' + e.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = '删除'; }
  }
}

/* 打开某个批次（重开二维码） */
async function paycodeBatchOpen(batchId) {
  const body = $('#paycodeBody');
  body.innerHTML = '<p style="color:#6b7280">加载中…</p>';
  let detail;
  try { detail = await api('paycode/batches/' + batchId); } catch (e) { body.innerHTML = '<p style="color:#dc2626">加载失败：' + esc(e.message) + '</p>'; return; }
  paycodeRender({ batch: detail.batch, items: detail.items });
}

/* ================= 员工表单（self forms）：一次性链接 + 待审核队列 ================= */
var selfFormsTab = 'gen';
var selfFormsQueueFilter = 'pending';
var selfFormsSelectedEmpNo = '';

const SELF_FORM_LABELS = {
  real_name: '真实姓名', gender: '性别', birth_date: '出生日期', phone_zalo: '手机/Zalo',
  email: '邮箱', id_card: '身份证',
  account_holder: '收款人（留空=本人）', bank: '银行', account: '银行账号', payee_phone: '收款人手机号',
  address: '家庭住址', emergency_contact: '紧急联系人', emergency_relation: '联系人关系', emergency_phone: '紧急联系电话',
};
const SELF_FORM_GROUPS = [
  { title: '👤 个人信息', fields: ['real_name', 'gender', 'birth_date', 'phone_zalo', 'email', 'id_card'] },
  { title: '🏦 银行账号', fields: ['account_holder', 'bank', 'account', 'payee_phone'] },
  { title: '🏠 家庭信息', fields: ['address', 'emergency_contact', 'emergency_relation', 'emergency_phone'] },
];
const SELF_FORM_STATUS_BADGE = {
  pending: '<span style="background:#fef3c7;color:#92400e;padding:1px 8px;border-radius:99px;font-size:11px">待审</span>',
  approved: '<span style="background:#dcfce7;color:#166534;padding:1px 8px;border-radius:99px;font-size:11px">已通过</span>',
  rejected: '<span style="background:#fee2e2;color:#991b1b;padding:1px 8px;border-radius:99px;font-size:11px">已驳回</span>',
};
const SELF_FORM_GENDER_TXT = { '1': '男', '2': '女', '': '（空）' };

function selfFormsSetTab(tab) {
  selfFormsTab = tab;
  const g = $('#sfTabGen'), q = $('#sfTabQueue');
  if (g) g.style.cssText = tab === 'gen' ? PAY_TAB_ACTIVE : '';
  if (q) q.style.cssText = tab === 'queue' ? PAY_TAB_ACTIVE : '';
  const pg = $('#sfGenPane'), pq = $('#sfQueuePane');
  if (pg) pg.style.display = tab === 'gen' ? '' : 'none';
  if (pq) pq.style.display = tab === 'queue' ? '' : 'none';
}

function selfFormsEmpLabel(e) {
  if (!e.emp_no) return e.nickname || '新员工（无编号）';
  const name = e.nickname || e.real_name || e.emp_no;
  const cn = e.cn_name ? '（' + e.cn_name + '）' : '';
  return name + cn + '（' + e.emp_no + '）';
}

function selfFormsCopyText(text) {
  const done = () => showToast(t('已复制'), 'success');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => { selfFormsCopyFallback(text); done(); });
  } else { selfFormsCopyFallback(text); done(); }
}
function selfFormsCopyFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:-9999px';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) {}
  document.body.removeChild(ta);
}

async function renderSelfFormsPage() {
  const el = $('#adminMain');
  el.innerHTML =
    '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap;align-items:center">'
    + '<button class="btn btn-sm" id="sfTabGen">🔗 生成链接</button>'
    + '<button class="btn btn-sm" id="sfTabQueue">📋 审核队列</button>'
    + '<span class="muted" style="font-size:12px">管理员生成一次性链接发 Zalo/Discord，员工自助填写，提交后在此审核写入</span>'
    + '</div>'
    + '<div id="sfGenPane"></div>'
    + '<div id="sfQueuePane" style="display:none"></div>';
  $('#sfTabGen').addEventListener('click', () => { selfFormsSetTab('gen'); selfFormsTokenList(); });
  $('#sfTabQueue').addEventListener('click', () => { selfFormsSetTab('queue'); selfFormsQueueLoad(); });
  selfFormsSetTab(selfFormsTab);
  selfFormsRenderGen();
  selfFormsQueue();
}

/* ---- Tab1：生成链接 ---- */
async function selfFormsRenderGen() {
  const pane = $('#sfGenPane');
  pane.innerHTML =
    '<div class="card" style="max-width:760px;padding:16px 18px">'
    + '<h3 style="margin-bottom:10px">为员工生成一次性邀请链接</h3>'
    + '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">'
    + '<label class="field" style="flex:1;min-width:260px;margin-bottom:0"><span>员工（空=新员工无编号）</span>'
    + '<div style="display:flex;gap:8px"><input type="text" id="sfEmpNo" placeholder="选择已有员工，或点「新员工」生成无编号链接" readonly style="flex:1;height:38px;padding:0 12px">'
    + '<button class="btn" id="sfPickBtn" style="height:38px">选择员工</button>'
    + '<button class="btn" id="sfNewEmpBtn" style="height:38px;background:#059669;color:#fff;border-color:#059669">新员工</button></div></label>'
    + '<label class="field" style="margin-bottom:0"><span>有效期</span><select id="sfDays" style="width:auto;height:38px;padding:0 10px">'
    + '<option value="7">7 天</option><option value="1">1 天</option><option value="3">3 天</option><option value="30">30 天</option>'
    + '</select></label>'
    + '<button class="btn btn-primary" id="sfGenBtn" style="height:38px;padding:0 20px">生成链接</button>'
    + '</div>'
    + '<div id="sfGenResult" style="margin-top:14px"></div>'
    + '</div>'
    + '<div class="card" style="max-width:760px;margin-top:14px;padding:16px 18px">'
    + '<h3 style="margin-bottom:10px">最近生成的链接</h3>'
    + '<div id="sfTokenList"><p class="muted">加载中...</p></div>'
    + '</div>';
  $('#sfPickBtn').addEventListener('click', () => {
    openRichEmpPicker(emp => {
      selfFormsSelectedEmpNo = emp.emp_no || '';
      $('#sfEmpNo').value = selfFormsEmpLabel(emp);
    });
  });
  $('#sfNewEmpBtn').addEventListener('click', () => {
    selfFormsSelectedEmpNo = 'NEW';
    $('#sfEmpNo').value = '新员工（无编号，审核通过后建档）';
  });
  $('#sfGenBtn').addEventListener('click', selfFormsGenToken);
  selfFormsTokenList();
}

async function selfFormsGenToken() {
  if (!selfFormsSelectedEmpNo) { showToast('请选择员工或点「新员工」生成无编号链接', 'error'); return; }
  const btn = $('#sfGenBtn');
  btn.disabled = true;
  try {
    const empNo = selfFormsSelectedEmpNo === 'NEW' ? '' : selfFormsSelectedEmpNo;
    const res = await api('self/forms/tokens', { method: 'POST', json: { emp_no: empNo, days: +$('#sfDays').value } });
    const d = res;  // api() 已解包 data，直接拿到 {token, url, ...}
    const _base = location.origin + (location.pathname.indexOf('/ma-test') === 0 ? '/ma-test-self' : '/ma-self');
    d.url = _base + '/?token=' + d.token; // 前端拼员工页链接，与复制链接逻辑一致
    $('#sfGenResult').innerHTML =
      '<div style="background:#f0fdf4;border:1px solid #86efac;border-radius:8px;padding:12px">'
      + '<div style="font-size:13px;margin-bottom:8px">✅ 已生成 · <b>' + esc(d.label) + '</b> · 有效期至 ' + esc(d.expires_at) + '</div>'
      + '<div style="display:flex;gap:8px"><input type="text" id="sfGenUrl" readonly value="' + esc(d.url) + '" style="flex:1;padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:12px">'
      + '<button class="btn btn-sm" id="sfGenCopyBtn">复制链接</button></div>'
      + '<div class="muted" style="font-size:12px;margin-top:6px">' + (selfFormsSelectedEmpNo === 'NEW'
          ? '发给新员工填写入职信息，提交审核通过后自动建档（审核时补充编号/岗位/昵称）。'
          : '把链接通过 Zalo / Discord 发给该员工，打开后即填写，提交后链接自动失效。') + '</div>'
      + '</div>';
    $('#sfGenCopyBtn').addEventListener('click', () => selfFormsCopyText($('#sfGenUrl').value));
    selfFormsTokenList();
  } catch (e) { showToast(e.message, 'error'); }
  btn.disabled = false;
}

async function selfFormsTokenList() {
  const box = $('#sfTokenList');
  if (!box) return;
  box.innerHTML = '<p class="muted">加载中...</p>';
  let rows = [];
  try { rows = (await api('self/forms/tokens')) || []; } catch (e) { box.innerHTML = '<p style="color:#dc2626">加载失败：' + esc(e.message) + '</p>'; return; }
  if (!rows.length) { box.innerHTML = '<p class="muted">暂无链接，先生成一个发给员工。</p>'; return; }
  const stLabel = { unused: '未使用', used: '已提交' };
  let html = '<div class="table-wrap"><table class="data-table"><thead><tr><th>员工</th><th>状态</th><th>有效期至</th><th>创建人</th><th>操作</th></tr></thead><tbody>';
  rows.forEach(r => {
    const expired = r.status === 'unused' && r.expires_at && r.expires_at < new Date().toISOString().slice(0, 19).replace('T', ' ');
    const st = expired ? '<span style="color:#9ca3af">已过期</span>' : (stLabel[r.status] || r.status);
    const canUse = r.status === 'unused' && !expired;
    html += '<tr><td>' + esc(selfFormsEmpLabel(r)) + '</td><td>' + st + '</td><td>' + esc(r.expires_at || '') + '</td><td>' + esc(r.created_by || '') + '</td><td>'
      + (canUse ? '<button class="btn btn-sm" style="font-size:11px" onclick="selfFormsCopyToken(' + r.id + ')">复制链接</button>' : '<span class="muted" style="font-size:12px">' + (r.status === 'used' ? '已失效' : '') + '</span>')
      + '</td></tr>';
  });
  html += '</tbody></table></div>';
  box.innerHTML = html;
}

async function selfFormsCopyToken(id) {
  let rows = [];
  try { rows = (await api('self/forms/tokens')) || []; } catch (e) { showToast(e.message, 'error'); return; }
  const r = rows.find(x => x.id === id);
  if (!r) return;
  const base = location.origin + (location.pathname.indexOf('/ma-test') === 0 ? '/ma-test-self' : '/ma-self');
  selfFormsCopyText(base + '/?token=' + r.token);
}

/* ---- Tab2：审核队列 ---- */
async function selfFormsQueue() {
  const pane = $('#sfQueuePane');
  if (!pane) return;
  pane.innerHTML =
    '<div class="card" style="max-width:960px;padding:16px 18px">'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px">'
    + '<h3 style="margin:0 8px 0 0">员工提交</h3>'
    + ['pending', 'approved', 'rejected'].map(s =>
        '<button class="btn btn-sm" id="sfQf_' + s + '" style="' + (selfFormsQueueFilter === s ? PAY_TAB_ACTIVE : '') + '">'
        + ({ pending: '待审', approved: '已通过', rejected: '已驳回' }[s]) + '</button>').join('')
    + '</div>'
    + '<div id="sfQueueList"><p class="muted">加载中...</p></div>'
    + '</div>';
  ['pending', 'approved', 'rejected'].forEach(s => {
    $('#sfQf_' + s).addEventListener('click', () => {
      selfFormsQueueFilter = s;
      selfFormsQueue();
    });
  });
  selfFormsQueueLoad();
}

async function selfFormsQueueLoad() {
  const box = $('#sfQueueList');
  box.innerHTML = '<p class="muted">加载中...</p>';
  let rows = [];
  try { rows = (await api('self/submissions?status=' + selfFormsQueueFilter)) || []; } catch (e) { box.innerHTML = '<p style="color:#dc2626">加载失败：' + esc(e.message) + '</p>'; return; }
  if (!rows.length) { box.innerHTML = '<p class="muted">暂无' + ({ pending: '待审', approved: '已通过', rejected: '已驳回' }[selfFormsQueueFilter]) + '提交。</p>'; return; }
  let html = '<div class="table-wrap"><table class="data-table"><thead><tr><th>员工</th><th>提交时间</th><th>状态</th><th>审核</th><th>操作</th></tr></thead><tbody>';
  rows.forEach(r => {
    html += '<tr>'
      + '<td>' + esc(selfFormsEmpLabel(r)) + '</td>'
      + '<td>' + esc(r.submitted_at || '') + '</td>'
      + '<td>' + (SELF_FORM_STATUS_BADGE[r.status] || r.status) + '</td>'
      + '<td style="font-size:12px">' + esc(r.reviewed_by || '-') + (r.review_remark ? '<br><span class="muted">' + esc(r.review_remark) + '</span>' : '') + '</td>'
      + '<td style="white-space:nowrap">'
      + '<button class="btn btn-sm" style="font-size:11px" onclick="selfFormsToggleDetail(' + r.id + ')">查看详情</button> '
      + (r.status === 'pending'
          ? '<button class="btn btn-sm" style="font-size:11px;background:#16a34a;color:#fff" onclick="selfFormsReview(' + r.id + ',\'approve\',' + (r.emp_exists ? 1 : 0) + ')">通过</button> '
            + '<button class="btn btn-sm" style="font-size:11px;background:#dc2626;color:#fff" onclick="selfFormsReview(' + r.id + ',\'reject\')">驳回</button>'
          : '')
      + '</td></tr>'
      + '<tr id="sfDetail_' + r.id + '" style="display:none"><td colspan="5" style="white-space:normal;max-width:none;overflow:visible;padding:10px 12px">' + selfFormsDetailHtml(r) + '</td></tr>';
  });
  html += '</tbody></table></div>';
  box.innerHTML = html;
}

function selfFormsToggleDetail(id) {
  const tr = $('#sfDetail_' + id);
  if (tr) tr.style.display = tr.style.display === 'none' ? '' : 'none';
}

function selfFormsDetailHtml(r) {
  let form = {};
  try { form = JSON.parse(r.form_json || '{}'); } catch (e) {}
  let html = '';
  if (!r.emp_exists) html += '<div style="background:#fef3c7;border:1px solid #fcd34d;border-radius:8px;padding:8px 10px;font-size:13px;margin-bottom:8px">⚠️ 新员工建档：通过后创建新档案，点击「通过」时补充编号/岗位等字段</div>';
  html += '<div style="background:#f9fafb;border-radius:8px;padding:10px">';
  SELF_FORM_GROUPS.forEach(g => {
    let rowsHtml = '';
    g.fields.forEach(f => {
      const v = String(form[f] || '').trim();
      if (!v) return; // 只显示员工提交的字段
      const cur = String(r[f] != null ? r[f] : '').trim();
      const changed = cur !== v;
      const disp = f === 'gender' ? (SELF_FORM_GENDER_TXT[v] || v) : v;
      rowsHtml += '<div style="display:flex;gap:8px;padding:4px 0;border-bottom:1px dashed #e5e7eb;font-size:13px">'
        + '<span style="width:130px;color:#6b7280;flex-shrink:0">' + esc(SELF_FORM_LABELS[f]) + '</span>'
        + '<span style="flex:1">' + esc(disp)
        + (changed ? ' <span style="color:#b45309;font-size:11px">（原值：' + esc(cur || '空') + '）</span>' : '')
        + '</span></div>';
    });
    if (rowsHtml) html += '<div style="margin-bottom:8px"><b style="font-size:13px">' + g.title + '</b>' + rowsHtml + '</div>';
  });
  html += '</div>';
  return html;
}

async function selfFormsReview(id, action, empExists) {
  let remark = '', supply = {};
  if (action === 'reject') {
    remark = prompt('驳回原因（可选，员工可见）', '') || '';
  } else if (empExists) {
    if (!confirm('确认通过？提交中的字段将写入员工档案（未填写字段保持原值）。')) return;
  } else {
    supply = await selfFormsBuildForm();
    if (!supply) return; // 取消建档
  }
  try {
    const body = { action: action, remark: remark };
    Object.assign(body, supply);
    const res = await api('self/submissions/' + id + '/review', { method: 'POST', json: body });
    if (action !== 'approve') {
      showToast('已驳回', 'success');
    } else {
      const changed = (res.changed || []).map(f => SELF_FORM_LABELS[f] || f).join('、');
      const where = (res.tables || []).map(t => t === 'live_employees' ? '直播员工表' : '游戏员工表').join(' + ');
      let tail = where ? '，写入 ' + where : '';
      if (!res.created && changed) tail += '，更新：' + changed;
      if (!res.created && !changed) tail += '（无变更）';
      showToast((res.created ? '已通过并建档' : '已通过') + (res.emp_no ? '（编号 ' + res.emp_no + '）' : '') + tail, 'success');
    }
  } catch (e) { showToast(e.message, 'error'); }
  selfFormsQueue();
}

/* 新员工建档弹窗：补充编号/昵称/岗位/雇佣类型/业务域/状态/入职日期 */
function selfFormsBuildForm() {
  return new Promise(async (resolve) => {
    let nxt = '00001';
    try { nxt = (await api('self/next-emp-no')).emp_no; } catch (e) {}
    const today = new Date().toISOString().slice(0, 10);
    const LIVE_POS = (state.meta && state.meta.live_positions) || ['主播', '陪玩', 'HR', '剪辑', '直播间管理员'];
    const GAME_POS = (state.meta && state.meta.positions) || ['GM', '军团长', 'GS', '其他'];
    const LIVE_ETYPE = (state.meta && state.meta.live_emp_types) || ['全职', '兼职'];
    const GAME_ETYPE = (state.meta && state.meta.employment_types) || ['试用期', '转正'];
    // 雇佣类型也随业务域联动：直播=全职/兼职（live_employees.emp_type）；游戏=试用期/转正（employees.employment_type）
    const typeOptsFor = function (d) {
      return (d === '游戏' ? GAME_ETYPE : LIVE_ETYPE)
        .map(function (x) { return '<option value="' + esc(x) + '">' + esc(x) + '</option>'; }).join('');
    };
    // 岗位随业务域联动：直播域与游戏域岗位体系不同；默认项置首（直播默认陪玩，保持原行为）
    const POS_DEFAULT = { '直播': '陪玩', '游戏': 'GM' };
    const posOptsFor = function (d) {
      const list = (d === '游戏' ? GAME_POS : LIVE_POS).slice();
      const i = list.indexOf(POS_DEFAULT[d] || '');
      if (i > 0) { list.splice(i, 1); list.unshift(POS_DEFAULT[d]); }
      return list.map(function (x) { return '<option value="' + esc(x) + '">' + esc(x) + '</option>'; }).join('');
    };
    const inp = 'style="width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:13px"';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1070;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)';
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { overlay.remove(); resolve(null); } });
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;border-radius:10px;max-width:520px;width:94%;max-height:88vh;overflow:auto;box-shadow:0 10px 40px rgba(0,0,0,.25)';
    box.innerHTML =
      '<div style="padding:12px 16px;border-bottom:1px solid #e5e7eb;background:#fef3c7;border-radius:10px 10px 0 0;font-size:14px"><b>新员工建档</b> — 通过后将创建新档案，请补充：<br><span style="font-size:12px;color:#92400e">⚠️ 注意选择「业务域」：游戏域人员将建档到游戏员工表（游戏管理可见）</span></div>'
      + '<div style="padding:14px 16px">'
      + '<label class="field"><span>员工编号 *</span><input id="sfbEmpNo" value="' + esc(nxt) + '" ' + inp + '></label>'
      + '<label class="field"><span>昵称（中国团队称呼）</span><input id="sfbNick" placeholder="留空=真实姓名" ' + inp + '></label>'
      + '<label class="field"><span>业务域</span><select id="sfbDomain" ' + inp + '><option value="直播">直播</option><option value="游戏">游戏</option></select></label>'
      + '<label class="field"><span>岗位</span><select id="sfbPos" ' + inp + '>' + posOptsFor('直播') + '</select></label>'
      + '<label class="field"><span>雇佣类型</span><select id="sfbType" ' + inp + '>' + typeOptsFor('直播') + '</select></label>'
      + '<label class="field"><span>状态</span><select id="sfbStatus" ' + inp + '><option value="在职">在职</option><option value="离职">离职</option></select></label>'
      + '<label class="field"><span>入职日期</span><input type="date" id="sfbEntry" value="' + today + '" ' + inp + '></label>'
      + '</div>'
      + '<div style="display:flex;gap:8px;padding:12px 16px;border-top:1px solid #e5e7eb;justify-content:flex-end">'
      + '<button class="btn btn-sm" id="sfbCancel">取消</button>'
      + '<button class="btn btn-sm btn-primary" id="sfbOk">通过并建档</button></div>';
    document.body.appendChild(overlay);
    overlay.appendChild(box);
    $('#sfbDomain').addEventListener('change', function () {
      $('#sfbPos').innerHTML = posOptsFor(this.value);
      $('#sfbType').innerHTML = typeOptsFor(this.value);
    });
    $('#sfbCancel').addEventListener('click', function () { overlay.remove(); resolve(null); });
    $('#sfbOk').addEventListener('click', function () {
      var empNo = $('#sfbEmpNo').value.trim();
      if (!empNo) { showToast('员工编号必填', 'error'); return; }
      // 先取值再移除弹窗（移除后 DOM 查询返回 null）
      var dom = $('#sfbDomain').value;
      var typ = $('#sfbType').value;
      const payload = {
        emp_no: empNo,
        nickname: $('#sfbNick').value.trim(),
        domain: dom,
        position: $('#sfbPos').value,
        // emp_type 为直播表语义，employment_type 为游戏员工表语义（域=游戏时同步写入 employees）
        emp_type: dom === '游戏' ? '全职' : typ,
        employment_type: dom === '游戏' ? typ : '转正',
        status: $('#sfbStatus').value,
        entry_date: $('#sfbEntry').value,
      };
      overlay.remove();
      resolve(payload);
    });
  });
}

/* ================= 月度工资表（底薪折算）20261207 ================= */

const SALARY_WD = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function scheduleDayOffLabel(v) {
  const n = parseInt(v, 10);
  return (n >= 1 && n <= 7) ? SALARY_WD[n - 1] : '';
}

const salaryState = { month: '', mode: 'simple', items: [], summary: null, dirty: {} };

function prevMonthStr() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function salaryRoundK(x) { return Math.round(x / 1000) * 1000; }

function renderSalaryPage() {
  const main = $('#adminMain');
  main.innerHTML = '';
  if (!salaryState.month) salaryState.month = prevMonthStr();

  // ---- 工具条 ----
  const bar = document.createElement('div');
  bar.className = 'filter-bar';
  bar.style.flexWrap = 'wrap';
  bar.innerHTML =
    '<label style="margin-right:6px">月份</label>' +
    '<input type="month" id="salaryMonth" value="' + salaryState.month + '" style="margin-right:12px">' +
    '<label style="margin-right:6px">出勤模式</label>' +
    '<select id="salaryMode" style="margin-right:12px">' +
    '  <option value="simple"' + (salaryState.mode === 'simple' ? ' selected' : '') + '>简单（当月天数−5）</option>' +
    '  <option value="precise"' + (salaryState.mode === 'precise' ? ' selected' : '') + '>精确（按休息日）</option>' +
    '</select>' +
    '<button class="btn" id="salaryReloadBtn">↻ 重新计算</button>' +
    '<button class="btn btn-primary btn-write" id="salarySaveAdjBtn">保存调整</button>' +
    '<button class="btn btn-write" id="salarySnapBtn">保存快照</button>' +
    '<button class="btn" id="salaryXlsxBtn">导出 Excel</button>' +
    '<button class="btn btn-write" id="salarySyncDayoffBtn" title="从主播源表副本（streamer_users）按越南真名/中文名匹配，写入员工休息日；只补空不覆盖">⟳ 同步休息日</button>' +
    '<div class="spacer"></div>';
  main.appendChild(bar);

  const tip = document.createElement('div');
  tip.id = 'salaryTip';
  tip.style.cssText = 'font-size:12px;color:#6b7280;margin:4px 0 10px 2px;line-height:1.7';
  main.appendChild(tip);

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.id = 'salaryTableWrap';
  main.appendChild(tableWrap);

  const footNote = document.createElement('div');
  footNote.id = 'salaryFoot';
  footNote.style.cssText = 'font-size:12px;color:#6b7280;margin:8px 0 18px 2px';
  main.appendChild(footNote);

  const snapTitle = document.createElement('div');
  snapTitle.style.cssText = 'font-weight:600;margin:14px 0 6px 2px;font-size:13px';
  snapTitle.textContent = '本月快照';
  main.appendChild(snapTitle);

  const snapWrap = document.createElement('div');
  snapWrap.id = 'salarySnapWrap';
  main.appendChild(snapWrap);

  $('#salaryMonth').addEventListener('change', e => {
    salaryState.month = e.target.value || prevMonthStr();
    salaryState.dirty = {};
    loadSalaryMonth();
  });
  $('#salaryMode').addEventListener('change', e => {
    salaryState.mode = e.target.value;
    salaryState.dirty = {};
    loadSalaryMonth();
  });
  $('#salaryReloadBtn').addEventListener('click', () => { salaryState.dirty = {}; loadSalaryMonth(); });
  $('#salarySaveAdjBtn').addEventListener('click', saveSalaryAdjust);
  $('#salarySnapBtn').addEventListener('click', saveSalarySnapshot);
  $('#salaryXlsxBtn').addEventListener('click', async () => {
    // 所见即所得：导出前先同步页面上的请假/核定，避免 Excel 与页面不一致
    try {
      await api('salary/adjust', { method: 'POST', json: { month: salaryState.month, rows: salaryRowsPayload() } });
    } catch (err) {
      showToast('同步请假失败：' + err.message, 'error');
      return;
    }
    downloadFile('api/salary/monthly.xlsx?month=' + encodeURIComponent(salaryState.month) +
                 '&mode=' + encodeURIComponent(salaryState.mode), 'salary-' + salaryState.month + '.xlsx', '正在生成 Excel…');
  });
  $('#salarySyncDayoffBtn').addEventListener('click', syncSalaryDayOff);

  loadSalaryMonth();
}

async function loadSalaryMonth() {
  const wrap = $('#salaryTableWrap');
  if (wrap) wrap.innerHTML = '<div style="padding:20px;color:#6b7280">加载中…</div>';
  try {
    const data = await api('salary/monthly?month=' + encodeURIComponent(salaryState.month) +
                           '&mode=' + encodeURIComponent(salaryState.mode));
    salaryState.items = data.items || [];
    salaryState.summary = data.summary || {};
    salaryState.mode = data.mode || salaryState.mode;
    renderSalaryTable();
    loadSalarySnapshots();
  } catch (err) {
    showToast(err.message, 'error');
    if (wrap) wrap.innerHTML = '<div style="padding:20px;color:#dc2626">' + esc(err.message) + '</div>';
  }
}

function renderSalaryTable() {
  const wrap = $('#salaryTableWrap');
  if (!wrap) return;
  const s = salaryState.summary || {};
  const tip = $('#salaryTip');
  if (tip) {
    tip.innerHTML = (salaryState.mode === 'precise'
      ? '精确模式：应出勤 = 当月天数 − 该员工休息日星期出现次数（未设休息日回退简单口径并标 ⚠️）；自动出勤 = 计薪区间内除去休息日的天数'
      : '简单模式：应出勤 = 当月天数 − 5（' + (s.days_in_month || 0) + ' 天 → ' + (s.base_days || 0) + ' 天）；自动出勤 = 计薪区间天数 × 应出勤 ÷ 当月天数（四舍五入）')
      + ' ｜ 计薪区间 = max(月初, 入职日) ~ min(月末, 离职日)，入职/离职当天计入'
      + ' ｜ 实发出勤 = 自动出勤 − 请假；实发工资 = 合同工资 ÷ 应出勤 × 实发出勤（千位取整）';
  }

  if (!salaryState.items.length) {
    wrap.innerHTML = '<div style="padding:20px;color:#6b7280">该月无计薪员工</div>';
    const foot = $('#salaryFoot');
    if (foot) foot.textContent = '';
    return;
  }

  const cols = ['工号', '昵称', '越南姓名', '岗位', '休息日', '状态', '合同工资',
                '应出勤', '自动出勤', '请假', '核定出勤', '实发出勤', '实发工资', '计算公式'];
  let h = '<table class="data-table"><thead><tr>';
  cols.forEach(c => { h += '<th>' + c + '</th>'; });
  h += '</tr></thead><tbody>';

  salaryState.items.forEach((it, idx) => {
    const hasFlag = (it.flags || []).length > 0;
    const noPay = (it.flags || []).some(f => f.indexOf('强制不计薪') >= 0);
    const warn = !noPay && (it.flags || []).some(f => f.indexOf('超出') >= 0 || f.indexOf('异常') >= 0 || f.indexOf('无合同工资') >= 0);
    h += '<tr' + (noPay ? ' style="background:#f9fafb;color:#9ca3af"' : (warn ? ' style="background:#fef2f2"' : '')) + '>';
    h += '<td>' + esc(it.emp_no) + '</td>';
    h += '<td>' + esc(it.nickname) + '</td>';
    h += '<td>' + esc(it.real_name) + '</td>';
    h += '<td>' + esc(it.position) + '</td>';
    h += '<td>' + esc(it.day_off_label || '—') + '</td>';
    h += '<td>' + esc(it.status) + '</td>';
    h += '<td style="text-align:right">' + (it.salary ? fmtVND(it.salary) : '<span style="color:#dc2626">未设置</span>') + '</td>';
    h += '<td style="text-align:center">' + it.base_days + '</td>';
    h += '<td style="text-align:center">' + it.auto_days + '</td>';
    h += '<td style="text-align:center"><input type="number" step="0.5" min="0" style="width:64px;text-align:center" ' +
         'data-emp="' + esc(it.emp_no) + '" data-idx="' + idx + '" class="salaryLeaveInput" value="' + (it.leave_days || 0) + '"></td>';
    h += '<td style="text-align:center"><input type="number" step="0.5" min="0" style="width:64px;text-align:center" placeholder="自动" ' +
         'data-emp="' + esc(it.emp_no) + '" data-idx="' + idx + '" class="salaryOverrideInput" value="' +
         (it.override_days === null || it.override_days === undefined ? '' : it.override_days) + '"></td>';
    h += '<td style="text-align:center" id="salaryActual' + idx + '">' + it.actual_days + '</td>';
    h += '<td style="text-align:right;font-weight:600" id="salaryPay' + idx + '">' +
         (noPay ? '<span style="color:#9ca3af">不计薪</span>' : fmtVND(it.pay)) + '</td>';
    h += '<td style="font-size:11px;color:#6b7280">' + esc(it.formula) +
         (hasFlag ? '<br><span style="color:#b45309">⚠️ ' + esc((it.flags || []).join('；')) + '</span>' : '') + '</td>';
    h += '</tr>';
  });

  const total = salaryState.items.reduce((a, b) => a + (b.pay || 0), 0);
  h += '<tr style="background:#f9fafb;font-weight:600">' +
       '<td colspan="6">合计 ' + salaryState.items.length + ' 人</td>' +
       '<td></td><td></td><td></td><td></td><td></td><td></td>' +
       '<td style="text-align:right" id="salaryTotalPay">' + fmtVND(total) + '</td><td></td></tr>';
  h += '</tbody></table>';
  wrap.innerHTML = h;

  const foot = $('#salaryFoot');
  if (foot) {
    foot.textContent = '薪资基数取「转正底薪 formal_salary」，为空取「试用期底薪 probation_salary」，两者皆空则口径显示「—」并标「档案无合同工资」；' +
      '请假天数修改后点「保存请假」入库，入库后实发工资按后端重算。';
  }

  $$('.salaryLeaveInput').forEach(inp => {
    inp.addEventListener('change', () => {
      const idx = parseInt(inp.dataset.idx, 10);
      const it = salaryState.items[idx];
      if (!it) return;
      let v = parseFloat(inp.value);
      if (isNaN(v) || v < 0) v = 0;
      it.leave_days = v;
      salaryRecalcRow(idx);
    });
  });
  $$('.salaryOverrideInput').forEach(inp => {
    inp.addEventListener('change', () => {
      const idx = parseInt(inp.dataset.idx, 10);
      const it = salaryState.items[idx];
      if (!it) return;
      const raw = inp.value.trim();
      if (raw === '') {
        it.override_days = null;
      } else {
        let v = parseFloat(raw);
        if (isNaN(v) || v < 0) v = 0;
        it.override_days = v;
      }
      salaryRecalcRow(idx);
    });
  });
}

// 单行重算：核定出勤非空时优先；否则 自动出勤 − 请假
function salaryRecalcRow(idx) {
  const it = salaryState.items[idx];
  if (!it) return;
  const hasOverride = (it.override_days !== null && it.override_days !== undefined && it.override_days !== '');
  it.actual_days = hasOverride
    ? Math.max(0, parseFloat(it.override_days) || 0)
    : Math.max(0, (it.auto_days || 0) - (it.leave_days || 0));
  const noPay = (it.flags || []).some(f => f.indexOf('强制不计薪') >= 0);
  it.pay = noPay ? 0 : (it.base_days ? salaryRoundK(it.salary / it.base_days * it.actual_days) : 0);
  it.formula = noPay ? '强制不计薪（不计入实发）'
    : it.salary.toLocaleString('en-US') + ' ÷ ' + it.base_days + ' × ' + it.actual_days +
      ' = ' + it.pay.toLocaleString('en-US');
  salaryState.dirty[it.emp_no] = true;
  const aEl = $('#salaryActual' + idx);
  const pEl = $('#salaryPay' + idx);
  if (aEl) aEl.textContent = it.actual_days;
  if (pEl) pEl.innerHTML = noPay ? '<span style="color:#9ca3af">不计薪</span>' : fmtVND(it.pay);
  const tEl = $('#salaryTotalPay');
  if (tEl) tEl.textContent = fmtVND(salaryState.items.reduce((a, b) => a + (b.pay || 0), 0));
}

async function saveSalaryAdjust() {
  if (!salaryState.items.length) { showToast('无数据可保存', 'error'); return; }
  try {
    const data = await api('salary/adjust', { method: 'POST', json: { month: salaryState.month, rows: salaryRowsPayload() } });
    showToast('已保存 ' + (data.saved || 0) + ' 人的请假/核定', 'success');
    salaryState.dirty = {};
    loadSalaryMonth();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function saveSalarySnapshot() {
  const remark = prompt('快照备注（可空）：', '');
  if (remark === null) return;
  try {
    // 所见即所得：先把页面上未提交的请假/核定同步入库，再按库值重算快照
    await api('salary/adjust', { method: 'POST', json: { month: salaryState.month, rows: salaryRowsPayload() } });
    await api('salary/snapshot', { method: 'POST', json: { month: salaryState.month, mode: salaryState.mode, remark: remark } });
    showToast('已同步请假并保存快照', 'success');
    salaryState.dirty = {};
    loadSalaryMonth();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// 当前页面上的请假/核定值 → 提交格式
function salaryRowsPayload() {
  return salaryState.items.map(it => ({
    emp_no: it.emp_no,
    leave_days: it.leave_days || 0,
    override_days: (it.override_days === null || it.override_days === undefined || it.override_days === '') ? null : it.override_days,
  }));
}

async function loadSalarySnapshots() {
  const wrap = $('#salarySnapWrap');
  if (!wrap) return;
  try {
    const list = await api('salary/snapshots?month=' + encodeURIComponent(salaryState.month));
    if (!list.length) {
      wrap.innerHTML = '<div style="color:#9ca3af;font-size:12px">暂无快照</div>';
      return;
    }
    let h = '<table class="data-table"><thead><tr><th>ID</th><th>保存时间</th><th>模式</th>' +
            '<th>人数</th><th>实发合计</th><th>备注</th><th>操作人</th><th>操作</th></tr></thead><tbody>';
    list.forEach(s => {
      const sum = s.summary || {};
      h += '<tr><td>' + s.id + '</td><td>' + esc(s.created_at || '') + '</td>' +
           '<td>' + (s.mode === 'precise' ? '精确' : '简单') + '</td>' +
           '<td>' + (sum.count || 0) + '</td>' +
           '<td style="text-align:right">' + fmtVND(sum.total_pay || 0) + '</td>' +
           '<td>' + esc(s.remark || '') + '</td>' +
           '<td>' + esc(s.created_by || '') + '</td>' +
           '<td><button class="btn btn-sm" data-snap="' + s.id + '">导出 Excel</button> ' +
           '<button class="btn btn-sm" data-snapdel="' + s.id + '">删除</button></td></tr>';
    });
    h += '</tbody></table>';
    wrap.innerHTML = h;
    $$('[data-snap]', wrap).forEach(b => b.addEventListener('click', () => {
      const id = b.dataset.snap;
      const snap = list.find(x => String(x.id) === String(id)) || {};
      // 文件名以快照备注作为后缀（非法字符替换为_；备注为空回退 snap<id>）
      const remark = String(snap.remark || '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 40).trim();
      const suffix = remark || ('snap' + id);
      const month = snap.month || salaryState.month || '';
      downloadFile('api/salary/snapshot/' + id + '.xlsx',
                   'salary-' + month + '-' + suffix + '.xlsx', '正在导出…');
    }));
    $$('[data-snapdel]', wrap).forEach(b => b.addEventListener('click', async () => {
      if (!confirm('确认删除该快照？')) return;
      try {
        await api('salary/snapshot/' + b.dataset.snapdel, { method: 'DELETE' });
        showToast('已删除', 'success');
        loadSalarySnapshots();
      } catch (err) { showToast(err.message, 'error'); }
    }));
  } catch (err) {
    wrap.innerHTML = '<div style="color:#dc2626;font-size:12px">' + esc(err.message) + '</div>';
  }
}

async function syncSalaryDayOff() {
  if (!confirm('从主播源表（streamer_users）同步休息日到员工档案？只补空值，不覆盖已有设置。')) return;
  try {
    const data = await api('salary/sync-dayoff', { method: 'POST', json: {} });
    const m = (data.matched || []).length;
    const u = (data.unmatched || []).length;
    const sk = (data.skipped_existing || []).length;
    let msg = '匹配写入 ' + m + ' 人；已有值跳过 ' + sk + ' 人；未匹配 ' + u + ' 人';
    if (u) {
      msg += '（未匹配：' + (data.unmatched || []).map(x => x.nickname || x.emp_no).join('、') + '）';
    }
    showToast(msg, m ? 'success' : '', 6000);
    loadSalaryMonth();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ==================== 账号详情抽屉（20261208 重构）====================
// 列表精简为 5 列，行点击打开本抽屉；封禁状态查询、封禁/解封、军团归属同步、编辑均在此操作
function openAccountDrawer(item, opts) {
  const body = $('#drawerBody');
  body.innerHTML = '';
  $('#drawerTitle').textContent = '账号详情：' + (item.nickname || item.game_uid || ('#' + item.id));
  openModal('drawer');

  // ---- 基本信息 ----
  const sec1 = document.createElement('div');
  sec1.className = 'drawer-section';
  sec1.innerHTML = '<h4>基本信息</h4>';
  const grid = document.createElement('div');
  grid.className = 'detail-grid';
  [
    ['游戏 UID', item.game_uid],
    ['本地昵称', item.nickname],
    ['所属员工', optionLabel('employees', item.employee_id)],
    ['所属军团', optionLabel('guilds', item.guild_id)],
    ['状态（手动初始值）', item.status],
    ['TikTok 账号', item.tiktok_account],
    ['备注', item.remark],
    ['创建时间', item.created_at],
    ['修改时间', item.updated_at],
  ].forEach(([k, v]) => {
    const div = document.createElement('div');
    div.innerHTML = '<span class="k">' + esc(k) + '：</span><span class="v">' + esc(v) + '</span>';
    grid.appendChild(div);
  });
  sec1.appendChild(grid);
  body.appendChild(sec1);

  // ---- 游戏侧状态（封禁 + 实际军团，均为已落库缓存）----
  const sec2 = document.createElement('div');
  sec2.className = 'drawer-section';
  sec2.innerHTML = '<h4>游戏侧状态</h4>';
  const grid2 = document.createElement('div');
  grid2.className = 'detail-grid';

  const hasBan = item.gm_status !== null && item.gm_status !== undefined;
  const banned = item.gm_status === 0 || item.gm_status === 2;
  const banText = hasBan ? (item.gm_status_label || String(item.gm_status)) : '未查询';
  const banColor = !hasBan ? '#94a3b8' : (banned ? '#dc2626' : '#16a34a');
  const banTime = item.gm_status_checked_at ? '（查询于 ' + item.gm_status_checked_at + '）' : '';

  const hasGmGuild = item.gm_guild_id !== null && item.gm_guild_id !== undefined;
  let guildText, guildColor;
  if (!hasGmGuild) {
    guildText = item.gm_guild_checked_at ? '双服歧义待选' : '未查询';
    guildColor = item.gm_guild_checked_at ? '#f59e0b' : '#94a3b8';
  } else if (Number(item.gm_guild_id) > 0) {
    guildText = (item.gm_server || '') + ' #' + item.gm_guild_id;
    guildColor = '#2563eb';
  } else {
    guildText = '无军团';
    guildColor = '#94a3b8';
  }
  const guildTime = item.gm_guild_checked_at ? '（查询于 ' + item.gm_guild_checked_at + '）' : '';

  [
    ['状态（系统查询）', '<span style="color:' + banColor + '">' + esc(banText) + '</span>' + esc(banTime)],
    ['游戏实际军团', '<span style="color:' + guildColor + '">' + esc(guildText) + '</span>' + esc(guildTime)],
  ].forEach(([k, html]) => {
    const div = document.createElement('div');
    div.innerHTML = '<span class="k">' + esc(k) + '：</span><span class="v">' + html + '</span>';
    grid2.appendChild(div);
  });
  sec2.appendChild(grid2);

  // 双服真实信息（点「军团同步」后填充）
  const dual = document.createElement('div');
  dual.id = 'accDualInfo';
  dual.style.cssText = 'margin-top:10px;font-size:13px;color:#6b7280;line-height:1.7';
  dual.textContent = 'Q服 / K服 真实角色信息：点下方「军团同步」查询';
  sec2.appendChild(dual);
  body.appendChild(sec2);

  // ---- 操作区 ----
  const ops = document.createElement('div');
  ops.className = 'drawer-section';
  ops.innerHTML = '<h4>操作</h4>';
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';

  const checkBtn = document.createElement('button');
  checkBtn.className = 'btn';
  checkBtn.textContent = '查状态';
  checkBtn.title = '查询游戏管理后台的真实封禁状态并保存';
  checkBtn.addEventListener('click', () => accCheckStatus(item, checkBtn));
  bar.appendChild(checkBtn);

  if (state.role === 'super') {
    if (item.gm_status === 1) {
      const banBtn = document.createElement('button');
      banBtn.className = 'btn btn-danger';
      banBtn.textContent = '封禁';
      banBtn.title = '永久封禁（执行后飞书通知）';
      banBtn.addEventListener('click', () => accExec(item, 'ban'));
      bar.appendChild(banBtn);
    } else if (item.gm_status === 0 || item.gm_status === 2) {
      const unbanBtn = document.createElement('button');
      unbanBtn.className = 'btn';
      unbanBtn.textContent = '解封';
      unbanBtn.title = '解除封禁（执行后飞书通知）';
      unbanBtn.addEventListener('click', () => accExec(item, 'unban'));
      bar.appendChild(unbanBtn);
    }
  }

  const guildBtn = document.createElement('button');
  guildBtn.className = 'btn';
  guildBtn.textContent = '军团同步';
  guildBtn.title = '查询游戏中的实际军团并同步到本地「所属军团」，同时按服同步昵称';
  guildBtn.addEventListener('click', () => accGuildSync(item, guildBtn));
  bar.appendChild(guildBtn);

  const editBtn = document.createElement('button');
  editBtn.className = 'btn btn-write';
  editBtn.textContent = '编辑';
  editBtn.addEventListener('click', () => openFormModal('accounts', item));
  bar.appendChild(editBtn);

  ops.appendChild(bar);
  body.appendChild(ops);

  // 打开即主动查询系统状态并落库（重绘时 skipAuto 防递归）
  if (!(opts && opts.skipAuto)) accAutoCheck(item);
}

// 打开抽屉自动查询封禁状态（系统结果优先，落库后重绘）
async function accAutoCheck(item) {
  try {
    const d = await api('accounts/' + item.id + '/gm-status', { method: 'POST', json: {} });
    item.gm_status = d.gm_status;
    item.gm_status_label = d.gm_status_label;
    item.gm_status_checked_at = d.gm_status_checked_at;
    openAccountDrawer(item, { skipAuto: true });
    loadList('accounts');
  } catch (e) {
    showToast('自动查询状态失败：' + e.message, 'error');
  }
}

// 手动重查封禁状态（落库缓存，成功后重绘抽屉以按新状态显示封禁/解封）
async function accCheckStatus(item, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '查询中…'; }
  try {
    const d = await api('accounts/' + item.id + '/gm-status', { method: 'POST', json: {} });
    item.gm_status = d.gm_status;
    item.gm_status_label = d.gm_status_label;
    item.gm_status_checked_at = d.gm_status_checked_at;
    if (d.differs) {
      showToast('封禁状态「' + d.gm_status_label + '」与本地「' + (d.local_status || '空') + '」不一致（本地仅供参考）', 'error');
    } else {
      showToast('封禁状态：' + d.gm_status_label, 'success');
    }
    openAccountDrawer(item, { skipAuto: true });
    loadList('accounts');
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '查状态'; }
    showToast(e.message, 'error');
  }
}

// 封禁 / 解封（仅 super 可见入口）
async function accExec(item, action) {
  const label = action === 'ban' ? '永久封禁' : '解封';
  const name = item.nickname || item.game_uid;
  if (!confirm('确认对「' + name + '」(UID ' + item.game_uid + ') 执行「' + label + '」？\n\n执行后立即调用 GM 接口生效（封禁会踢线），并发送飞书通知。')) return;
  try {
    const r = await api('accounts/' + item.id + '/gm-ban', { method: 'POST', json: { action: action } });
    showToast('已' + r.action_label + '（UID ' + r.game_uid + '，原状态 ' + r.gm_status_label + '）' +
      (r.push_ok ? '，飞书已通知' : '，飞书通知失败：' + (r.push_err || '')), 'success');
    item.gm_status = (action === 'ban') ? 2 : 1;
    item.gm_status_label = (action === 'ban') ? '永久封禁' : '正常';
    openAccountDrawer(item, { skipAuto: true });
    loadList('accounts');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// 军团归属查询 + 同步（同时按服回写昵称）
async function accGuildSync(item, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '查询中…'; }
  const dual = $('#accDualInfo');
  try {
    const d = await api('accounts/' + item.id + '/gm-guild', { method: 'POST', json: {} });
    const cands = d.candidates || [];
    if (dual) {
      dual.innerHTML = '';
      cands.forEach(c => {
        const gid = Number(c.gm_guild_id) || 0;
        const line = document.createElement('div');
        line.textContent = c.server + '：' + (c.player_name || '（无角色）') + ' · ' +
          (gid > 0 ? ('军团 #' + gid + (c.local_guild_name ? ' → ' + c.local_guild_name : ' → 本地未建档')) : '无军团') +
          (c.name_match ? ' ✔昵称匹配' : '');
        dual.appendChild(line);
      });
      if (!cands.length) dual.textContent = 'Q服 / K服 均无该 UID 角色';
    }
    if (item.nickname !== undefined && d.nickname_synced) {
      showToast('昵称已按' + d.decided.server + '同步：' + d.nickname_new, 'success', 5000);
    }

    if (d.decided) {
      const c = d.decided;
      const gmGid = Number(c.gm_guild_id) || 0;
      if (gmGid <= 0) {
        showToast(c.server + ' 无军团', '', 4000);
      } else {
        const localName = c.local_guild_name || '（本地军团表未建档）';
        const same = String(item.guild_id || '') === String(c.local_guild_id || '');
        showToast('游戏实际军团：' + c.server + ' #' + gmGid + ' → ' + localName, same ? 'success' : '', 6000);
        if (!same && c.local_guild_id) {
          if (confirm('游戏实际军团：' + c.server + ' #' + gmGid + '（玩家名 ' + c.player_name +
            '）\n本地对应：' + localName + '\n\n本地与游戏不一致，是否同步？\n（确定 = 同步；取消 = 不同步）')) {
            const r = await api('accounts/' + item.id + '/gm-guild-sync',
              { method: 'POST', json: { server: c.server, gm_guild_id: gmGid } });
            showToast('已同步军团：' + r.guild_name, 'success');
            item.guild_id = r.guild_id;
          }
        } else if (!c.local_guild_id) {
          showToast('本地军团表无 ' + c.server + ' #' + gmGid + '，无法同步', 'error', 6000);
        }
      }
    } else if (d.conclusion === 'no_guild') {
      showToast('Q服 / K服 均无军团', '', 4000);
    } else if (d.conclusion === 'not_found') {
      showToast('Q服 / K服 均无该 UID 角色', 'error', 6000);
    } else {
      const lines2 = cands.map(c => c.server + '：' + (c.player_name || '（无角色）') + '（' +
        (Number(c.gm_guild_id) > 0 ? ('军团 #' + c.gm_guild_id) : '无军团') + '）').join('\n');
      const sel = prompt('游戏双服都查到该 UID（本地昵称「' + (d.nickname || '空') + '」），需人工判服：\n\n' +
        lines2 + '\n\n请输入要同步的服务器（Q 或 K；留空取消）：', '');
      if (sel === null) { openAccountDrawer(item, { skipAuto: true }); return; }
      const sv = sel.trim().toUpperCase();
      if (sv !== 'Q' && sv !== 'K') { openAccountDrawer(item, { skipAuto: true }); return; }
      const target = cands.find(c => c.server === (sv === 'Q' ? 'Q服' : 'K服'));
      if (!target) { showToast('该服无查询结果', 'error'); openAccountDrawer(item, { skipAuto: true }); return; }
      const tgid = Number(target.gm_guild_id) || 0;
      if (tgid <= 0) { showToast(target.server + ' 无军团', '', 4000); openAccountDrawer(item, { skipAuto: true }); return; }
      if (!target.local_guild_id) {
        showToast('本地军团表无 ' + target.server + ' #' + tgid + '，无法同步', 'error', 6000);
        openAccountDrawer(item, { skipAuto: true });
        return;
      }
      const r = await api('accounts/' + item.id + '/gm-guild-sync',
        { method: 'POST', json: { server: target.server, gm_guild_id: tgid } });
      showToast('已同步军团：' + r.guild_name, 'success');
      item.guild_id = r.guild_id;
    }
    // 回填缓存字段，重绘后抽屉显示最新状态
    item.gm_guild_id = d.decided ? d.decided.gm_guild_id : (d.conclusion === 'no_guild' ? 0 : item.gm_guild_id);
    item.gm_server = d.decided ? d.decided.server : (d.conclusion === 'no_guild' ? '' : item.gm_server);
    item.gm_guild_checked_at = d.checked_at;
    if (d.nickname_synced) item.nickname = d.nickname_new;
    openAccountDrawer(item, { skipAuto: true });
    loadList('accounts');
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '军团同步'; }
    showToast(e.message, 'error');
  }
}

// ==================== 列表页批量队列 ====================
// 一键刷新封禁状态：按当前筛选条件拉取本页账号（不依赖 DOM，避免列隐藏时误判无账号）
async function gbBatchCheck() {
  const ls = getListState('accounts');
  const params = new URLSearchParams({ page: ls.page, page_size: PAGE_SIZE });
  if (ls.keyword) params.set('keyword', ls.keyword);
  Object.keys(ls.filters).forEach(k => {
    const v = ls.filters[k];
    if (v !== '' && v !== null && v !== undefined) params.set(k, v);
  });
  let data;
  try {
    data = await api('game_accounts?' + params.toString());
  } catch (e) {
    return showToast('获取账号列表失败：' + e.message, 'error');
  }
  const items = data.items || [];
  if (!items.length) return showToast('当前筛选条件下本页无账号（共 ' + (data.total || 0) + ' 条），请检查筛选条件', 'error', 5000);
  if (!confirm('按队列依次刷新本页 ' + items.length + ' 个账号的封禁状态（每个约 1 秒，共约 ' + items.length + ' 秒）？\n\n结果会存入本地，详情页直接展示。')) return;
  const btn = $('#gmBatchBtn');
  if (btn) { btn.disabled = true; btn.textContent = '查询中 0/' + items.length; }
  let ok = 0, fail = 0;
  for (let i = 0; i < items.length; i++) {
    if (btn) btn.textContent = '查询中 ' + (i + 1) + '/' + items.length;
    try {
      await api('accounts/' + items[i].id + '/gm-status', { method: 'POST', json: {} });
      ok++;
    } catch (e) {
      fail++;
    }
  }
  if (btn) { btn.disabled = false; btn.textContent = '⟳ 一键刷新封禁状态'; }
  showToast('封禁状态刷新完成：成功 ' + ok + ' 个' + (fail ? '，失败 ' + fail + ' 个' : ''), fail ? 'error' : 'success', 5000);
  loadList('accounts');
}

// 一键刷新军团归属：按当前筛选条件拉取本页账号（不依赖 DOM）
async function gbGuildBatch() {
  const ls = getListState('accounts');
  const params = new URLSearchParams({ page: ls.page, page_size: PAGE_SIZE });
  if (ls.keyword) params.set('keyword', ls.keyword);
  Object.keys(ls.filters).forEach(k => {
    const v = ls.filters[k];
    if (v !== '' && v !== null && v !== undefined) params.set(k, v);
  });
  let data;
  try {
    data = await api('game_accounts?' + params.toString());
  } catch (e) {
    return showToast('获取账号列表失败：' + e.message, 'error');
  }
  const items = data.items || [];
  if (!items.length) return showToast('当前筛选条件下本页无账号（共 ' + (data.total || 0) + ' 条），请检查筛选条件', 'error', 5000);
  if (!confirm('按队列依次刷新本页 ' + items.length + ' 个账号的游戏实际军团？\n\n已填军团的按本地服查（约 1 秒/个）；未填的查双服（约 2 秒/个）。')) return;
  const btn = $('#ggBatchBtn');
  if (btn) { btn.disabled = true; btn.textContent = '查询中 0/' + items.length; }
  let ok = 0, amb = 0, nog = 0, fail = 0;
  let nickSynced = 0;
  for (let i = 0; i < items.length; i++) {
    if (btn) btn.textContent = '查询中 ' + (i + 1) + '/' + items.length;
    try {
      const d = await api('accounts/' + items[i].id + '/gm-guild', { method: 'POST', json: {} });
      if (d.nickname_synced) nickSynced++;
      if (d.decided) {
        ok++;
      } else if (d.conclusion === 'no_guild' || d.conclusion === 'not_found') {
        nog++;
      } else {
        amb++;
      }
    } catch (e) {
      fail++;
    }
  }
  if (btn) { btn.disabled = false; btn.textContent = '⟳ 一键刷新军团归属'; }
  showToast('军团归属刷新完成：有军团 ' + ok + ' 个' + (nog ? '，无军团 ' + nog + ' 个' : '') + (amb ? '，歧义待选 ' + amb + ' 个' : '') + (fail ? '，失败 ' + fail + ' 个' : '') + (nickSynced ? '；昵称同步 ' + nickSynced + ' 个' : ''), (amb || fail) ? 'error' : 'success', 6000);
  loadList('accounts');
}
