/**
 * 补课管理系统 · Cloudflare Worker 后端
 * 数据存储：Cloudflare D1（SQLite，永久保存）
 * 静态页面：./public （Workers Assets）
 */

const TOKEN_DAYS = 60;          // 登录有效期
const DEFAULT_TOTAL_HOURS = 32; // 每周期默认总课时
const CYCLE_DAYS = 28;          // 4 周 ≈ 32 小时

/** 时段：上午 / 中午 / 下午 / 晚上 */
const SLOTS = ['AM', 'NOON', 'PM', 'EVE'];
const isSlot = (v) => SLOTS.includes(v);

/* ------------------------------ 工具 ------------------------------ */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });

const fail = (status, message) => {
  const e = new Error(message);
  e.status = status;
  throw e;
};

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0=周日 1=周一 ... 6=周六 */
const dayOfWeek = (dateStr) => new Date(dateStr + 'T00:00:00Z').getUTCDay();
const isWeekend = (dateStr) => {
  const w = dayOfWeek(dateStr);
  return w === 0 || w === 6;
};
/** 周一 = 自习日（不是休息日，也不是补课日，只登记自习） */
const isStudyDay = (dateStr) => dayOfWeek(dateStr) === 1;
/** 默认时长：工作日 60 分钟，周六日 120 分钟（只有 1 小时 / 2 小时两档） */
const defaultMinutes = (dateStr) => (isWeekend(dateStr) ? 120 : 60);
/** 默认时段：周六日 上午；工作日（含周一自习）晚上 */
const defaultSlot = (dateStr) => (isWeekend(dateStr) ? 'AM' : 'EVE');

const nowISO = () => new Date().toISOString();
const todayCN = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

const bytesToHex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const hexToBytes = (hex) =>
  new Uint8Array(hex.match(/.{1,2}/g).map((h) => parseInt(h, 16)));

async function pbkdf2(password, saltBytes, iterations = 100000) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    key,
    256
  );
  return bytesToHex(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt);
  return `pbkdf2$100000$${bytesToHex(salt)}$${hash}`;
}

async function verifyPassword(password, stored) {
  try {
    const [algo, iter, saltHex, hashHex] = String(stored || '').split('$');
    if (algo !== 'pbkdf2') return false;
    const got = await pbkdf2(password, hexToBytes(saltHex), Number(iter) || 100000);
    return got === hashHex;
  } catch {
    return false;
  }
}

const randomToken = () => bytesToHex(crypto.getRandomValues(new Uint8Array(24)));

/* ------------------------------ 鉴权 ------------------------------ */

async function currentUser(request, env) {
  const raw = request.headers.get('Authorization') || '';
  const token = raw.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;

  const u = await env.DB.prepare(
    `SELECT u.id, u.username, u.name, u.role
       FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token = ? AND t.expires_at > ?`
  )
    .bind(token, nowISO())
    .first();
  if (u) return { ...u, via: 'login' };

  const s = await env.DB.prepare(
    `SELECT token, label FROM share_tokens WHERE token = ? AND revoked = 0`
  )
    .bind(token)
    .first();
  if (s) {
    // 只读访客：记录最后访问时间，方便管理员知道老师有没有看过
    await env.DB.prepare(`UPDATE share_tokens SET last_seen = ? WHERE token = ?`)
      .bind(nowISO(), token)
      .run();
    return { id: 0, username: 'share', name: s.label || '访客老师', role: 'viewer', via: 'share' };
  }
  return null;
}

async function requireUser(request, env) {
  const u = await currentUser(request, env);
  if (!u) fail(401, '登录已失效，请重新登录');
  return u;
}

async function requireAdmin(request, env) {
  const u = await requireUser(request, env);
  if (u.role !== 'admin') fail(403, '当前是只读账号，不能修改数据');
  return u;
}

/* --------------------------- 排课核心逻辑 --------------------------- */

/**
 * 生成一个周期的课表。
 * 规则：周一 → 自习（默认不计课时）；周二~周五 每天 1 小时（默认晚上）；
 *      周六/周日 每天 2 小时（默认上午）；
 *      按天累加，直到计入课时的部分达到 total_hours（默认 32h = 4 周）。
 */
function buildCycleLessons(paidAt, totalHours, studyCounts = 0) {
  const totalMinutes = Math.round((Number(totalHours) || DEFAULT_TOTAL_HOURS) * 60);
  const out = [];
  let acc = 0;
  for (let i = 0; i < 90 && acc < totalMinutes; i++) {
    const date = addDays(paidAt, i);
    const study = isStudyDay(date);
    const minutes = defaultMinutes(date);
    const slot = defaultSlot(date);

    // 周一自习：默认只登记、不扣课时
    if (study && !studyCounts) {
      out.push({ date, slot, planned_minutes: minutes, kind: 'study', counts: 0 });
      continue;
    }
    // 只剩一点点：这天就按剩下的课时排（比如只剩 1 小时，周末也只排 1 小时），不再排满再提醒
    if (acc + minutes > totalMinutes) {
      const rest = totalMinutes - acc;
      if (rest > 0) {
        out.push({ date, slot, planned_minutes: rest, kind: study ? 'study' : 'class', counts: 1 });
      }
      break;
    }
    out.push({ date, slot, planned_minutes: minutes, kind: study ? 'study' : 'class', counts: 1 });
    acc += minutes;
  }
  return out;
}

/**
 * 请假后自动顺延排课：
 *  - 工作日请假 → 排到周期末尾之后的下一个工作日（周二~周五）
 *  - 周末请假   → 排到周期末尾之后的下一个周六/周日
 * 时长和时段沿用被请假的那一节。
 */
async function scheduleMakeup(env, lesson) {
  const weekend = isWeekend(lesson.date);
  const study = lesson.kind === 'study';
  const last = await env.DB.prepare(
    `SELECT MAX(date) AS d FROM lessons WHERE payment_id = ?`
  )
    .bind(lesson.payment_id)
    .first();
  let base = last && last.d ? last.d : lesson.date;

  for (let i = 1; i <= 60; i++) {
    const cand = addDays(base, i);
    if (isWeekend(cand) !== weekend) continue;
    // 普通课不排到周一（周一是自习日）；自习请假则补到下一个周一
    if (isStudyDay(cand) !== study) continue;
    const busy = await env.DB.prepare(
      `SELECT id FROM lessons WHERE payment_id = ? AND date = ? AND slot = ?`
    )
      .bind(lesson.payment_id, cand, lesson.slot)
      .first();
    if (busy) continue;

    await env.DB.prepare(
      `INSERT INTO lessons (payment_id, date, slot, planned_minutes, kind, counts, status, is_makeup, makeup_for, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`
    )
      .bind(
        lesson.payment_id, cand, lesson.slot, lesson.planned_minutes,
        study ? 'study' : 'class', lesson.counts ? 1 : 0, lesson.id, nowISO()
      )
      .run();
    return cand;
  }
  return null;
}

/**
 * 课时还有剩、后面却已经没有待上的课 → 自动往后补排。
 * 规则：只在后面加，绝不提前；一天一天按默认时长往后填，
 * 填到"这天要 2h、但只剩 1h"时就按这天默认时长排上、停住，由日历标橙提醒家长安排（不跳过这天）。
 */
async function extendTail(env, paymentId) {
  const pay = await env.DB.prepare(`SELECT * FROM payments WHERE id = ?`).bind(paymentId).first();
  if (!pay) return 0;
  const agg = await env.DB.prepare(
    `SELECT
        COALESCE(SUM(CASE WHEN status = 'done' AND counts = 1 THEN COALESCE(actual_minutes, planned_minutes) ELSE 0 END), 0) AS done_min,
        COALESCE(SUM(CASE WHEN status = 'pending' AND counts = 1 THEN planned_minutes ELSE 0 END), 0) AS pend_min,
        MAX(date) AS last_d
      FROM lessons WHERE payment_id = ?`
  )
    .bind(paymentId)
    .first();
  let need = Math.round(Number(pay.total_hours) * 60) - (agg.done_min || 0) - (agg.pend_min || 0);
  if (need <= 0) return 0;
  const base = agg.last_d || pay.paid_at;
  const studyCounts = pay.study_counts ? 1 : 0;
  let added = 0;
  for (let i = 1; i <= 60 && need > 0; i++) {
    const cand = addDays(base, i);
    const study = isStudyDay(cand);
    if (study && !studyCounts) {
      // 周一自习也要排上，不能跳过去：这天默认只登记、不扣课时；
      // 如果剩下的课时已经不满 2 小时（收尾了），就停在这天，让家长手动决定
      // （确认自习 → 课时继续往后排；取消自习改成补课 → 扣课时收尾）
      await env.DB.prepare(
        `INSERT INTO lessons (payment_id, date, slot, planned_minutes, kind, counts, status, is_makeup, created_at)
         VALUES (?, ?, ?, ?, 'study', 0, 'pending', 0, ?)`
      )
        .bind(paymentId, cand, defaultSlot(cand), defaultMinutes(cand), nowISO())
        .run();
      added += 1;
      continue;
    }
    const minutes = defaultMinutes(cand);
    if (minutes > need) {
      // 只剩一点点：这天就按剩下的课时排（例如只剩 1 小时、这天是周六，也只排 1 小时）
      await env.DB.prepare(
        `INSERT INTO lessons (payment_id, date, slot, planned_minutes, kind, counts, status, is_makeup, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 'pending', 0, ?)`
      )
        .bind(paymentId, cand, defaultSlot(cand), need, study ? 'study' : 'class', nowISO())
        .run();
      added += 1;
      break;
    }
    await env.DB.prepare(
      `INSERT INTO lessons (payment_id, date, slot, planned_minutes, kind, counts, status, is_makeup, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 'pending', 0, ?)`
    )
      .bind(paymentId, cand, defaultSlot(cand), minutes, study ? 'study' : 'class', nowISO())
      .run();
    need -= minutes;
    added += 1;
  }
  return added;
}

/**
 * 已排的课比剩下的课时还多 → 从最后一天开始整节撤掉（不拆半小时）。
 * 比如确认了 1 小时，但最后一天是周末 2 小时，整节撤掉会超，就留着（日历会标"差Xh"）。
 */
async function trimTail(env, paymentId) {
  const pay = await env.DB.prepare(`SELECT * FROM payments WHERE id = ?`).bind(paymentId).first();
  if (!pay) return 0;
  const total = Math.round(Number(pay.total_hours) * 60);
  let removed = 0;
  for (let guard = 0; guard < 120; guard++) {
    const agg = await env.DB.prepare(
      `SELECT
          COALESCE(SUM(CASE WHEN status = 'done' AND counts = 1 THEN COALESCE(actual_minutes, planned_minutes) ELSE 0 END), 0) AS done_min,
          COALESCE(SUM(CASE WHEN status = 'pending' AND counts = 1 THEN planned_minutes ELSE 0 END), 0) AS pend_min
        FROM lessons WHERE payment_id = ?`
    )
      .bind(paymentId)
      .first();
    const need = total - (agg.done_min || 0) - (agg.pend_min || 0);
    if (need >= 0) break;
    const last = await env.DB.prepare(
      `SELECT * FROM lessons WHERE payment_id = ? AND status = 'pending' AND counts = 1
        ORDER BY date DESC LIMIT 1`
    )
      .bind(paymentId)
      .first();
    if (!last) break;
    if (need + last.planned_minutes > 0) break;   // 整节撤掉会超，留着提醒
    await env.DB.prepare(`DELETE FROM lessons WHERE id = ?`).bind(last.id).run();
    removed += 1;
  }
  return removed;
}

/** 课时对账：多了就撤末尾、少了就往后排。确认上课 / 删课 / 请假 / 撤销 都走这里。 */
async function rebalance(env, paymentId) {
  const removed = await trimTail(env, paymentId);
  const added = await extendTail(env, paymentId);
  return { removed, added };
}

/** 撤销请假时，把它顺延出来的那节补课删掉（只删还没上的） */
async function removeMakeupOf(env, lessonId) {
  await env.DB.prepare(
    `DELETE FROM lessons WHERE makeup_for = ? AND status = 'pending'`
  )
    .bind(lessonId)
    .run();
}

/* ------------------------------ 数据读取 ------------------------------ */

async function getMonthComments(env, keyword) {
  const like = `%${keyword || ''}%`;
  const { results } = await env.DB.prepare(
    `SELECT id, date, slot, planned_minutes, actual_minutes, status, comment, payment_id
       FROM lessons
      WHERE comment IS NOT NULL AND TRIM(comment) <> ''
        AND (? = '%%' OR comment LIKE ?)
      ORDER BY date DESC, slot DESC
      LIMIT 500`
  )
    .bind(like, like)
    .all();
  return results || [];
}

/* 自动补表：首次请求时确保 students 表存在，并给老库的 payments 补上 student_id 列 */
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS students (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT NOT NULL UNIQUE,
         gender TEXT,
         grade TEXT,
         created_at TEXT
       )`
    ).run();
  } catch (e) { /* 已存在 */ }
  try {
    await env.DB.prepare(`ALTER TABLE payments ADD COLUMN student_id INTEGER`).run();
  } catch (e) { /* 列已存在 */ }
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS exams (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         student_id INTEGER,
         name TEXT NOT NULL,
         exam_date TEXT NOT NULL,
         grade TEXT,
         chinese REAL,
         math REAL,
         english REAL,
         note TEXT,
         created_at TEXT
       )`
    ).run();
  } catch (e) { /* 已存在 */ }
  try {
    const n = await env.DB.prepare(`SELECT COUNT(*) AS c FROM students`).first();
    if (!n || !Number(n.c)) {
      await env.DB.prepare(
        `INSERT INTO students (name, gender, grade, created_at) VALUES (?, ?, ?, ?)`
      )
        .bind('刘知恩', '女', '四年级上学期', nowISO())
        .run();
    }
  } catch (e) { /* 忽略 */ }
  schemaReady = true;
}

async function bootstrap(env, me, paymentId) {
  const payments = (
    await env.DB.prepare(
      `SELECT p.*, s.name AS student_name, s.gender AS student_gender, s.grade AS student_grade
         FROM payments p LEFT JOIN students s ON s.id = p.student_id
        ORDER BY p.paid_at DESC, p.id DESC`
    ).all()
  ).results || [];

  let active = null;
  if (paymentId) active = payments.find((p) => p.id === Number(paymentId)) || null;
  if (!active) active = payments[0] || null;

  const lessons = active
    ? ((
        await env.DB.prepare(
          `SELECT * FROM lessons WHERE payment_id = ? ORDER BY date ASC, slot ASC`
        )
          .bind(active.id)
          .all()
      ).results || [])
    : [];

  const paymentStats =
    (
      await env.DB.prepare(
        `SELECT payment_id,
                SUM(CASE WHEN status = 'done' AND counts = 1 THEN COALESCE(actual_minutes, planned_minutes) ELSE 0 END) AS done_min,
                SUM(CASE WHEN status = 'leave' THEN 1 ELSE 0 END) AS leaves,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                MIN(date) AS min_d,
                MAX(date) AS max_d
           FROM lessons GROUP BY payment_id`
      ).all()
    ).results || [];

  const students = (await env.DB.prepare(`SELECT * FROM students ORDER BY id ASC`).all()).results || [];
  const exams = (await env.DB.prepare(`SELECT * FROM exams ORDER BY exam_date DESC, id DESC`).all()).results || [];

  const out = {
    me,
    today: todayCN(),
    students,
    exams,
    payments,
    payment_stats: paymentStats,
    active_payment: active,
    lessons,
    comments: await getMonthComments(env, ''),
  };

  if (me.role === 'admin') {
    out.users = (
      await env.DB.prepare(
        `SELECT id, username, name, role, created_at FROM users ORDER BY id ASC`
      ).all()
    ).results || [];
    out.shares = (
      await env.DB.prepare(
        `SELECT token, label, revoked, created_at, last_seen FROM share_tokens ORDER BY created_at DESC`
      ).all()
    ).results || [];
  }
  return out;
}

/* ------------------------------ 路由 ------------------------------ */

async function handleApi(request, env) {
  await ensureSchema(env);
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const method = request.method.toUpperCase();
  const body = ['POST', 'PATCH', 'PUT'].includes(method)
    ? await request.json().catch(() => ({}))
    : {};

  /* ---- 登录 / 登出 ---- */
  if (path === '/login' && method === 'POST') {
    const { username, password } = body;
    if (!username || !password) fail(400, '请输入账号和密码');
    const user = await env.DB.prepare(`SELECT * FROM users WHERE username = ?`)
      .bind(String(username).trim())
      .first();
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      fail(401, '账号或密码不正确');
    }
    const token = randomToken();
    const expires = new Date(Date.now() + TOKEN_DAYS * 864e5).toISOString();
    await env.DB.prepare(
      `INSERT INTO auth_tokens (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`
    )
      .bind(token, user.id, expires, nowISO())
      .run();
    return json({
      token,
      me: { id: user.id, username: user.username, name: user.name, role: user.role },
    });
  }

  if (path === '/logout' && method === 'POST') {
    const raw = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (raw) await env.DB.prepare(`DELETE FROM auth_tokens WHERE token = ?`).bind(raw).run();
    return json({ ok: true });
  }

  /* ---- 初始化数据 ---- */
  if (path === '/bootstrap' && method === 'GET') {
    const me = await requireUser(request, env);
    return json(await bootstrap(env, me, url.searchParams.get('payment_id')));
  }

  if (path === '/me/password' && method === 'POST') {
    const me = await requireUser(request, env);
    if (me.role !== 'admin') fail(403, '只读账号不能修改密码');
    const { old_password, new_password } = body;
    if (!new_password || String(new_password).length < 6) fail(400, '新密码至少 6 位');
    const user = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(me.id).first();
    if (!user || !(await verifyPassword(old_password || '', user.password_hash))) {
      fail(400, '原密码不正确');
    }
    await env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`)
      .bind(await hashPassword(new_password), me.id)
      .run();
    return json({ ok: true });
  }

  /* ---- 缴费 ---- */
  if (path === '/payments' && method === 'POST') {
    await requireAdmin(request, env);
    const paidAt = String(body.paid_at || '').trim();
    if (!isDate(paidAt)) fail(400, '请选择缴费日期');
    // 缴费日期 ≠ 开始补课日期：课表从 start_at 开始排，不填就跟缴费日期同一天
    const startAt = String(body.start_at || '').trim() || paidAt;
    if (!isDate(startAt)) fail(400, '请选择开始补课日期');
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount < 0) fail(400, '缴费金额不正确');
    const totalHours = Number(body.total_hours) || DEFAULT_TOTAL_HOURS;
    if (totalHours <= 0 || totalHours > 200) fail(400, '总课时设置不合理');
    const studyCounts = body.study_counts ? 1 : 0;

    // 学生：同名的直接更新性别年级，新的就建一条
    const sName = String(body.student_name || '').trim();
    const sGender = String(body.student_gender || '').trim();
    const sGrade = String(body.student_grade || '').trim();
    let studentId = null;
    if (sName) {
      const ex = await env.DB.prepare(`SELECT id FROM students WHERE name = ?`).bind(sName).first();
      if (ex) {
        studentId = ex.id;
        await env.DB.prepare(`UPDATE students SET gender = ?, grade = ? WHERE id = ?`)
          .bind(sGender || null, sGrade || null, studentId)
          .run();
      } else {
        const r = await env.DB.prepare(
          `INSERT INTO students (name, gender, grade, created_at) VALUES (?, ?, ?, ?)`
        )
          .bind(sName, sGender || null, sGrade || null, nowISO())
          .run();
        studentId = r.meta.last_row_id;
      }
    }

    const res = await env.DB.prepare(
      `INSERT INTO payments (paid_at, start_at, amount, total_hours, study_counts, note, student_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(paidAt, startAt, amount, totalHours, studyCounts, body.note || null, studentId, nowISO())
      .run();
    const paymentId = res.meta.last_row_id;

    const lessons = buildCycleLessons(startAt, totalHours, studyCounts);
    const stmt = env.DB.prepare(
      `INSERT INTO lessons (payment_id, date, slot, planned_minutes, kind, counts, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
    );
    const batch = lessons.map((l) =>
      stmt.bind(paymentId, l.date, l.slot, l.planned_minutes, l.kind, l.counts, nowISO())
    );
    if (batch.length) await env.DB.batch(batch);

    return json({
      ok: true,
      payment_id: paymentId,
      lessons: batch.length,
      start: startAt,
      end: lessons.length ? lessons[lessons.length - 1].date : startAt,
    });
  }

  const payMatch = path.match(/^\/payments\/(\d+)$/);
  if (payMatch && method === 'DELETE') {
    await requireAdmin(request, env);
    const id = Number(payMatch[1]);
    await env.DB.prepare(`DELETE FROM lessons WHERE payment_id = ?`).bind(id).run();
    await env.DB.prepare(`DELETE FROM payments WHERE id = ?`).bind(id).run();
    return json({ ok: true });
  }

  /* ---- 课表 ---- */
  if (path === '/lessons' && method === 'POST') {
    await requireAdmin(request, env);
    const paymentId = Number(body.payment_id);
    const date = String(body.date || '').trim();
    if (!isDate(date)) fail(400, '请选择上课日期');
    const slot = isSlot(body.slot) ? body.slot : defaultSlot(date);
    const minutes = Number(body.planned_minutes) || defaultMinutes(date);
    if (minutes <= 0 || minutes > 600) fail(400, '时长设置不合理');
    const pay = await env.DB.prepare(`SELECT id FROM payments WHERE id = ?`).bind(paymentId).first();
    if (!pay) fail(400, '缴费周期不存在');

    const res = await env.DB.prepare(
      `INSERT INTO lessons (payment_id, date, slot, planned_minutes, kind, counts, status, manual, created_at)
       VALUES (?, ?, ?, ?, 'class', 1, 'pending', 1, ?)`
    )
      .bind(paymentId, date, slot, minutes, nowISO())
      .run();
    return json({ ok: true, id: res.meta.last_row_id });
  }

  const lessonMatch = path.match(/^\/lessons\/(\d+)$/);

  if (lessonMatch && method === 'PATCH') {
    await requireAdmin(request, env);
    const id = Number(lessonMatch[1]);
    const old = await env.DB.prepare(`SELECT * FROM lessons WHERE id = ?`).bind(id).first();
    if (!old) fail(404, '这节课不存在');

    const sets = [];
    const vals = [];
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

    if (has('date')) {
      if (!isDate(body.date)) fail(400, '日期格式不对');
      sets.push('date = ?');
      vals.push(body.date);
    }
    if (has('slot')) {
      if (!isSlot(body.slot)) fail(400, '时段不正确');
      sets.push('slot = ?');
      vals.push(body.slot);
    }
    if (has('planned_minutes')) {
      const m = Number(body.planned_minutes);
      if (!(m > 0 && m <= 600)) fail(400, '时长设置不合理');
      sets.push('planned_minutes = ?');
      vals.push(m);
    }
    if (has('actual_minutes')) {
      const m = Number(body.actual_minutes);
      if (!(m > 0 && m <= 600)) fail(400, '时长设置不合理');
      sets.push('actual_minutes = ?');
      vals.push(m);
    }
    if (has('comment')) {
      sets.push('comment = ?');
      vals.push(body.comment ? String(body.comment).slice(0, 4000) : null);
    }

    let leaveBecame = false;
    let leaveCancelled = false;
    if (has('status')) {
      const st = body.status;
      if (!['pending', 'done', 'leave'].includes(st)) fail(400, '状态不正确');
      sets.push('status = ?');
      vals.push(st);
      if (st === 'leave' && old.status !== 'leave') leaveBecame = true;
      if (st !== 'leave' && old.status === 'leave') leaveCancelled = true;
      if (st === 'done' && !has('actual_minutes') && !old.actual_minutes) {
        sets.push('actual_minutes = ?');
        vals.push(old.planned_minutes);
      }
    }

    // 取消自习：这一节强制按正课补课计算（不受"周一晚上=自习"规则影响）
    // 周一自习：晚上 = 自习（默认不计课时）；改成上午 / 中午 = 白天上课，按补课计课时
    // 手动添加的课（manual=1）不受这条规则影响
    if (body.force_class) {
      sets.push('kind = ?'); vals.push('class');
      sets.push('counts = ?'); vals.push(1);
    } else if (has('study_mode')) {
      // 状态里手动选「自习」：按自习记，不扣课时；选回上课 / 请假就恢复成正课
      const sm = body.study_mode ? 1 : 0;
      sets.push('kind = ?'); vals.push(sm ? 'study' : 'class');
      sets.push('counts = ?'); vals.push(sm ? 0 : 1);
    } else if (!old.manual) {
      const finalDate = has('date') ? body.date : old.date;
      const finalSlot = has('slot') ? body.slot : old.slot;
      if (!isStudyDay(finalDate)) {
        sets.push('kind = ?'); vals.push('class');
        sets.push('counts = ?'); vals.push(1);
      } else {
        const pay = await env.DB.prepare(`SELECT study_counts FROM payments WHERE id = ?`)
          .bind(old.payment_id)
          .first();
        const paidStudy = pay && pay.study_counts ? 1 : 0;
        const evening = finalSlot === 'EVE';
        sets.push('kind = ?'); vals.push(evening ? 'study' : 'class');
        sets.push('counts = ?'); vals.push(evening ? paidStudy : 1);
      }
    }

    sets.push('updated_at = ?');
    vals.push(nowISO());
    await env.DB.prepare(`UPDATE lessons SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...vals, id)
      .run();

    let makeupDate = null;
    // 请假只标记当天、课时不扣；不再单独排"下一个周六/周日"的补课，剩下的课统一往后排
    if (leaveCancelled) await removeMakeupOf(env, id);
    await rebalance(env, old.payment_id);

    return json({ ok: true, makeup_date: makeupDate });
  }

  if (lessonMatch && method === 'DELETE') {
    await requireAdmin(request, env);
    const id = Number(lessonMatch[1]);
    await removeMakeupOf(env, id);
    await env.DB.prepare(`DELETE FROM lessons WHERE id = ?`).bind(id).run();
    return json({ ok: true });
  }

  /* ---- 评语查询 ---- */
  if (path === '/comments' && method === 'GET') {
    await requireUser(request, env);
    const kw = url.searchParams.get('q') || '';
    return json({ comments: await getMonthComments(env, kw) });
  }

  /* ---- 月考成绩 ---- */
  if (path === '/exams' && method === 'POST') {
    await requireAdmin(request, env);
    const name = String(body.name || '').trim() || '月考';
    const examDate = String(body.exam_date || '').trim();
    if (!isDate(examDate)) fail(400, '请选择考试日期');
    const num = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const res = await env.DB.prepare(
      `INSERT INTO exams (student_id, name, exam_date, grade, chinese, math, english, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        Number(body.student_id) || null,
        name,
        examDate,
        String(body.grade || '').trim() || null,
        num(body.chinese), num(body.math), num(body.english),
        String(body.note || '').trim() || null,
        nowISO()
      )
      .run();
    return json({ ok: true, id: res.meta.last_row_id });
  }

  const examMatch = path.match(/^\/exams\/(\d+)$/);
  if (examMatch && method === 'PATCH') {
    await requireAdmin(request, env);
    const id = Number(examMatch[1]);
    const num = (v) => {
      if (v === undefined) return undefined;
      if (v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const sets = [];
    const vals = [];
    const put = (col, v) => { if (v !== undefined) { sets.push(`${col} = ?`); vals.push(v); } };
    put('name', body.name === undefined ? undefined : (String(body.name).trim() || '月考'));
    put('exam_date', body.exam_date === undefined ? undefined : String(body.exam_date).trim());
    put('grade', body.grade === undefined ? undefined : (String(body.grade).trim() || null));
    put('chinese', num(body.chinese));
    put('math', num(body.math));
    put('english', num(body.english));
    put('note', body.note === undefined ? undefined : (String(body.note).trim() || null));
    if (!sets.length) return json({ ok: true });
    vals.push(id);
    await env.DB.prepare(`UPDATE exams SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
    return json({ ok: true });
  }

  if (examMatch && method === 'DELETE') {
    await requireAdmin(request, env);
    await env.DB.prepare(`DELETE FROM exams WHERE id = ?`).bind(Number(examMatch[1])).run();
    return json({ ok: true });
  }

  /* ---- 分享链接（给老师看的只读链接） ---- */
  if (path === '/shares' && method === 'POST') {
    await requireAdmin(request, env);
    const label = String(body.label || '').trim() || '老师只读链接';
    const token = randomToken();
    await env.DB.prepare(
      `INSERT INTO share_tokens (token, label, created_by, created_at) VALUES (?, ?, ?, ?)`
    )
      .bind(token, label, 0, nowISO())
      .run();
    return json({ ok: true, token, label });
  }

  if (path === '/shares' && method === 'GET') {
    await requireAdmin(request, env);
    const rows = (
      await env.DB.prepare(
        `SELECT token, label, revoked, created_at, last_seen FROM share_tokens ORDER BY created_at DESC`
      ).all()
    ).results;
    return json({ shares: rows || [] });
  }

  const shareMatch = path.match(/^\/shares\/([a-f0-9]+)$/);
  if (shareMatch && method === 'DELETE') {
    await requireAdmin(request, env);
    await env.DB.prepare(`UPDATE share_tokens SET revoked = 1 WHERE token = ?`)
      .bind(shareMatch[1])
      .run();
    return json({ ok: true });
  }

  /* ---- 账号管理 ---- */
  if (path === '/users' && method === 'POST') {
    await requireAdmin(request, env);
    const username = String(body.username || '').trim();
    const name = String(body.name || '').trim() || username;
    const role = body.role === 'admin' ? 'admin' : 'viewer';
    const password = String(body.password || '');
    if (!/^[a-zA-Z0-9_.-]{3,20}$/.test(username)) fail(400, '账号需 3-20 位字母/数字');
    if (password.length < 6) fail(400, '密码至少 6 位');
    const exists = await env.DB.prepare(`SELECT id FROM users WHERE username = ?`)
      .bind(username)
      .first();
    if (exists) fail(400, '这个账号已经存在');
    await env.DB.prepare(
      `INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)`
    )
      .bind(username, name, role, await hashPassword(password), nowISO())
      .run();
    return json({ ok: true });
  }

  const userMatch = path.match(/^\/users\/(\d+)$/);
  if (userMatch && method === 'DELETE') {
    const me = await requireAdmin(request, env);
    const id = Number(userMatch[1]);
    if (id === me.id) fail(400, '不能删除自己');
    const admins = await env.DB.prepare(`SELECT COUNT(*) AS c FROM users WHERE role = 'admin'`).first();
    const target = await env.DB.prepare(`SELECT role FROM users WHERE id = ?`).bind(id).first();
    if (target && target.role === 'admin' && admins.c <= 1) fail(400, '至少要保留一个管理员');
    await env.DB.prepare(`DELETE FROM auth_tokens WHERE user_id = ?`).bind(id).run();
    await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(id).run();
    return json({ ok: true });
  }

  const pwdMatch = path.match(/^\/users\/(\d+)\/password$/);
  if (pwdMatch && method === 'POST') {
    await requireAdmin(request, env);
    const id = Number(pwdMatch[1]);
    const password = String(body.password || '');
    if (password.length < 6) fail(400, '密码至少 6 位');
    await env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`)
      .bind(await hashPassword(password), id)
      .run();
    await env.DB.prepare(`DELETE FROM auth_tokens WHERE user_id = ?`).bind(id).run();
    return json({ ok: true });
  }

  fail(404, `接口不存在：${method} ${path}`);
}

/* ------------------------------ 入口 ------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env);
      } catch (err) {
        return json({ error: err.message || '服务器开小差了' }, err.status || 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
