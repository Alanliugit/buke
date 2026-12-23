/* ============================================================
 * 补课管理系统 · 前端逻辑
 * 纯原生 JS，无框架，自适应手机 / iPad / 电脑
 * ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const el = (id) => document.getElementById(id);

const STORE_TOKEN = 'bk_token';
const STORE_VIEW = 'bk_view';

const S = {
  token: localStorage.getItem(STORE_TOKEN) || '',
  data: null,
  tab: 'overview',
  view: localStorage.getItem(STORE_VIEW) || (window.innerWidth < 640 ? 'list' : 'calendar'),
  month: null,
  query: '',
  cmtDate: '', // 评语页：只看某一天
  cmtOpen: new Set(), // 评语页：展开了哪几条
  filter: 'all',
  pid: null, // 正在查看第几期（null = 最新一期）
};

/* ------------------------------ 小工具 ------------------------------ */

const pad = (n) => String(n).padStart(2, '0');
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const parseD = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// 本期从哪天开始排课：优先用「开始补课日期」，老数据没有就用缴费日
function startOf(p) {
  return (p && (p.start_at || p.paid_at)) || null;
}

const fmtMD = (s) => {
  if (!s) return '';
  const d = parseD(s);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
};
const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const wd = (s) => WD[parseD(s).getDay()];
const isWeekend = (s) => [0, 6].includes(parseD(s).getDay());
const shiftDate = (s, n) => {
  const d = parseD(s);
  d.setDate(d.getDate() + n);
  return dateStr(d);
};
const isMonday = (s) => parseD(s).getDay() === 1;
const daysInMonth = (y, m) => new Date(y, m, 0).getDate();

/* 年级：小学一年级 ~ 高三，每学年分上/下学期 */
const GRADES = [
  ['小学', ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级']],
  ['初中', ['初一', '初二', '初三']],
  ['高中', ['高一', '高二', '高三']],
];
function gradeOptions(cur) {
  let html = '';
  GRADES.forEach(([sec, list]) => {
    html += `<optgroup label="${sec}">`;
    list.forEach((g) => {
      ['上学期', '下学期'].forEach((term) => {
        const v = `${g}${term}`;
        html += `<option value="${v}" ${v === cur ? 'selected' : ''}>${v}</option>`;
      });
    });
    html += '</optgroup>';
  });
  return html;
}

function currentStudent() {
  const list = S.data.students || [];
  const active = S.data.active_payment;
  if (active && active.student_name) {
    return list.find((x) => x.id === active.student_id) || { name: active.student_name, gender: active.student_gender, grade: active.student_grade };
  }
  return list[0] || null;
}

function studentLine() {
  const stu = currentStudent();
  if (!stu || !stu.name) return '';
  const bits = [stu.name, stu.gender, stu.grade].filter(Boolean);
  return `<div class="student-line"><span class="stu-ico">学生</span>${bits
    .map((b, i) => `<span class="${i === 0 ? 'stu-name' : 'stu-meta'}">${esc(b)}</span>`)
    .join('<i class="stu-dot">·</i>')}</div>`;
}

const SLOT_LABEL = { AM: '上午', NOON: '中午', PM: '下午', EVE: '晚上' };
const SLOT_SHORT = { AM: '上', NOON: '中', PM: '下', EVE: '晚' };
const slotLabel = (s) => SLOT_LABEL[s] || '上午';
const slotShort = (s) => SLOT_SHORT[s] || '上';
/** 每天可选的时段：工作日（含周一自习）上午/中午/晚上，周末 上午/下午/晚上 */
const slotsOf = (s) => (isWeekend(s) ? ['AM', 'PM', 'EVE'] : ['AM', 'NOON', 'EVE']);
/** 默认时段：周末上午，工作日晚上 */
const defaultSlotOf = (s) => (isWeekend(s) ? 'AM' : 'EVE');
/** 时长只有 1 小时 / 2 小时两档，按天给出顺序（周末 2 小时在前） */
const minutesOf = (s) => (isWeekend(s) ? [120, 60] : [60, 120]);
const isStudy = (l) => l && l.kind === 'study';
const countIt = (l) => l && l.counts !== 0;
const statusText = (s) => ({ done: '已完成', leave: '请假', pending: '待上课' }[s] || '待上课');

function hm(min) {
  min = Math.round(Number(min) || 0);
  if (min < 60) return `${min}分钟`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}小时${m}分钟` : `${h}小时`;
}
function hs(min) {
  const v = (Number(min) || 0) / 60;
  return `${Number.isInteger(v) ? v : v.toFixed(1)}h`;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function toast(msg, type) {
  const t = el('toast');
  t.textContent = msg;
  t.className = 'toast show' + (type === 'err' ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = 'toast'; }, 2600);
}

/* ------------------------------ 请求 ------------------------------ */

async function req(path, { method = 'GET', body } = {}) {
  // 单文件预览版会注入本地模拟接口（数据存浏览器），正式部署时走下面的 fetch
  if (window.__PREVIEW_API__) return window.__PREVIEW_API__(path, { method, body });
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(S.token ? { Authorization: 'Bearer ' + S.token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw Object.assign(new Error('连不上服务器，请确认服务已启动'), { status: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || '请求失败'), { status: res.status });
  return data;
}

/* ------------------------------ 数据 ------------------------------ */

const isAdmin = () => S.data && S.data.me && S.data.me.role === 'admin';
const lessons = () => (S.data && S.data.lessons) || [];
const lessonById = (id) => lessons().find((l) => l.id === Number(id));
const lessonsOn = (date) => lessons().filter((l) => l.date === date);

function calcStats() {
  const p = S.data.active_payment;
  const total = Math.round((p ? p.total_hours : 32) * 60);
  const ls = lessons();
  const doneMin = ls
    .filter((l) => l.status === 'done' && countIt(l))
    .reduce((a, l) => a + (l.actual_minutes || l.planned_minutes), 0);
  return {
    total,
    done: doneMin,
    left: Math.max(0, total - doneMin),
    doneCount: ls.filter((l) => l.status === 'done').length,
    studyCount: ls.filter((l) => isStudy(l) && l.status === 'done').length,
    leaveCount: ls.filter((l) => l.status === 'leave').length,
    pendingCount: ls.filter((l) => l.status === 'pending').length,
    pct: total ? Math.min(100, Math.round((doneMin / total) * 100)) : 0,
  };
}

function latestPaymentId() {
  const ps = S.data.payments || [];
  return ps.length ? ps[0].id : null;
}

/** 历史期次要不要锁成只读。补齐旧期数据时把它改成 false，补完再改回 true */
const HISTORY_READONLY = false;

/** 现在看的是不是历史期次（不是最新一期） */
function isHistoryPeriod() {
  const p = S.data.active_payment;
  return !!(p && p.id !== latestPaymentId());
}

/** 当前这一期是不是"只读的历史期" */
function historyLocked() {
  return isHistoryPeriod() && HISTORY_READONLY;
}

/** 概览顶部的期次切换条 */
function periodBar() {
  const ps = S.data.payments || [];
  if (ps.length <= 1) return '';
  const asc = ps.slice().reverse(); // 第 1 期排在最左
  const cur = S.data.active_payment ? S.data.active_payment.id : null;
  const stats = S.data.payment_stats || [];
  const chips = asc
    .map((p, i) => {
      const st = stats.find((x) => x.payment_id === p.id) || {};
      const on = p.id === cur;
      return `<button class="pd-chip${on ? ' on' : ''}" data-act="period" data-id="${p.id}">
        <b>第 ${i + 1} 期</b>
        <span>${fmtMD(startOf(p))}–${fmtMD(st.max_d || startOf(p))}<i> · ${Number(p.total_hours)}h</i></span>
      </button>`;
    })
    .join('');
  return `<div class="pd-bar">${chips}</div>`;
}

function cycleEnd() {
  const ls = lessons();
  if (!ls.length) return startOf(S.data.active_payment);
  return ls.reduce((a, l) => (l.date > a ? l.date : a), ls[0].date);
}

function pendingLessons() {
  return lessons().filter((l) => l.status === 'pending');
}

/** 还剩多少个上课日（不是节课） */
function leftDays() {
  return new Set(pendingLessons().map((l) => l.date)).size;
}

function nextLesson() {
  const today = S.data.today || todayStr();
  const pending = lessons().filter((l) => l.status === 'pending');
  if (!pending.length) return null;
  const future = pending.filter((l) => l.date >= today);
  return (future[0] || pending[0]);
}

/* ------------------------------ 启动 ------------------------------ */

async function init() {
  const params = new URLSearchParams(location.search);
  const share = params.get('share');
  if (share) {
    // 只读分享页：token 只在这一次打开里生效，不写入本机登录状态；
    // 地址栏保留 ?share=，老师刷新还能继续看
    S.token = share;
  }
  if (!S.token) return showLogin();
  try {
    await load();
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      localStorage.removeItem(STORE_TOKEN);
      S.token = '';
      showLogin();
      if (share) toast('这个分享链接已失效', 'err');
    } else {
      showLogin();
      toast(e.message, 'err');
    }
  }
}

function showLogin() {
  el('app').classList.add('hidden');
  el('login').classList.remove('hidden');
  el('login-user').value = 'admin';
  el('login-pass').value = '';
  setTimeout(() => el('login-pass').focus(), 60);
}

async function load() {
  const data = await req('/bootstrap' + (S.pid ? `?payment_id=${S.pid}` : ''));
  S.data = data;
  if (!S.month) S.month = (data.today || todayStr()).slice(0, 7);
  render();
}

async function reload() {
  try {
    await load();
  } catch (e) {
    toast(e.message, 'err');
    if (e.status === 401) { localStorage.removeItem(STORE_TOKEN); S.token = ''; showLogin(); }
  }
}

/* ------------------------------ 渲染入口 ------------------------------ */

function render() {
  el('login').classList.add('hidden');
  el('app').classList.remove('hidden');
  renderHeader();
  renderTabs();
  renderView();
}

function renderHeader() {
  const me = S.data.me;
  const p = S.data.active_payment;
  el('cycle-text').textContent = p
    ? `${isHistoryPeriod() ? '历史期次 · ' : ''}${fmtMD(startOf(p))} 起 · 共 ${p.total_hours} 小时 · 预计上到 ${fmtMD(cycleEnd())}`
    : '还没有登记缴费';
  if (me.role !== 'admin') {
    // 老师打开的只读分享页：不显示链接名字，也不给「退出」（点了会跳到登录页）
    el('who').innerHTML =
      '<span class="badge-role viewer ro-combo">只读<i class="ro-sep">·</i>可以查看补课情况和老师评语</span>';
    return;
  }
  const showName = me.name && me.name !== '管理员' && me.name !== me.username;
  el('who').innerHTML = `
    <span class="badge-role admin">管理员</span>
    ${showName ? `<span>${esc(me.name)}</span>` : ''}
    <button class="btn sm ghost" data-act="logout">退出</button>`;
}

function renderTabs() {
  const tabs = isAdmin()
    ? [['overview', '概览'], ['scores', '成绩'], ['payments', '缴费'], ['comments', '评语'], ['settings', '设置']]
    : [['overview', '概览'], ['scores', '成绩']];
  el('tabs').innerHTML = tabs
    .map(([k, label]) => `<button class="tab ${S.tab === k ? 'active' : ''}" data-act="tab" data-tab="${k}">${label}</button>`)
    .join('');
}

function renderView() {
  const v = el('view');
  const bar = ''; // 只读提示已经放到顶部，页内不再重复
  let html = '';
  if (!isAdmin() && S.tab !== 'overview' && S.tab !== 'scores') S.tab = 'overview';
  if (S.tab === 'overview') html = renderOverview();
  else if (S.tab === 'scores') html = renderScores();
  else if (S.tab === 'payments') html = renderPayments();
  else if (S.tab === 'comments') html = renderComments();
  else if (S.tab === 'settings') html = renderSettings();
  v.innerHTML = bar + html;
  if (S.tab === 'comments') {
    const input = $('[data-role="comment-search"]');
    if (input) { input.value = S.query; input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  }
}

/* ------------------------------ 概览 ------------------------------ */

function renderOverview() {
  const p = S.data.active_payment;
  if (!p) {
    return `<div class="card"><div class="empty">
      还没有登记缴费记录<br /><br />
      ${isAdmin() ? '<button class="btn primary" data-act="add-pay">＋ 登记第一笔缴费</button>' : '等管理员登记后就能看到课表了'}
    </div></div>`;
  }
  const st = calcStats();
  const next = nextLesson();
  return `
    ${studentLine()}
    ${periodBar()}
    <div class="stats">
      <div class="stat">
        <div class="label">本期总课时</div>
        <div class="num gray">${p.total_hours}<span>小时</span></div>
        <div class="sub">${fmtMD(startOf(p))} – ${fmtMD(cycleEnd())}</div>
      </div>
      <div class="stat">
        <div class="label">已补课时</div>
        <div class="num done">${hs(st.done).replace('h', '')}<span>小时</span></div>
      </div>
      <div class="stat">
        <div class="label">未补课时</div>
        <div class="num blue">${hs(st.left).replace('h', '')}<span>小时</span></div>
      </div>
      <div class="stat">
        <div class="label">请假</div>
        <div class="num leave">${st.leaveCount}<span>次</span></div>
        ${st.leaveCount > 0 ? '<div class="sub">课时已往后排</div>' : ''}
      </div>
      <div class="stat">
        <div class="label">${isHistoryPeriod() ? '本期结束' : '预计补课到'}</div>
        <div class="num date">${fmtMD(cycleEnd())}</div>
      </div>
    </div>

    ${isAdmin() && !historyLocked() && fewLeftDays()
      ? `<div class="alert-red">⚠ 课时只剩 ${fewLeftDays()} 天（未补 ${hs(st.left)}），预计 ${fmtMD(
          cycleEnd()
        )} 上完，请提前安排时间</div>`
      : ''}

    ${isAdmin()
      ? next
        ? nextCard(next)
        : `<div class="card next"><div><div class="next-date">本期课程已全部完成 🎉</div><div class="next-meta">共补课 ${hs(st.done)}</div></div></div>`
      : ''}

    <div class="card">
      <div class="card-head"><h3>本期进度</h3><span class="muted">${st.pct}%</span></div>
      <div class="bar"><i style="width:${st.pct}%"></i></div>
      <div class="bar-legend">
        <span>已补 <b>${hs(st.done)}</b></span>
        <span>未补 <b>${hs(st.left)}</b></span>
      </div>
    </div>

    ${monthCalCard()}

    ${isAdmin() ? `<div class="card">
      <div class="card-head"><h3>缴费信息</h3><span class="muted">${isHistoryPeriod() ? '本期' : '最近一次'}</span></div>
      <div class="pay-row" style="border:0;padding:0">
        <div class="pay-main">
          <div class="pay-amount">¥ ${Number(p.amount).toLocaleString('zh-CN')}${
          p.student_name
            ? `<span class="pay-stu">${esc(p.student_name)}${p.student_grade ? ' · ' + esc(p.student_grade) : ''}</span>`
            : ''
        }</div>
          <div class="pay-sub">缴费日 ${fmtMD(p.paid_at)} · 开始补课 ${fmtMD(startOf(p))} · 总课时 ${p.total_hours} 小时${p.note ? ' · ' + esc(p.note) : ''}</div>
        </div>
      </div>
    </div>` : ''}`;
}

/** 星期几上色：周一自习日一种、周二~周五一种、周六周日一种、请假红 */
function wdClass(ds, status) {
  if (status === 'leave') return 'wd-leave';
  const d = new Date(ds + 'T00:00:00').getDay();
  if (d === 1) return 'wd-mon';
  if (d === 0 || d === 6) return 'wd-week';
  return 'wd-work';
}

function nextCard(l) {
  const study = isStudy(l) && !countIt(l);
  const btn = study ? '确认自习' : '确认上课';
  return `<div class="card next">
    <div>
      <div class="next-date">${fmtMD(l.date)}<em class="${wdClass(l.date, l.status)}">${wd(l.date)}${l.date === S.data.today ? ' · 今天' : ''}</em>${study ? '<span class="tag study">自习</span>' : ''}</div>
      <div class="next-meta">${slotLabel(l.slot)} · ${hm(l.planned_minutes)}${l.is_makeup ? ' · 补课' : ''}${study && !countIt(l) ? ' · 不计课时' : ''}</div>
    </div>
    <div class="next-actions">
      ${
        historyLocked()
          ? `<span class="hist-tag">历史期次 · 只读</span><button class="btn" data-act="lesson" data-id="${l.id}">查看详情</button>`
          : `<button class="btn primary" data-act="${isAdmin() ? 'confirm' : 'lesson'}" data-id="${l.id}">${isAdmin() ? btn : '查看详情'}</button>
             ${isAdmin() && study ? `<button class="btn" data-act="cancel-study" data-id="${l.id}">取消自习</button>` : ''}
             ${isAdmin() ? `<button class="btn btn-leave" data-act="leave" data-id="${l.id}">请假</button>` : ''}`
      }
    </div>
  </div>`;
}

/* -------- 概览月历：一眼看出哪天上了、上多久、还能上到几号 -------- */

/** 课时只剩三天（含以下）时，概览上用红字提醒 */
function fewLeftDays() {
  const d = leftDays();
  return d > 0 && d <= 3 ? d : 0;
}

/** 需要显示哪几个月：从本期开始那一天所在的月，一直到本期结束所在的月（最多 4 个月） */
function calMonths() {
  const pay = S.data.active_payment;
  if (!pay) return [];
  const startYm = startOf(pay).slice(0, 7);
  const endYm = (cycleEnd() || startOf(pay)).slice(0, 7);
  const out = [];
  let [y, m] = startYm.split('-').map(Number);
  while (out.length < 4) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    out.push(ym);
    if (ym >= endYm) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function monthCalHTML(ym) {
  const [y, m] = ym.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const dim = daysInMonth(y, m);
  const cells = Math.ceil((startOffset + dim) / 7) * 7;
  const today = S.data.today || todayStr();
  const pay = S.data.active_payment;
  const endDate = cycleEnd();
  let html = `<div class="mcal"><div class="mcal-head"><b>${y} 年 ${m} 月</b></div><div class="mcal-grid">`;
  ['一', '二', '三', '四', '五', '六', '日'].forEach((d, i) => {
    html += `<div class="mc-dow ${i >= 5 ? 'we' : ''}">${d}</div>`;
  });

  for (let i = 0; i < cells; i++) {
    const dayNum = i - startOffset + 1;
    const inMonth = dayNum >= 1 && dayNum <= dim;
    const d = new Date(y, m - 1, dayNum);
    const ds = dateStr(d);
    const ls = inMonth ? lessonsOn(ds) : [];
    const inCycle = inMonth && pay && ds >= startOf(pay) && endDate && ds <= endDate;

    let cls = 'mc-cell';
    let inner = `<span class="mc-dnum">${inMonth ? d.getDate() : ''}</span>`;

    if (ls.length) {
      const l = ls[0];
      const study = isStudy(l);
      const min = l.status === 'done' && l.actual_minutes ? l.actual_minutes : l.planned_minutes;
      if (l.status === 'done') {
        cls += study ? ' study done' : ' done';
        inner += study
          ? '<span class="mc-h">自习</span>'
          : `<span class="mc-h">${hs(min)}</span><span class="mc-s">${slotLabel(l.slot)}</span>`;
      } else if (l.status === 'leave') {
        cls += ' leave';
        inner += '<span class="mc-h">请假</span>';
      } else {
        cls += study ? ' study' : ' pending';
        inner += `<span class="mc-h">${study ? '自习' : hs(l.planned_minutes)}</span>`;
      }
    } else if (inCycle) {
      // 还没排到/还没确认：按默认规则灰色提示（周一自习、工作日 1h、周末 2h）
      const mon = isMonday(ds);
      cls += mon ? ' study ghost' : ' pending';
      inner += `<span class="mc-h">${mon ? '自习' : hs(isWeekend(ds) ? 120 : 60)}</span>`;
    } else {
      cls += ' blank';
    }
    if (ds === today) cls += ' today';
    const attr = inMonth ? ` data-act="mday" data-date="${ds}"` : '';
    html += `<div class="${cls}"${attr}>${inner}</div>`;
  }
  return html + '</div></div>';
}

function monthCalCard() {
  const st = calcStats();
  const endDate = cycleEnd();
  const months = calMonths();
  if (!months.length) return '';
  return `<div class="card">
    <div class="card-head">
      <h3>补课概况</h3>
      <span class="muted">${
        isHistoryPeriod()
          ? `本期已结束 · 未补 ${hs(calcStats().left)} · 结束 ${fmtMD(endDate)}`
          : `还剩 ${leftDays()} 天 · 未补 ${hs(calcStats().left)} · 预计上到 ${fmtMD(endDate)}`
      }</span>
    </div>
    <div class="mcal-wrap">${months.map(monthCalHTML).join('')}</div>
    <div class="mcal-legend">
      <span><i class="lg done"></i>已补</span>
      <span><i class="lg leave"></i>请假</span>
      <span><i class="lg pending"></i>待补 / 即将补</span>
      <span><i class="lg study"></i>周一自习</span>
    </div>
  </div>`;
}

/* ------------------------------ 课表 ------------------------------ */

/** 点日历格子：看这一天的安排 + 整体进度 + 当天评语 */
function openDayInfo(ds) {
  const ls = lessonsOn(ds);
  const st = calcStats();
  const endDate = cycleEnd();
  const pay = S.data.active_payment;
  const inCycle = pay && endDate && ds >= startOf(pay) && ds <= endDate;
  // 剩余课时 = 总课时 − 从缴费日到这一天已经补掉的课时（自习不计、请假那天不算）
  const totalMin = Math.round((pay ? pay.total_hours : 0) * 60);
  // 点的是还没上的课：算的是"这段时间之前"还剩多少；点的是已上的课：算上这节课
  const usedMin = lessons()
    .filter((l) => (l.date < ds || (l.date === ds && l.status === 'done')) && l.status !== 'leave' && countIt(l))
    .reduce((a, l) => a + (l.actual_minutes || l.planned_minutes), 0);
  const leftMin = Math.max(0, totalMin - usedMin);
  const statusTag = (l) => {
    if (l.status === 'done') return '<span class="tag done">已上完</span>';
    if (l.status === 'leave') return '<span class="tag leave">请假</span>';
    return `<span class="tag pending">${isStudy(l) ? '待自习' : '待上课'}</span>`;
  };

  let dayBlock;
  if (ls.length) {
    dayBlock = ls
      .map((l) => {
        const min = l.status === 'done' && l.actual_minutes ? l.actual_minutes : l.planned_minutes;
        const extra = [
          isStudy(l) ? '<span class="tag study">自习</span>' : '',
          isStudy(l) && !countIt(l) ? '<span class="tag ghost">不计课时</span>' : '',
          l.is_makeup ? '<span class="tag makeup">补课</span>' : '',
        ].join('');
        return `<div class="di-item">
            <div class="di-k">当天补课时间</div>
            <div class="di-v">${slotLabel(l.slot)} · ${hm(min)}${statusTag(l)}${extra}</div>
          </div>`;
      })
      .join('');
  } else {
    dayBlock = `<div class="di-item">
        <div class="di-k">当天补课时间</div>
        <div class="di-v muted">${inCycle ? '这天没有排课' : '这天不在本期排课范围内'}</div>
      </div>`;
  }

  // 老师评语：自动带出这一天的评语（一天多节时按顺序拼起来）
  const comments = ls.filter((l) => l.comment && l.comment.trim());
  const commentBlock = `<div class="di-item">
      <div class="di-k">老师评语</div>
      ${
        comments.length
          ? comments.map((l) => `<div class="di-comment">${esc(l.comment)}</div>`).join('')
          : '<div class="di-none">老师当天还没写评语</div>'
      }
    </div>`;

  openModal({
    title: `${fmtMD(ds)} ${wd(ds)}`,
    body: `<div class="di">
      ${dayBlock}
      ${commentBlock}
      <div class="di-item">
        <div class="di-k">剩余课时</div>
        <div class="di-v">${hm(leftMin)}<span class="di-note">本期 ${pay ? pay.total_hours : 0} 小时 · 到这天已补 ${hs(usedMin)}</span></div>
      </div>
      <div class="di-item">
        <div class="di-k">预计上到</div>
        <div class="di-v">${endDate ? fmtMD(endDate) : '—'}<span class="di-note">（${fmtMD(pay ? startOf(pay) : ds)} 起 · 本期共 ${pay ? pay.total_hours : 0} 小时）</span></div>
      </div>
    </div>`,
    footer: `<button class="btn" data-act="modal-close">关闭</button>${
      isAdmin() && ls.length ? `<button class="btn primary" data-act="lesson" data-id="${ls[0].id}">打开这节课</button>` : ''
    }${
      isAdmin() && !ls.length && inCycle ? `<button class="btn primary" data-act="add-lesson-day" data-date="${ds}">＋ 在这天加一节课</button>` : ''
    }`,
  });
}

function renderSchedule() {
  if (!S.data.active_payment) return `<div class="card"><div class="empty">还没有课表，请先登记缴费</div></div>`;
  return `
    <div class="toolbar">
      <div class="month-nav">
        <button class="icon-btn" data-act="month" data-delta="-1">‹</button>
        <div class="label">${monthLabel()}</div>
        <button class="icon-btn" data-act="month" data-delta="1">›</button>
        <button class="btn sm ghost" data-act="today">今天</button>
      </div>
      <div class="seg">
        <button class="${S.view === 'calendar' ? 'on' : ''}" data-act="view" data-view="calendar">日历</button>
        <button class="${S.view === 'list' ? 'on' : ''}" data-act="view" data-view="list">列表</button>
      </div>
    </div>
    ${S.view === 'calendar' ? calendarHTML() : listHTML()}`;
}

function monthLabel() {
  const [y, m] = S.month.split('-').map(Number);
  return `${y} 年 ${m} 月`;
}

function calendarHTML() {
  const [y, m] = S.month.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const dim = daysInMonth(y, m);
  const cells = Math.ceil((startOffset + dim) / 7) * 7;
  const today = S.data.today || todayStr();

  let html = '<div class="legend">' +
    '<span><i class="dot pending"></i>待上课</span>' +
    '<span><i class="dot done"></i>已完成</span>' +
    '<span><i class="dot leave"></i>请假</span>' +
    '<span><i class="dot makeup"></i>补课</span></div><div class="cal">';

  ['一', '二', '三', '四', '五', '六', '日'].forEach((d, i) => {
    html += `<div class="dow ${i >= 5 ? 'we' : ''}">${d}</div>`;
  });

  for (let i = 0; i < cells; i++) {
    const dayNum = i - startOffset + 1;
    const inMonth = dayNum >= 1 && dayNum <= dim;
    const d = new Date(y, m - 1, dayNum);
    const ds = dateStr(d);
    const col = i % 7;
    const cls = [
      inMonth ? '' : 'dim',
      ds === today ? 'today' : '',
      inMonth && col === 0 ? 'monday' : '',
    ].join(' ');
    const ls = inMonth ? lessonsOn(ds) : [];
    let chips = '';
    ls.forEach((l) => {
      const mark = l.status === 'done' ? '<span class="s-mark">✓</span>'
        : l.status === 'leave' ? '<span class="s-mark">假</span>' : '';
      chips += `<button class="chip ${l.status} ${isStudy(l) ? 'study' : ''}" data-act="lesson" data-id="${l.id}">
        <span class="s-full">${isStudy(l) ? '自习' : slotLabel(l.slot)}</span><span class="s-min">${isStudy(l) ? '自习' : slotShort(l.slot)}</span>${hs(
          l.status === 'done' && l.actual_minutes ? l.actual_minutes : l.planned_minutes
        )}${mark}${l.is_makeup ? '<i class="mk">补</i>' : ''}
      </button>`;
    });
    if (inMonth && !ls.length && col === 0) {
      const pay = S.data.active_payment;
      chips = pay && ds < startOf(pay) ? '' : '<div class="rest-label">自习</div>';
    }
    html += `<div class="cell ${cls}" data-act="day" data-date="${ds}">
      <div class="dnum">${inMonth ? d.getDate() : ''}</div>${chips}
    </div>`;
  }
  return html + '</div>';
}

function listHTML() {
  const all = lessons();
  if (!all.length) return `<div class="card"><div class="empty">这个周期还没有排课</div></div>`;

  const filter = S.filter || 'all';
  const ls = filter === 'all' ? all : all.filter((l) => l.status === filter);
  const st = calcStats();

  const groups = {};
  ls.forEach((l) => { (groups[l.date] = groups[l.date] || []).push(l); });
  const dates = Object.keys(groups).sort();

  const seg = [['all', '全部'], ['pending', '待上'], ['done', '已完成'], ['leave', '请假']]
    .map(([k, label]) => `<button class="${filter === k ? 'on' : ''}" data-act="filter" data-filter="${k}">${label}</button>`)
    .join('');

  let body = dates
    .map((date) => `<div class="lg">
        <div class="lg-head"><b>${fmtMD(date)}</b><span>${wd(date)}</span>${
          date === S.data.today ? '<span class="tag today">今天</span>' : ''
        }</div>
        ${groups[date].map(lessonRowHTML).join('')}
      </div>`)
    .join('');
  if (!dates.length) body = '<div class="empty">没有符合条件的课程</div>';

  return `<div class="card list-card">
    <div class="list-bar">
      <div class="lb-nums">
        <span><em>已补</em> <b style="color:var(--done)">${hs(st.done)}</b></span>
        <span><em>未补</em> <b style="color:var(--primary)">${hs(st.left)}</b></span>
        <span><em>请假</em> <b style="color:var(--leave)">${st.leaveCount} 次</b></span>
      </div>
      <div class="seg">${seg}</div>
    </div>
    ${body}
  </div>`;
}

function lessonRowHTML(l) {
  const min = l.status === 'done' && l.actual_minutes ? l.actual_minutes : l.planned_minutes;
  const tags = [
    isStudy(l) ? '<span class="tag study">自习</span>' : '',
    isStudy(l) && !countIt(l) ? '<span class="tag ghost">不计课时</span>' : '',
    l.is_makeup ? '<span class="tag makeup">补课</span>' : '',
    l.manual ? '<span class="tag manual">手动</span>' : '',
  ].join('');
  return `<div class="lesson-row">
    <div class="lr-main" data-act="lesson" data-id="${l.id}" style="cursor:pointer">
      <div class="lr-title">${slotLabel(l.slot)} · ${hm(min)} ${tags}</div>
      ${l.comment ? `<div class="lr-sub">${esc(l.comment)}</div>` : ''}
    </div>
    <div class="lr-right">
      <span class="pill ${l.status}">${statusText(l.status)}</span>
      ${isAdmin() && l.status === 'pending' ? `<button class="btn sm primary" data-act="confirm" data-id="${l.id}">${isStudy(l) && !countIt(l) ? '确认自习' : '确认'}</button>` : ''}
      ${isAdmin() && l.status === 'pending' && isStudy(l) && !countIt(l) ? `<button class="btn sm" data-act="cancel-study" data-id="${l.id}">取消自习</button>` : ''}
      ${isAdmin() && l.status === 'pending' ? `<button class="btn sm" data-act="leave" data-id="${l.id}">请假</button>` : ''}
    </div>
  </div>`;
}

/* ------------------------------ 成绩 ------------------------------ */

const SUBJECTS = [
  ['chinese', '语文', '#2563eb'],
  ['math', '数学', '#0f9d58'],
  ['english', '英语', '#d97706'],
];

function examList() {
  return S.data.exams || []; // 已按日期倒序
}

function scoreOf(e, k) {
  const v = e[k];
  return v === null || v === undefined || v === '' ? null : Number(v);
}

const numText = (v) => (Number.isInteger(Number(v)) ? String(Number(v)) : String(Number(v)));

/** 某一科的分数序列（时间正序，只留有分数的） */
function seriesOf(key) {
  return examList()
    .slice()
    .reverse()
    .map((e) => ({ d: e.exam_date, v: scoreOf(e, key) }))
    .filter((x) => x.v !== null);
}

/** 跟同科上一次比：返回 null（没有上一次）或差值 */
function diffWithPrev(exam, key) {
  const list = examList();
  const idx = list.findIndex((x) => x.id === exam.id);
  if (idx < 0) return null;
  for (let i = idx + 1; i < list.length; i += 1) {
    const v = scoreOf(list[i], key);
    if (v !== null) return scoreOf(exam, key) - v;
  }
  return null;
}

function diffTag(d) {
  if (d === null) return '';
  if (d > 0) return `<i class="sc-diff up">↑${numText(d)}</i>`;
  if (d < 0) return `<i class="sc-diff down">↓${numText(-d)}</i>`;
  return '<i class="sc-diff flat">—</i>';
}

/** 三科趋势小卡：只显示有分数的科目 */
function trendCards() {
  const cards = SUBJECTS.map(([k, label, color]) => {
    const s = seriesOf(k);
    if (!s.length) return '';
    const last = s[s.length - 1];
    const prev = s.length > 1 ? s[s.length - 2].v : null;
    const d = prev === null ? null : last.v - prev;
    const tag = prev === null ? '<i class="sc-diff flat">首次</i>' : diffTag(d);
    return `<div class="sc-trend" style="--c:${color}">
      <div class="sc-subj">${label}</div>
      <div class="sc-score">${numText(last.v)}${tag}</div>
      <div class="sc-when">${fmtMD(last.d)}</div>
    </div>`;
  }).join('');
  return cards ? `<div class="sc-trends">${cards}</div>` : '';
}

/** 折线图：一个图里画有数据的科目，横轴按考试日期 */
function scoreChart() {
  const dates = Array.from(new Set(examList().map((e) => e.exam_date))).sort();
  const lines = SUBJECTS.map(([k, label, color]) => ({ label, color, pts: seriesOf(k) })).filter(
    (l) => l.pts.length >= 1
  );
  if (dates.length < 2 || !lines.length) return '';
  const all = lines.flatMap((l) => l.pts.map((p) => p.v));
  let min = Math.min(...all);
  let max = Math.max(...all);
  const span = Math.max(4, max - min);
  min = Math.max(0, Math.floor(min - span * 0.25));
  max = Math.ceil(max + span * 0.25);
  const W = 340;
  const H = 150;
  const PL = 28;
  const PR = 12;
  const PT = 12;
  const PB = 20;
  const x = (d) => PL + ((W - PL - PR) * dates.indexOf(d)) / Math.max(1, dates.length - 1);
  const y = (v) => H - PB - ((H - PB - PT) * (v - min)) / Math.max(1, max - min);

  const grid = [0, 0.5, 1]
    .map((t) => {
      const v = min + (max - min) * (1 - t);
      const yy = PT + (H - PB - PT) * t;
      return `<line x1="${PL}" y1="${yy}" x2="${W - PR}" y2="${yy}" stroke="#eef1f7" stroke-width="1" />
        <text x="${PL - 6}" y="${yy + 3.5}" text-anchor="end" font-size="9" fill="#98a4b6">${Math.round(v)}</text>`;
    })
    .join('');

  const paths = lines
    .map((l) => {
      const pts = l.pts.map((p) => `${x(p.d).toFixed(1)},${y(p.v).toFixed(1)}`);
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p}`).join(' ');
      const dots = l.pts
        .map((p) => `<circle cx="${x(p.d).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="2.6" fill="#fff" stroke="${l.color}" stroke-width="2" />`)
        .join('');
      const line = l.pts.length >= 2
        ? `<path d="${d}" fill="none" stroke="${l.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`
        : '';
      return line + dots;
    })
    .join('');

  const xLabels = [dates[0], dates[dates.length - 1]]
    .map((d, i) => `<text x="${x(d).toFixed(1)}" y="${H - 6}" text-anchor="${i ? 'end' : 'start'}" font-size="9" fill="#98a4b6">${d.slice(5).replace('-', '/')}</text>`)
    .join('');

  return `<div class="card sc-card">
    <div class="card-head"><h3>分数变化</h3><span class="muted">${dates.length} 次考试</span></div>
    <svg class="sc-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="月考分数折线图">${grid}${paths}${xLabels}</svg>
    <div class="sc-legend">${lines.map((l) => `<span><i style="background:${l.color}"></i>${l.label}</span>`).join('')}</div>
  </div>`;
}

function renderScores() {
  const list = examList();
  const head = `<div class="toolbar">
      <h2 style="margin:0">成绩</h2>
      ${isAdmin() ? '<button class="btn primary sm" data-act="exam-new">＋ 录入月考</button>' : ''}
    </div>`;

  if (!list.length) {
    return `${head}
    <div class="card"><div class="empty">
      还没有录入月考成绩<br /><br />
      ${isAdmin() ? '<button class="btn primary" data-act="exam-new">＋ 录入第一次月考</button>' : '等家长录入后就能看到'}
    </div></div>`;
  }

  const rows = list
    .map((e) => {
      const scores = SUBJECTS.map(([k, label, color]) => {
        const v = scoreOf(e, k);
        if (v === null) return '';
        return `<span class="es" style="--c:${color}"><b>${label}</b>${numText(v)}${diffTag(diffWithPrev(e, k))}</span>`;
      }).join('');
      return `<div class="exam-row">
        <div class="exam-main">
          <div class="exam-title">${esc(e.name || '月考')}
            <span class="exam-meta">${fmtMD(e.exam_date)}${e.grade ? ' · ' + esc(e.grade) : ''}</span>
          </div>
          <div class="exam-scores">${scores}</div>
          ${e.note ? `<div class="exam-note">${esc(e.note)}</div>` : ''}
        </div>
        ${isAdmin() ? `<div class="lr-right">
          <button class="btn sm" data-act="exam-edit" data-id="${e.id}">修改</button>
          <button class="btn sm danger" data-act="exam-del" data-id="${e.id}">删除</button>
        </div>` : ''}
      </div>`;
    })
    .join('');

  return `${head}
    ${trendCards()}
    ${scoreChart()}
    <div class="card">${rows}</div>
    <div class="hint" style="margin-top:10px">
      分数按你填的原始分显示，不换算百分比。哪一科现在没补，留空就行，以后考了再填。
    </div>`;
}

function openExam(id) {
  const e = id ? examList().find((x) => x.id === id) : null;
  const stu = currentStudent() || {};
  const today = S.data.today || todayStr();
  const defGrade = (e && e.grade) || stu.grade || '四年级上学期';
  const defName = e ? e.name : `${Number(today.slice(5, 7))}月月考`;
  const val = (k) => {
    if (!e) return '';
    const v = scoreOf(e, k);
    return v === null ? '' : numText(v);
  };
  openModal({
    title: e ? '修改月考成绩' : '录入月考成绩',
    body: `
      <div class="field"><label>考试名称</label>
        <input type="text" id="e-name" value="${esc(defName)}" placeholder="例如 12月月考" /></div>
      <div class="field"><label>考试日期</label>
        <input type="date" id="e-date" value="${e ? e.exam_date : today}" /></div>
      <div class="field"><label>当时的年级</label>
        <select id="e-grade">${gradeOptions(defGrade)}</select></div>
      <div class="field"><label>分数（哪科没考就留空）</label>
        <div class="es-inputs">
          <label><span>语文</span><input type="number" id="e-chinese" step="0.5" inputmode="decimal" value="${val('chinese')}" placeholder="—" /></label>
          <label><span>数学</span><input type="number" id="e-math" step="0.5" inputmode="decimal" value="${val('math')}" placeholder="—" /></label>
          <label><span>英语</span><input type="number" id="e-english" step="0.5" inputmode="decimal" value="${val('english')}" placeholder="—" /></label>
        </div>
      </div>
      <div class="field"><label>备注（可选）</label>
        <input type="text" id="e-note" value="${esc((e && e.note) || '')}" placeholder="例如 这次数学偏难" /></div>`,
    footer: `<button class="btn" data-act="modal-close">取消</button><button class="btn primary" id="e-save">保存</button>`,
  });
  $('#e-save').onclick = async () => {
    const body = {
      name: $('#e-name').value.trim() || '月考',
      exam_date: $('#e-date').value,
      grade: $('#e-grade').value,
      chinese: $('#e-chinese').value,
      math: $('#e-math').value,
      english: $('#e-english').value,
      note: $('#e-note').value.trim(),
    };
    if (!body.exam_date) return toast('请选择考试日期', 'err');
    if (!body.chinese && !body.math && !body.english) return toast('至少填一科分数', 'err');
    try {
      if (e) await req('/exams/' + e.id, { method: 'PATCH', body });
      else await req('/exams', { method: 'POST', body });
      closeModal();
      toast(e ? '成绩已更新' : '成绩已录入');
      await reload();
    } catch (err) { toast(err.message, 'err'); }
  };
}

/* ------------------------------ 缴费 ------------------------------ */

function renderPayments() {
  const ps = S.data.payments || [];
  const sums = S.data.payment_stats || [];
  const sumOf = (id) => sums.find((s) => s.payment_id === id) || {};
  const totalAmount = ps.reduce((a, p) => a + (Number(p.amount) || 0), 0);
  let rows = '';
  ps.forEach((p) => {
    const s = sumOf(p.id);
    rows += `<div class="pay-row">
      <div class="pay-main">
        <div class="pay-amount">¥ ${Number(p.amount).toLocaleString('zh-CN')}${
          p.student_name
            ? `<span class="pay-stu">${esc(p.student_name)}${p.student_grade ? ' · ' + esc(p.student_grade) : ''}</span>`
            : ''
        }</div>
        <div class="pay-sub">缴费日期 ${fmtMD(p.paid_at)} ${wd(p.paid_at)} · 开始补课 ${fmtMD(startOf(p))} ${wd(startOf(p))} · ${p.total_hours} 小时${
          s.min_d ? ` · ${fmtMD(s.min_d)}–${fmtMD(s.max_d)}` : ''
        }</div>
        <div class="pay-sub" style="margin-top:2px">
          已补 <b style="color:var(--done)">${hs(s.done_min || 0)}</b>
          · 未补 <b style="color:var(--primary)">${hs(Math.max(0, p.total_hours * 60 - (s.done_min || 0)))}</b>
          · 请假 ${s.leaves || 0} 次
          · 周一自习${p.study_counts ? '计入' : '不计入'}课时
          ${p.note ? ' · ' + esc(p.note) : ''}
        </div>
      </div>
      <div class="lr-right">
        ${p.id === (S.data.active_payment && S.data.active_payment.id) ? '<span class="pill pending">当前周期</span>' : ''}
        ${isAdmin() ? `<button class="btn sm danger" data-act="del-pay" data-id="${p.id}">删除</button>` : ''}
      </div>
    </div>`;
  });

  return `
    <div class="toolbar">
      <div class="toolbar-l">
        <h2 style="margin:0">缴费记录</h2>
        ${
          ps.length
            ? `<span class="pay-total">总金额 <b>¥ ${totalAmount.toLocaleString('zh-CN')}</b></span>`
            : ''
        }
      </div>
      ${isAdmin() ? '<button class="btn primary sm" data-act="add-pay">＋ 登记缴费</button>' : ''}
    </div>
    <div class="card">${rows || '<div class="empty">还没有缴费记录</div>'}</div>
    <div class="card">
      <div class="card-head"><h3>排课规则</h3></div>
      <div class="hint">
        登记缴费后，系统从<b>开始补课日期</b>开始自动排课（缴费日期和开始补课日期可以不是同一天）：<br />
        · <b>周一：自习</b>（默认晚上 1 小时，可改上午 / 中午 / 晚上；默认不计入课时）<br />
        · 周二～周五：每天 <b>1 小时</b>，默认<b>晚上</b>（可改上午 / 中午，也可以改成 2 小时）<br />
        · 周六、周日：每天 <b>2 小时</b>，默认<b>上午</b>（可改下午 / 晚上，也可以改成 1 小时）<br />
        · 每周 8 小时（自习不计入时），四周合计 <b>32 小时</b><br />
        · 请假只标记当天、<b>不扣课时</b>；剩下的课自动往后排，周期往后延长（不会单独跳到下个周末补）。
      </div>
    </div>`;
}

/* ------------------------------ 评语 ------------------------------ */

function renderComments() {
  const day = S.cmtDate || '';
  const all = S.data.comments || [];
  const dayCount = day ? all.filter((c) => c.date === day).length : 0;
  return `
    <div class="toolbar"><h2 style="margin:0">老师评语</h2>
      <span class="muted">${day ? `这天 ${dayCount} 条` : `共 ${all.length} 条`}</span></div>
    <div class="cmt-bar">
      ${day ? '' : '<span class="cmt-label">看哪天</span>'}
      <input type="date" data-role="cmt-date" value="${day}" aria-label="选哪天看评语" />
      ${day ? '<button class="btn sm" data-act="cmt-clear">看全部</button>' : ''}
      ${day ? `<span class="muted">${fmtMD(day)} ${wd(day)}</span>` : ''}
    </div>
    ${
      day
        ? ''
        : `<div class="search-bar">
      <input type="text" data-role="comment-search" placeholder="搜索评语内容或日期，例如 12月 或 注意力" />
    </div>`
    }
    <div id="comment-list">${commentListHTML()}</div>`;
}

function commentListHTML() {
  const day = S.cmtDate || '';
  const q = day ? '' : S.query.trim();
  const list = (S.data.comments || []).filter((c) => {
    if (day) return c.date === day;
    return !q || (c.comment || '').includes(q) || (c.date || '').includes(q) || fmtMD(c.date).includes(q);
  });
  if (!list.length) {
    const msg = day
      ? `${fmtMD(day)} ${wd(day)} 没有评语`
      : q
      ? '没有找到相关评语'
      : '还没有评语，上完课后在课表里粘贴保存';
    return `<div class="card"><div class="empty">${msg}</div></div>`;
  }
  return list
    .map((c) => {
      const open = !!day || S.cmtOpen.has(c.id); // 选了某一天就直接展开
      return `<div class="comment-card ${open ? 'open' : ''}">
      <div class="comment-top">
        <b>${fmtMD(c.date)}</b><span class="muted">${wd(c.date)} · ${slotLabel(c.slot)} · ${hm(
        c.actual_minutes || c.planned_minutes
      )}</span>
        <span class="cmt-actions">
          ${isAdmin() ? `<button class="btn sm ghost" data-act="lesson" data-id="${c.id}">编辑</button>` : ''}
          ${
            day
              ? ''
              : `<button class="btn sm ghost" data-act="cmt-toggle" data-id="${c.id}">${open ? '收起' : '展开'}</button>`
          }
        </span>
      </div>
      ${open ? `<div class="comment-text">${esc(c.comment)}</div>` : ''}
    </div>`;
    })
    .join('');
}

function refreshComments() {
  const box = el('comment-list');
  if (box) box.innerHTML = commentListHTML();
}

/* ------------------------------ 设置 ------------------------------ */

function renderSettings() {
  if (!isAdmin()) return `<div class="card"><div class="empty">没有权限</div></div>`;
  const shares = S.data.shares || [];
  const users = S.data.users || [];
  const me = S.data.me;

  const shareRows = shares.length
    ? shares.map((s) => `<div class="pay-row">
        <div class="pay-main">
          <div style="font-weight:600">${esc(s.label)}</div>
          <div class="pay-sub">${s.revoked ? '已停用' : '使用中'}${
            s.last_seen ? ' · 最近访问 ' + s.last_seen.slice(0, 10) : ' · 还没被访问过'
          }</div>
        </div>
        <div class="lr-right">
          ${s.revoked ? '' : `<button class="btn sm" data-act="share-copy" data-token="${s.token}">复制链接</button>
          <button class="btn sm danger" data-act="share-del" data-token="${s.token}">停用</button>`}
        </div>
      </div>`).join('')
    : '<div class="empty" style="padding:20px">还没有分享链接</div>';

  const userRows = users.map((u) => `<div class="pay-row">
      <div class="pay-main">
        <div style="font-weight:600">${esc(u.name)} <span class="muted">@${esc(u.username)}</span></div>
        <div class="pay-sub">${u.role === 'admin' ? '管理员（可读写）' : '只读账号'}</div>
      </div>
      <div class="lr-right">
        <button class="btn sm" data-act="user-pwd" data-id="${u.id}" data-name="${esc(u.name)}">改密码</button>
        ${u.id !== me.id ? `<button class="btn sm danger" data-act="user-del" data-id="${u.id}" data-name="${esc(u.name)}">删除</button>` : ''}
      </div>
    </div>`).join('');

  return `
    <div class="card">
      <div class="card-head"><h3>分享给老师（只读）</h3>
        <button class="btn primary sm" data-act="share-new">生成链接</button></div>
      <div class="hint" style="margin-bottom:8px">把链接发给老师，老师不用登录就能看到每天的课表和评语，但改不了任何东西。</div>
      ${shareRows}
    </div>

    <div class="card">
      <div class="card-head"><h3>账号管理</h3>
        <button class="btn primary sm" data-act="user-add">＋ 添加账号</button></div>
      <div class="hint" style="margin-bottom:8px">管理员可以增删改；其他账号只能看，不能改、不能删。</div>
      ${userRows}
    </div>

    <div class="card">
      <div class="card-head"><h3>修改我的密码</h3></div>
      <div style="max-width:340px">
        <div class="field"><label>原密码</label><input type="password" id="pw-old" autocomplete="current-password" /></div>
        <div class="field"><label>新密码（至少 6 位）</label><input type="password" id="pw-new" autocomplete="new-password" /></div>
        <button class="btn primary" data-act="pwd-self">保存新密码</button>
      </div>
    </div>`;
}

/* ------------------------------ 弹窗 ------------------------------ */

let modalOnClose = null;

function openModal({ title, body, footer }) {
  modalOnClose = null;
  el('modal-root').innerHTML = `<div class="mask" data-act="mask">
    <div class="modal">
      <div class="modal-head"><h3>${title}</h3><button class="icon-btn" data-act="modal-close">✕</button></div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot">${footer}</div>
    </div>
  </div>`;
}

function closeModal() {
  el('modal-root').innerHTML = '';
  const f = modalOnClose;
  modalOnClose = null;
  if (f) f();
}

function confirmDialog({ title = '请确认', message = '', ok = '确定', danger = false }) {
  return new Promise((resolve) => {
    openModal({
      title,
      body: `<div style="font-size:14.5px;line-height:1.75">${message}</div>`,
      footer: `<button class="btn" data-act="modal-close">取消</button>
               <button class="btn ${danger ? 'danger' : 'primary'}" id="cf-ok">${ok}</button>`,
    });
    modalOnClose = () => resolve(false);
    $('#cf-ok').onclick = () => { modalOnClose = null; closeModal(); resolve(true); };
  });
}

/** 确认自习：一键完成，不弹表单 */
async function confirmStudy(id) {
  const l = lessonById(id);
  if (!l) return;
  const ok = await confirmDialog({
    title: '确认自习',
    message: `${fmtMD(l.date)} ${wd(l.date)} 的自习完成了吗？<br /><span class="muted">自习默认不计课时，只记录已完成。要是这节课其实上了正课，请点「取消自习」。</span>`,
    ok: '确认自习',
  });
  if (!ok) return;
  try {
    await req(`/lessons/${id}`, { method: 'PATCH', body: { status: 'done' } });
    toast('已确认自习');
    await reload();
  } catch (e) { toast(e.message, 'err'); }
}

/* -------- 课程详情 / 编辑 -------- */

function openLesson(id, presetStatus, opts = {}) {
  const l = lessonById(id);
  if (!l) return;
  const admin = isAdmin() && !historyLocked(); // 历史期默认只读，HISTORY_READONLY=false 时可补齐旧数据
  const cancelStudy = !!opts.cancelStudy;
  const initStatus = presetStatus || (l.status === 'done' && isStudy(l) && !countIt(l) ? 'study' : l.status);
  const min = l.actual_minutes || l.planned_minutes;
  const today = S.data.today || todayStr();

  // 取消自习：按正课的表单来（时段 / 时长 / 状态 / 评语全都能填），保存后计课时
  const study = isStudy(l) && !cancelStudy;
  const hours = Math.max(1, Math.round(min / 60));
  const body = `
    ${cancelStudy ? '<div class="hint warn">这里取消了自习：选好时段和时长，保存后这一节就按正课补课扣课时。</div>' : ''}
    <div class="field"><label>上课日期</label>
      <input type="date" id="m-date" value="${l.date}" ${admin ? '' : 'disabled'} /></div>
    <div class="field"><label>时段</label>
      <div class="seg" id="m-slot">
        ${slotsOf(l.date).map((v) => `<button data-v="${v}" class="${l.slot === v ? 'on' : ''}">${SLOT_LABEL[v]}</button>`).join('')}
      </div>
      ${admin ? '' : '<span class="muted" style="margin-left:8px">只读</span>'}
      ${study ? '<div class="hint" id="m-slot-hint"></div>' : ''}
    </div>
    <div class="field"><label>${study ? '自习时长' : '上课时长'}</label>
      <div class="quick" id="m-quick">
        ${minutesOf(l.date).map((m) => `<button data-min="${m}" class="${hours * 60 === m ? 'on' : ''}">${m / 60} 小时</button>`).join('')}
      </div>
      <div class="inline"><input type="number" id="m-hour" min="1" max="6" step="1" value="${hours}" ${admin ? '' : 'disabled'} />
        <span class="muted">小时（只有 1 小时 / 2 小时两档）</span></div>

    </div>
    <div class="field"><label>状态</label>
      <div class="seg" id="m-status">
        <button data-v="pending" class="${initStatus === 'pending' ? 'on' : ''}">${study ? '待自习' : '待上课'}</button>
        <button data-v="done" class="${initStatus === 'done' ? 'on' : ''}">${study ? '自习完成' : '已上完'}</button>
        <button data-v="leave" class="${initStatus === 'leave' ? 'on' : ''}">请假</button>
        <button data-v="study" class="${initStatus === 'study' ? 'on' : ''}">自习</button>
      </div>
      <div class="hint hidden" id="m-study-hint">这一节记为自习：不扣课时，只记录时长和评语。</div>
    </div>
    <div class="field"><label>老师评语（可直接粘贴）</label>
      <textarea id="m-comment" rows="5" placeholder="粘贴老师今天写的评语…" ${admin ? '' : 'readonly'}>${esc(l.comment || '')}</textarea>
    </div>
    ${l.is_makeup ? '<div class="hint">这节课是以前请假顺延出来的补课。</div>' : ''}

    <div class="hint warn hidden" id="m-leave-hint">保存后这节课记为请假，不扣课时；剩下的课会往后排，周期往后延长。</div>
    ${admin ? '' : '<div class="hint">你是只读身份，只能查看。</div>'}`;

  const footer = admin
    ? `<button class="btn danger" id="m-del">删除</button>
       <button class="btn" data-act="modal-close">取消</button>
       <button class="btn primary" id="m-save">保存</button>`
    : `<button class="btn primary" data-act="modal-close">关闭</button>`;

  openModal({
    title: cancelStudy
      ? `${fmtMD(l.date)} ${wd(l.date)} · 取消自习`
      : `${fmtMD(l.date)} ${wd(l.date)} · ${study ? '自习 · ' : ''}${slotLabel(l.slot)}`,
    body,
    footer,
  });
  if (!admin) return;

  let curSlot = l.slot;
  let curStatus = initStatus;

  const updSlotHint = () => {
    const h = $('#m-slot-hint');
    if (!h) return;
    const evening = curSlot === 'EVE';
    h.classList.toggle('warn', !evening);
    h.textContent = evening
      ? '周一晚上＝自习，默认不计入课时，只记录有没有自习和评语。'
      : '改成上午 / 中午＝白天来上课，这一节按补课计算，扣掉相应课时。';
  };
  updSlotHint();

  $$('#m-slot button').forEach((b) => {
    b.onclick = () => {
      curSlot = b.dataset.v;
      $$('#m-slot button').forEach((x) => x.classList.toggle('on', x === b));
      updSlotHint();
    };
  });

  $$('#m-status button').forEach((b) => {
    b.onclick = () => {
      curStatus = b.dataset.v;
      $$('#m-status button').forEach((x) => x.classList.toggle('on', x === b));
      $('#m-leave-hint').classList.toggle('hidden', curStatus !== 'leave');
      $('#m-study-hint').classList.toggle('hidden', curStatus !== 'study');
    };
  });
  const syncQuick = () => {
    const v = Number($('#m-hour').value) * 60;
    $$('#m-quick button').forEach((x) => x.classList.toggle('on', Number(x.dataset.min) === v));
  };
  $$('#m-quick button').forEach((b) => {
    b.onclick = () => {
      $('#m-hour').value = Number(b.dataset.min) / 60;
      syncQuick();
    };
  });
  $('#m-hour').oninput = syncQuick;
  $('#m-leave-hint').classList.toggle('hidden', curStatus !== 'leave');
  const studyHint = $('#m-study-hint');
  if (studyHint) studyHint.classList.toggle('hidden', curStatus !== 'study');

  $('#m-save').onclick = async () => {
    const h = Number($('#m-hour').value);
    if (!(h > 0) || !Number.isInteger(h)) return toast('时长请填整小时，例如 1 或 2', 'err');
    const minutes = h * 60;
    const payload = {
      date: $('#m-date').value,
      slot: curSlot,
      planned_minutes: minutes,
      comment: $('#m-comment').value,
      status: curStatus,
    };
    if (curStatus === 'done') payload.actual_minutes = minutes;
    if (curStatus === 'study') {
      // 状态选「自习」：按自习记录，不扣课时
      payload.status = 'done';
      payload.actual_minutes = minutes;
      payload.study_mode = 1;
    } else if (cancelStudy || (isStudy(l) && !countIt(l))) {
      // 本来挂着自习，现在改成上课 / 请假：恢复成正课
      payload.study_mode = 0;
    }
    try {
      const r = await req(`/lessons/${l.id}`, { method: 'PATCH', body: payload });
      closeModal();
      toast(
        curStatus === 'leave'
          ? '已记录请假，剩下的课已往后排'
          : curStatus === 'study'
            ? `已记为自习 ${hm(minutes)}，不扣课时`
            : curStatus === 'done' ? `${cancelStudy ? '已转成补课并计课时' : '已确认' + (study ? '自习 ' : '上课 ')}${hm(minutes)}` : '已保存'
      );
      await reload();
    } catch (e) { toast(e.message, 'err'); }
  };

  $('#m-del').onclick = async () => {
    const ok = await confirmDialog({
      title: '删除这节课',
      message: `${fmtMD(l.date)} ${slotLabel(l.slot)} 这节课会被删掉，确定吗？`,
      ok: '删除', danger: true,
    });
    if (!ok) return;
    try {
      await req(`/lessons/${l.id}`, { method: 'DELETE' });
      closeModal();
      toast('已删除');
      await reload();
    } catch (e) { toast(e.message, 'err'); }
  };
}

/* -------- 某天（点日历空白格） -------- */

function openDay(date) {
  const ls = lessonsOn(date);
  if (!ls.length) {
    if (!isAdmin()) return;
    return openAddLesson(date);
  }
  const rows = ls.map((l) => `<div class="pay-row">
      <div class="pay-main">
        <div style="font-weight:600">${slotLabel(l.slot)} · ${hm(l.actual_minutes || l.planned_minutes)}
          ${l.is_makeup ? '<span class="tag makeup">补课</span>' : ''}</div>
        <div class="pay-sub">${l.comment ? esc(l.comment) : '暂无评语'}</div>
      </div>
      <div class="lr-right">
        <span class="pill ${l.status}">${statusText(l.status)}</span>
        <button class="btn sm" data-act="lesson" data-id="${l.id}">${isAdmin() ? '编辑' : '查看'}</button>
      </div>
    </div>`).join('');
  openModal({
    title: `${fmtMD(date)} ${wd(date)}`,
    body: rows + (isAdmin() ? `<div style="margin-top:10px"><button class="btn sm" id="m-add">＋ 再加一节课</button></div>` : ''),
    footer: `<button class="btn" data-act="modal-close">关闭</button>`,
  });
  if (isAdmin()) $('#m-add').onclick = () => openAddLesson(date);
}

function openAddLesson(date, paymentId) {
  openModal({
    title: '添加一节课',
    body: `
      <div class="field"><label>日期</label><input type="date" id="a-date" value="${date}" /></div>
      <div class="field"><label>时段</label>
        <div class="seg" id="a-slot"></div>
      </div>
      <div class="field"><label>时长</label>
        <div class="quick" id="a-quick"></div>
        <div class="inline"><input type="number" id="a-hour" min="1" max="6" step="1" /><span class="muted">小时（只有 1 小时 / 2 小时两档）</span></div>
      </div>
      <div class="hint">用于临时加课、调课。添加后这节课和正常课时一样计入课表。</div>`,
    footer: `<button class="btn" data-act="modal-close">取消</button><button class="btn primary" id="a-save">添加</button>`,
  });

  let slot = defaultSlotOf(date);

  // 日期一变，时段选项和默认时长跟着变（工作日 / 周末规则不同）
  function paint() {
    const d = $('#a-date').value || date;
    const opts = slotsOf(d);
    if (!opts.includes(slot)) slot = defaultSlotOf(d);
    $('#a-slot').innerHTML = opts
      .map((v) => `<button data-v="${v}" class="${slot === v ? 'on' : ''}">${SLOT_LABEL[v]}</button>`)
      .join('');
    $$('#a-slot button').forEach((b) => {
      b.onclick = () => {
        slot = b.dataset.v;
        $$('#a-slot button').forEach((x) => x.classList.toggle('on', x === b));
      };
    });
    const ms = minutesOf(d);
    $('#a-quick').innerHTML = ms
      .map((m) => `<button data-min="${m}" class="${m === ms[0] ? 'on' : ''}">${m / 60} 小时</button>`)
      .join('');
    $('#a-hour').value = ms[0] / 60;
    const sync = () => {
      const v = Number($('#a-hour').value) * 60;
      $$('#a-quick button').forEach((x) => x.classList.toggle('on', Number(x.dataset.min) === v));
    };
    $$('#a-quick button').forEach((b) => {
      b.onclick = () => { $('#a-hour').value = Number(b.dataset.min) / 60; sync(); };
    });
    $('#a-hour').oninput = sync;
  }
  paint();
  $('#a-date').onchange = paint;

  $('#a-save').onclick = async () => {
    const h = Number($('#a-hour').value);
    if (!(h > 0) || !Number.isInteger(h)) return toast('时长请填整小时，例如 1 或 2', 'err');
    try {
      await req('/lessons', {
        method: 'POST',
        body: {
          payment_id: paymentId || (S.data.active_payment && S.data.active_payment.id),
          date: $('#a-date').value,
          slot,
          planned_minutes: h * 60,
        },
      });
      closeModal();
      toast('已添加');
      await reload();
    } catch (e) { toast(e.message, 'err'); }
  };
}

/* -------- 缴费 -------- */

function openPayment() {
  const today = S.data.today || todayStr();
  const stu = currentStudent() || {};
  openModal({
    title: '登记缴费',
    body: `
      <div class="stu-box">
        <div class="stu-title">学生</div>
        <div class="field"><label>姓名</label>
          <input type="text" id="p-sname" value="${esc(stu.name || '')}" placeholder="例如 刘知恩" /></div>
        <div class="field"><label>性别</label>
          <div class="seg" id="p-sgender">
            <button data-v="女" class="${(stu.gender || '女') === '女' ? 'on' : ''}">女</button>
            <button data-v="男" class="${stu.gender === '男' ? 'on' : ''}">男</button>
          </div>
        </div>
        <div class="field"><label>年级</label>
          <select id="p-grade">${gradeOptions(stu.grade || '四年级上学期')}</select></div>
      </div>
      <div class="field"><label>缴费日期</label>
        <input type="date" id="p-date" value="${today}" /></div>
      <div class="field"><label>开始补课日期（从这天开始排课）</label>
        <input type="date" id="p-start" value="${today}" /></div>
      <div class="field"><label>缴费金额（元）</label>
        <input type="number" id="p-amount" min="0" step="1" placeholder="例如 2400" /></div>
      <div class="field"><label>本期总课时（小时）</label>
        <input type="number" id="p-hours" value="32" min="1" max="200" step="1" /></div>
      <div class="field"><label>周一自习</label>
        <div class="seg" id="p-study">
          <button data-v="0" class="on">不计入课时</button>
          <button data-v="1">计入课时</button>
        </div>
      </div>
      <div class="field"><label>备注（可不填）</label>
        <input type="text" id="p-note" placeholder="例如 12月补课费" /></div>
      <div class="hint">保存后从<b>开始补课日期</b>自动排课：周一自习（默认晚上），周二～周五每天 1 小时（默认晚上），周六日每天 2 小时（默认上午），四周共 32 小时。</div>`,
    footer: `<button class="btn" data-act="modal-close">取消</button><button class="btn primary" id="p-save">保存并排课</button>`,
  });
  // 缴费日期改了，开始补课日期如果还没单独动过，就跟着一起改
  let lastPaid = $('#p-date').value;
  $('#p-date').onchange = () => {
    if ($('#p-start').value === lastPaid) $('#p-start').value = $('#p-date').value;
    lastPaid = $('#p-date').value;
  };
  let studyCounts = 0;
  $$('#p-study button').forEach((b) => {
    b.onclick = () => {
      studyCounts = Number(b.dataset.v);
      $$('#p-study button').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  let gender = (stu.gender || '女') === '男' ? '男' : '女';
  $$('#p-sgender button').forEach((b) => {
    b.onclick = () => {
      gender = b.dataset.v;
      $$('#p-sgender button').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  $('#p-save').onclick = async () => {
    const sName = $('#p-sname').value.trim();
    if (!sName) return toast('请填写学生姓名', 'err');
    const body = {
      student_name: sName,
      student_gender: gender,
      student_grade: $('#p-grade').value,
      paid_at: $('#p-date').value,
      start_at: $('#p-start').value,
      amount: Number($('#p-amount').value || 0),
      total_hours: Number($('#p-hours').value || 32),
      study_counts: studyCounts,
      note: $('#p-note').value.trim(),
    };
    if (!body.paid_at) return toast('请选择缴费日期', 'err');
    if (!body.start_at) return toast('请选择开始补课日期', 'err');
    try {
      const r = await req('/payments', { method: 'POST', body });
      closeModal();
      toast(`已登记，自动排了 ${r.lessons} 节课（${fmtMD(r.start)} 到 ${fmtMD(r.end)}）`);
      await reload();
    } catch (e) { toast(e.message, 'err'); }
  };
}

/* -------- 账号 -------- */

function openAddUser() {
  openModal({
    title: '添加账号',
    body: `
      <div class="field"><label>姓名 / 备注</label><input type="text" id="u-name" placeholder="例如 王老师" /></div>
      <div class="field"><label>登录账号（字母或数字）</label><input type="text" id="u-username" placeholder="例如 teacher" /></div>
      <div class="field"><label>密码（至少 6 位）</label><input type="text" id="u-pass" placeholder="设置一个密码" /></div>
      <div class="field"><label>权限</label>
        <div class="seg" id="u-role">
          <button data-v="viewer" class="on">只读（只看）</button>
          <button data-v="admin">管理员（可改）</button>
        </div>
      </div>
      <div class="hint">只读账号不能修改、不能删除任何数据，适合给老师、家人查看。</div>`,
    footer: `<button class="btn" data-act="modal-close">取消</button><button class="btn primary" id="u-save">创建</button>`,
  });
  let role = 'viewer';
  $$('#u-role button').forEach((b) => {
    b.onclick = () => { role = b.dataset.v; $$('#u-role button').forEach((x) => x.classList.toggle('on', x === b)); };
  });
  $('#u-save').onclick = async () => {
    try {
      await req('/users', {
        method: 'POST',
        body: {
          name: $('#u-name').value.trim(),
          username: $('#u-username').value.trim(),
          password: $('#u-pass').value,
          role,
        },
      });
      closeModal();
      toast('账号已创建');
      await reload();
    } catch (e) { toast(e.message, 'err'); }
  };
}

function openUserPassword(id, name) {
  openModal({
    title: `修改「${esc(name)}」的密码`,
    body: `<div class="field"><label>新密码（至少 6 位）</label><input type="password" id="up-pass" /></div>
           <div class="hint">改完后这个账号需要重新登录。</div>`,
    footer: `<button class="btn" data-act="modal-close">取消</button><button class="btn primary" id="up-save">保存</button>`,
  });
  $('#up-save').onclick = async () => {
    try {
      await req(`/users/${id}/password`, { method: 'POST', body: { password: $('#up-pass').value } });
      closeModal();
      toast('密码已修改');
    } catch (e) { toast(e.message, 'err'); }
  };
}

function openShareNew() {
  openModal({
    title: '生成只读分享链接',
    body: `<div class="field"><label>给这个链接起个名字（可不填）</label>
             <input type="text" id="s-label" placeholder="例如：王老师" /></div>
           <div class="hint">生成后把链接发给老师，打开就能看课表和评语，无需登录，也改不了数据。</div>`,
    footer: `<button class="btn" data-act="modal-close">取消</button><button class="btn primary" id="s-save">生成</button>`,
  });
  $('#s-save').onclick = async () => {
    try {
      const r = await req('/shares', { method: 'POST', body: { label: $('#s-label').value.trim() } });
      closeModal();
      const link = `${location.origin}${location.pathname}?share=${r.token}`;
      await copyText(link);
      toast('链接已生成并复制，发给老师即可');
      await reload();
    } catch (e) { toast(e.message, 'err'); }
  };
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(ta);
    return ok;
  }
}

/* ------------------------------ 事件 ------------------------------ */

document.addEventListener('click', async (e) => {
  const target = e.target.closest('[data-act]');
  if (!target) return;
  const act = target.dataset.act;

  // 点遮罩空白处关闭
  if (act === 'mask') {
    if (e.target === target) closeModal();
    return;
  }
  if (act === 'modal-close') { closeModal(); return; }

  if (act === 'tab') {
    S.tab = target.dataset.tab;
    renderTabs(); renderView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }

  if (act === 'logout') {
    try { await req('/logout', { method: 'POST' }); } catch (_) {}
    localStorage.removeItem(STORE_TOKEN);
    S.token = '';
    S.data = null;
    showLogin();
    return;
  }

  if (act === 'month') {
    const [y, m] = S.month.split('-').map(Number);
    const d = new Date(y, m - 1 + Number(target.dataset.delta), 1);
    S.month = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    renderView();
    return;
  }
  if (act === 'today') {
    S.month = (S.data.today || todayStr()).slice(0, 7);
    renderView();
    return;
  }
  if (act === 'view') {
    S.view = target.dataset.view;
    localStorage.setItem(STORE_VIEW, S.view);
    renderView();
    return;
  }
  if (act === 'filter') {
    S.filter = target.dataset.filter;
    renderView();
    return;
  }
  if (act === 'period') {
    S.pid = Number(target.dataset.id);
    if (!S.pid) S.pid = null;
    await reload();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (act === 'lesson') { openLesson(target.dataset.id); return; }

  /* ---- 成绩 ---- */
  if (act === 'exam-new') { openExam(); return; }
  if (act === 'exam-edit') { openExam(Number(target.dataset.id)); return; }
  if (act === 'exam-del') {
    const ok = await confirmDialog({ title: '删除这次考试记录', message: '删除后这一天的三科分数都会一起删掉，确定吗？', okText: '删除' });
    if (!ok) return;
    try {
      await req('/exams/' + target.dataset.id, { method: 'DELETE' });
      toast('已删除');
      await reload();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }
  if (act === 'confirm') {
    const l = lessonById(target.dataset.id);
    if (l && isStudy(l) && !countIt(l)) { confirmStudy(target.dataset.id); return; }
    openLesson(target.dataset.id, 'done');
    return;
  }
  if (act === 'cancel-study') { openLesson(target.dataset.id, 'done', { cancelStudy: true }); return; }
  if (act === 'day') { openDay(target.dataset.date); return; }
  if (act === 'mday') { openDayInfo(target.dataset.date); return; }
  if (act === 'add-pay') { openPayment(); return; }
  if (act === 'add-lesson-day') { openAddLesson(target.dataset.date); return; }
  if (act === 'user-add') { openAddUser(); return; }
  if (act === 'share-new') { openShareNew(); return; }

  if (act === 'leave') {
    const l = lessonById(target.dataset.id);
    if (!l) return;
    const ok = await confirmDialog({
      title: '确认请假',
      message: `${fmtMD(l.date)} ${wd(l.date)} ${slotLabel(l.slot)}（${hm(l.planned_minutes)}）记为请假？<br /><br />
        这节课不扣课时，剩下的课会自动往后排。`,
      ok: '记请假',
    });
    if (!ok) return;
    try {
      const r = await req(`/lessons/${l.id}`, { method: 'PATCH', body: { status: 'leave' } });
      toast('已记录请假，剩下的课已往后排');
      await reload();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  if (act === 'del-pay') {
    const ok = await confirmDialog({
      title: '删除缴费记录',
      message: '这个周期的课表和评语会一起删掉，确定吗？',
      ok: '删除', danger: true,
    });
    if (!ok) return;
    try {
      await req(`/payments/${target.dataset.id}`, { method: 'DELETE' });
      toast('已删除');
      await reload();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  if (act === 'view-pay') {
    try {
      const data = await req(`/bootstrap?payment_id=${target.dataset.id}`);
      S.data = data;
      S.tab = 'schedule';
      S.view = 'list';
      S.filter = 'all';
      S.month = (data.today || todayStr()).slice(0, 7);
      render();
      toast('已切换到该周期');
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  if (act === 'user-del') {
    const ok = await confirmDialog({
      title: '删除账号',
      message: `确定删除「${esc(target.dataset.name)}」这个账号？`,
      ok: '删除', danger: true,
    });
    if (!ok) return;
    try {
      await req(`/users/${target.dataset.id}`, { method: 'DELETE' });
      toast('已删除');
      await reload();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  if (act === 'user-pwd') {
    openUserPassword(target.dataset.id, target.dataset.name);
    return;
  }

  if (act === 'cmt-toggle') {
    const id = Number(target.dataset.id);
    if (S.cmtOpen.has(id)) S.cmtOpen.delete(id);
    else S.cmtOpen.add(id);
    refreshComments();
    return;
  }

  if (act === 'cmt-clear') {
    S.cmtDate = '';
    renderView();
    return;
  }

  if (act === 'share-copy') {
    const link = `${location.origin}${location.pathname}?share=${target.dataset.token}`;
    const ok = await copyText(link);
    toast(ok ? '链接已复制' : '复制失败，请手动复制：' + link, ok ? '' : 'err');
    return;
  }

  if (act === 'share-del') {
    try {
      await req(`/shares/${target.dataset.token}`, { method: 'DELETE' });
      toast('已停用这个链接');
      await reload();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  if (act === 'pwd-self') {
    const oldPwd = $('#pw-old').value;
    const newPwd = $('#pw-new').value;
    try {
      await req('/me/password', { method: 'POST', body: { old_password: oldPwd, new_password: newPwd } });
      toast('密码已修改，请重新登录');
      localStorage.removeItem(STORE_TOKEN);
      S.token = '';
      setTimeout(showLogin, 900);
    } catch (err) { toast(err.message, 'err'); }
    return;
  }
});

document.addEventListener('input', (e) => {
  if (e.target.matches && e.target.matches('[data-role="comment-search"]')) {
    S.query = e.target.value;
    refreshComments();
  }
});

document.addEventListener('change', (e) => {
  if (e.target.matches && e.target.matches('[data-role="cmt-date"]')) {
    S.cmtDate = e.target.value || '';
    renderView();
  }
});

el('login-btn').addEventListener('click', doLogin);
['login-user', 'login-pass'].forEach((id) => {
  el(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
});

async function doLogin() {
  const username = el('login-user').value.trim();
  const password = el('login-pass').value;
  if (!username || !password) return toast('请输入账号和密码', 'err');
  const btn = el('login-btn');
  btn.disabled = true;
  try {
    const r = await req('/login', { method: 'POST', body: { username, password } });
    S.token = r.token;
    localStorage.setItem(STORE_TOKEN, r.token);
    S.tab = 'overview';
    await load();
    toast(`欢迎，${r.me.name}`);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

init();
