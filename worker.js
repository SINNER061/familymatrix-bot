/**
 * Matrix Family Telegram Bot
 * Single-file Cloudflare Worker (no build step, no npm, no Node APIs).
 * Requires only:
 *   - D1 binding: DB
 *   - Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, OWNER_TELEGRAM_ID
 *
 * Deploy via Cloudflare Dashboard -> Workers & Pages -> paste this file.
 * Then visit:  https://<your-worker>.workers.dev/setup?token=<TELEGRAM_WEBHOOK_SECRET>
 * once in your browser to register the Telegram webhook. No terminal needed.
 */

// ============================================================
// CONSTANTS - exact required question / message text (do not edit)
// ============================================================

const Q = {
  q1: "1- اسم گیم شما چیه ؟",
  q2: "2- اسم واقعی شما چیه؟",
  q3: "3-سن شما چقدر است ؟",
  q4: "4 - آیا به صورت مداوم در دولت فعالیت دارید؟",
  q5: "5 - اسکرین شات از /mm و /namestore و /wbook بفرستید",
  q6: "6 - آیا کسی از اعضای فمیلی رو میشناسید که فعالیت شما رو به ما توضیح بده؟ اسمش چیه ؟ (این بخش اختیاریست و میتوانید جواب ندید)",
  q7: "7 - دلیل لیو / کیک از فمیلی قبلی چیست؟",
  q8: "8 یک ویس بالای 5 ثانیه بدید مثال : (درود بنده میخوام عضو فمیلی بشم) دقت کنید ویس شما بالای 5 ثانیه باشد.",
};

const MSG_SUPPORT_PROMPT =
  "در صورتی که انتقادی به فمیلی دارید بنویسید و چناچنه پیشنهادی دارید مطرح کنید\nدر اسرع وقت به پیام شما جواب داده خواهد شد";

const MSG_MEMBERSHIP_INTRO =
  "درود به شما \nبرای پر کردن فرم درخواست عضویت حتما باید به ترتیب به سوال هایی که ربات میپرسه جواب بدید\nاین سوال ها به صورت مرحله ای از شما پرسیده میشوند";

const MSG_FORM_DONE =
  "فرم شما کاملا دریافت شد ✅\nفرم مستقیماً به استف فمیلی فرستاده شد و جواب آن نهایتا تا 72 ساعت به شما از طریق این ربات اطلاع داده میشه .\nلطفا اسپم یا درخواست قبل از این موقع نکنید .\nدر صورتی که تا 72 ساعت آینده فرم شما قبول یا رد نشد از بخش پشتیبانی با ما در ارتباط باشید.\nبا تشکر و آرزوی موفقیت برای شما🌹";

const MSG_ALREADY_PENDING = "شما یک درخواست در حال بررسی دارید. لطفاً تا اعلام نتیجه صبر کنید.";
const MSG_REJECT_REASON_PROMPT = "دلیل رد درخواست رو بنویسید";
const MSG_ALREADY_REVIEWED = "این درخواست قبلاً بررسی شده است.";

// ready-made rejection reasons: button label + the reason that is stored and sent to the applicant
const REJECT_PRESETS = [
  { label: "عدم موافقت تیم استف", reason: "عدم موافقت تیم استف" },
  { label: "پر بودن فمیلی", reason: "فمیلی فعلا پر شده و امکان عضوگیری نیست" },
  { label: "نداشتن سوابق کافی", reason: "شما سوابق کافی برای ورود به فمیلی را ندارید" },
];

function presetRejectMessage(reason) {
  return `با سلام و درود خدمت شما\nدرخواست عضویت شما رد شد :\nدلیل : ${reason}\nبا آرزوی بهترین موفقیت ها برای شما`;
}

// Rejects an OPEN request, tells the applicant, logs it for the admins (DM) and for the family group.
async function rejectRequest(env, o) {
  const upd = await env.DB.prepare(
    `UPDATE membership_requests SET status='REJECTED', reject_reason=?, reviewed_at=?, reviewed_by=?, updated_at=? WHERE id=? AND status='OPEN'`
  )
    .bind(o.reason, nowIso(), o.userId, nowIso(), o.requestId)
    .run();
  if (!upd.meta.changes) {
    await sendMessage(env, o.chatId, MSG_ALREADY_REVIEWED);
    return false;
  }
  const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(o.requestId).first();
  await sendMessage(env, req.user_id, o.userMessage);
  const log = `ادمین ${o.displayName} درخواست ${req.telegram_name || req.user_id} رو رد کرد\n\nدلیل:\n${o.reason}`;
  const gid = await getGroupId(env);
  const inGroup = gid && String(o.chatId) === String(gid);
  await sendMessage(env, o.chatId, inGroup ? log : "درخواست رد شد.");
  await notifyAdmins(env, log);
  if (gid && !inGroup) await sendToGroup(env, log);
  await auditLog(env, "REJECT", o.userId, o.displayName, req.user_id, req.telegram_name, o.reason);
  return true;
}
const MSG_APPROVED_USER = "درود فرم شما تایید شد و شما میتوانید عضو فمیلی بشید .";
const MSG_DISABLE_REASON_PROMPT = "چرا میخواهید فرم درخواست رو غیرفعال کنید";

const BTN_SUPPORT = "پشتیبانی/ انتقادات";
const BTN_MEMBERSHIP = "درخواست عضویت";
const BTN_ADMIN_PANEL = "Admin Panel";
const BTN_BACK = "🔙 بازگشت";

// ============================================================
// DB INIT
// ============================================================

let DB_READY = false;

async function ensureDb(env) {
  if (DB_READY) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      telegram_id TEXT PRIMARY KEY,
      first_name TEXT,
      last_name TEXT,
      username TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_banned INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS admins (
      telegram_id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      display_name TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS membership_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      username TEXT,
      telegram_name TEXT,
      game_name TEXT,
      real_name TEXT,
      age TEXT,
      government_activity TEXT,
      family_member TEXT,
      previous_family_reason TEXT,
      voice_file_id TEXT,
      voice_duration INTEGER,
      status TEXT NOT NULL DEFAULT 'OPEN',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewed_by TEXT,
      reject_reason TEXT,
      voice_forwarded INTEGER NOT NULL DEFAULT 0,
      voice_forward_info TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS membership_request_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL,
      file_id TEXT NOT NULL,
      file_unique_id TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS form_sessions (
      user_id TEXT PRIMARY KEY,
      state TEXT,
      data TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS membership_temp_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS support_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      username TEXT,
      name TEXT,
      message TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS support_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      sender_type TEXT NOT NULL,
      sender_id TEXT,
      message TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT,
      actor_id TEXT,
      actor_name TEXT,
      target_id TEXT,
      target_name TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS broadcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT,
      status TEXT NOT NULL DEFAULT 'in_progress',
      total INTEGER NOT NULL DEFAULT 0,
      success INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      finished_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS broadcast_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      broadcast_id INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_mem_status ON membership_requests(status)`,
    `CREATE INDEX IF NOT EXISTS idx_mem_user ON membership_requests(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sup_status ON support_tickets(status)`,
    `CREATE INDEX IF NOT EXISTS idx_bcr_lookup ON broadcast_recipients(broadcast_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_temp_photos_user ON membership_temp_photos(user_id)`,
  ];
  for (const sql of statements) {
    await env.DB.prepare(sql).run();
  }
  // safe migration for databases created before the forwarded-voice columns existed
  try {
    const cols = await env.DB.prepare(`PRAGMA table_info(membership_requests)`).all();
    const have = new Set((cols.results || []).map((c) => c.name));
    if (!have.has("voice_forwarded")) {
      await env.DB.prepare(`ALTER TABLE membership_requests ADD COLUMN voice_forwarded INTEGER NOT NULL DEFAULT 0`).run();
    }
    if (!have.has("voice_forward_info")) {
      await env.DB.prepare(`ALTER TABLE membership_requests ADD COLUMN voice_forward_info TEXT NOT NULL DEFAULT ''`).run();
    }
  } catch (e) {
    if (!/duplicate column/i.test(String(e && e.message))) throw e;
  }
  // defaults
  const enabled = await env.DB.prepare(`SELECT value FROM settings WHERE key='membership_requests_enabled'`).first();
  if (!enabled) {
    await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('membership_requests_enabled','1')`).run();
  }
  DB_READY = true;
}

// ============================================================
// SMALL UTILITIES
// ============================================================

function nowIso() {
  return new Date().toISOString();
}

function esc(s) {
  if (s === null || s === undefined) return "";
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function tgApi(env, method, params) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN secret is not set. Add it in Cloudflare Dashboard -> Worker -> Settings -> Variables.");
  }
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
  let data;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params || {}),
    });
    try {
      data = await res.json();
    } catch (e) {
      data = { ok: false, description: "invalid json response from telegram" };
    }
    // Telegram flood control: wait the asked time (max 5s) and try once more
    if (!data.ok && data.error_code === 429 && attempt === 0) {
      const wait = Math.min(Number(data.parameters && data.parameters.retry_after) || 1, 5);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    break;
  }
  if (!data.ok) {
    console.log("Telegram API error:", method, JSON.stringify(data));
  }
  return data;
}

async function sendMessage(env, chatId, text, extra) {
  try {
    return await tgApi(env, "sendMessage", { chat_id: chatId, text, ...(extra || {}) });
  } catch (e) {
    console.log("sendMessage failed", e.message);
    return { ok: false };
  }
}

async function sendPhoto(env, chatId, fileId, caption, extra) {
  try {
    return await tgApi(env, "sendPhoto", { chat_id: chatId, photo: fileId, caption, ...(extra || {}) });
  } catch (e) {
    console.log("sendPhoto failed", e.message);
    return { ok: false };
  }
}

async function sendVoice(env, chatId, fileId, caption, extra) {
  try {
    return await tgApi(env, "sendVoice", { chat_id: chatId, voice: fileId, caption, ...(extra || {}) });
  } catch (e) {
    console.log("sendVoice failed", e.message);
    return { ok: false };
  }
}

async function answerCallback(env, callbackId, text, alert) {
  try {
    return await tgApi(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: text || undefined,
      show_alert: !!alert,
    });
  } catch (e) {
    return { ok: false };
  }
}

function mainMenuKeyboard(isAdminUser) {
  const rows = [[{ text: BTN_SUPPORT, style: "primary" }], [{ text: BTN_MEMBERSHIP, style: "success" }]];
  if (isAdminUser) rows.push([{ text: BTN_ADMIN_PANEL, style: "primary" }]);
  return { reply_markup: { keyboard: rows, resize_keyboard: true } };
}

// While the user writes a support message the bottom menu is replaced by one "back" button,
// so the membership button can not be hit by mistake.
function supportKeyboard() {
  return { reply_markup: { keyboard: [[{ text: BTN_BACK, style: "danger" }]], resize_keyboard: true } };
}

function inline(rows) {
  return { reply_markup: { inline_keyboard: rows } };
}

// Cancel button shown on every step of the membership form.
function memCancelRow() {
  return [{ text: "انصراف ❌", callback_data: "mem:cancel", style: "danger" }];
}

function memKb(extraRows) {
  return inline([...(extraRows || []), memCancelRow()]);
}

// Dates are stored as UTC ISO strings; show them in Tehran time.
const JALALI_FMT = { calendar: "persian", numberingSystem: "latn", timeZone: "Asia/Tehran" };

// Jalali date only, no padding: 1405/6/1
function fmtJalaliDay(date) {
  try {
    const parts = new Intl.DateTimeFormat("fa-IR-u-ca-persian-nu-latn", { ...JALALI_FMT, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(date);
    const o = {};
    for (const part of parts) o[part.type] = part.value;
    return `${o.year}/${o.month}/${o.day}`;
  } catch (e) {
    return tehranParts(date).dateKey;
  }
}

// Stored dates are UTC ISO strings; shown as Jalali date + Tehran time: 1405/9/29 15:35
function fmtDate(iso) {
  if (!iso) return "-";
  try {
    const d = new Date(iso);
    const parts = new Intl.DateTimeFormat("fa-IR-u-ca-persian-nu-latn", {
      ...JALALI_FMT,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const o = {};
    for (const part of parts) o[part.type] = part.value;
    return `${fmtJalaliDay(d)} ${String(Number(o.hour) % 24).padStart(2, "0")}:${o.minute}`;
  } catch (e) {
    return String(iso).slice(0, 16).replace("T", " ");
  }
}

function tehranParts(date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const o = {};
  for (const part of parts) o[part.type] = part.value;
  return { dateKey: `${o.year}-${o.month}-${o.day}`, hour: Number(o.hour) % 24 };
}

const REQUEST_STATUS_FA = { OPEN: "در انتظار بررسی", APPROVED: "تایید شده", REJECTED: "رد شده" };
const TICKET_STATUS_FA = { OPEN: "جواب داده نشده", ANSWERED: "جواب داده شده" };

// ============================================================
// DATA LAYER
// ============================================================

async function getUser(env, userId) {
  return await env.DB.prepare(`SELECT * FROM users WHERE telegram_id=?`).bind(String(userId)).first();
}

async function upsertUser(env, from) {
  const id = String(from.id);
  const existing = await getUser(env, id);
  const t = nowIso();
  if (existing) {
    await env.DB.prepare(
      `UPDATE users SET first_name=?, last_name=?, username=?, updated_at=? WHERE telegram_id=?`
    )
      .bind(from.first_name || "", from.last_name || "", from.username || "", t, id)
      .run();
    return { isNew: false, user: existing };
  } else {
    await env.DB.prepare(
      `INSERT INTO users (telegram_id, first_name, last_name, username, created_at, updated_at, is_banned) VALUES (?,?,?,?,?,?,0)`
    )
      .bind(id, from.first_name || "", from.last_name || "", from.username || "", t, t)
      .run();
    return { isNew: true, user: null };
  }
}

async function isOwner(env, userId) {
  return env.OWNER_TELEGRAM_ID && String(userId) === String(env.OWNER_TELEGRAM_ID);
}

async function isAdmin(env, userId) {
  if (await isOwner(env, userId)) return true;
  const row = await env.DB.prepare(`SELECT telegram_id FROM admins WHERE telegram_id=?`).bind(String(userId)).first();
  return !!row;
}

async function ensureAdminRow(env, userId, fallbackName) {
  const id = String(userId);
  const owner = await isOwner(env, id);
  const existing = await env.DB.prepare(`SELECT * FROM admins WHERE telegram_id=?`).bind(id).first();
  if (existing) return existing;
  const role = owner ? "OWNER" : "ADMIN";
  await env.DB.prepare(`INSERT INTO admins (telegram_id, role, display_name, created_at) VALUES (?,?,?,?)`)
    .bind(id, role, fallbackName || (owner ? "Owner" : "Admin"), nowIso())
    .run();
  return await env.DB.prepare(`SELECT * FROM admins WHERE telegram_id=?`).bind(id).first();
}

async function getDisplayName(env, userId) {
  const row = await env.DB.prepare(`SELECT display_name FROM admins WHERE telegram_id=?`).bind(String(userId)).first();
  if (row && row.display_name) return row.display_name;
  if (await isOwner(env, userId)) return "Owner";
  return "Admin";
}

async function getAllAdminIds(env) {
  const ids = new Set();
  if (env.OWNER_TELEGRAM_ID) ids.add(String(env.OWNER_TELEGRAM_ID));
  const rows = await env.DB.prepare(`SELECT telegram_id FROM admins`).all();
  for (const r of rows.results || []) ids.add(String(r.telegram_id));
  return Array.from(ids);
}

async function notifyAdmins(env, text, extra) {
  const ids = await getAllAdminIds(env);
  for (const id of ids) {
    await sendMessage(env, id, text, extra);
  }
}

async function auditLog(env, action, actorId, actorName, targetId, targetName, detail) {
  await env.DB.prepare(
    `INSERT INTO audit_logs (action, actor_id, actor_name, target_id, target_name, detail, created_at) VALUES (?,?,?,?,?,?,?)`
  )
    .bind(action, String(actorId || ""), actorName || "", String(targetId || ""), targetName || "", detail || "", nowIso())
    .run();
}

async function getSession(env, userId) {
  const row = await env.DB.prepare(`SELECT state, data FROM form_sessions WHERE user_id=?`).bind(String(userId)).first();
  if (!row) return { state: null, data: {} };
  let data = {};
  try {
    data = row.data ? JSON.parse(row.data) : {};
  } catch (e) {
    data = {};
  }
  return { state: row.state, data };
}

async function setSession(env, userId, state, data) {
  const id = String(userId);
  await env.DB.prepare(
    `INSERT INTO form_sessions (user_id, state, data, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET state=excluded.state, data=excluded.data, updated_at=excluded.updated_at`
  )
    .bind(id, state, JSON.stringify(data || {}), nowIso())
    .run();
}

async function clearSession(env, userId) {
  await env.DB.prepare(`DELETE FROM form_sessions WHERE user_id=?`).bind(String(userId)).run();
}

async function getSetting(env, key, fallback) {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key=?`).bind(key).first();
  return row ? row.value : fallback;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`
  )
    .bind(key, value)
    .run();
}

// ============================================================
// MEMBERSHIP FORM
// ============================================================

async function startMembershipIntro(env, chatId) {
  await sendMessage(env, chatId, MSG_MEMBERSHIP_INTRO, inline([[{ text: "میپذیرم ✅", callback_data: "mem:accept", style: "success" }]]));
}

async function beginMembershipForm(env, userId) {
  await env.DB.prepare(`DELETE FROM membership_temp_photos WHERE user_id=?`).bind(String(userId)).run();
  await setSession(env, userId, "mem_q1", {});
  await sendMessage(env, userId, Q.q1, memKb());
}

async function nextQuestionAfter(env, userId, chatId, nextState, questionText, extra) {
  await setSession(env, userId, nextState, (await getSession(env, userId)).data);
  await sendMessage(env, chatId, questionText, extra);
}

async function submitMembershipRequest(env, userId, user, data) {
  const t = nowIso();
  const username = user ? user.username : "";
  const telegramName = [user ? user.first_name : "", user ? user.last_name : ""].filter(Boolean).join(" ");
  const result = await env.DB.prepare(
    `INSERT INTO membership_requests
      (user_id, username, telegram_name, game_name, real_name, age, government_activity, family_member, previous_family_reason, voice_file_id, voice_duration, voice_forwarded, voice_forward_info, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'OPEN', ?, ?)`
  )
    .bind(
      String(userId),
      username || "",
      telegramName || "",
      data.game_name || "",
      data.real_name || "",
      data.age || "",
      data.government_activity || "",
      data.family_member || "",
      data.previous_family_reason || "",
      data.voice_file_id || "",
      data.voice_duration || 0,
      data.voice_forwarded || 0,
      data.voice_forward_info || "",
      t,
      t
    )
    .run();
  const requestId = result.meta.last_row_id;
  const tempPhotos = await env.DB.prepare(`SELECT file_id FROM membership_temp_photos WHERE user_id=? ORDER BY id`).bind(String(userId)).all();
  for (const row of tempPhotos.results || []) {
    await env.DB.prepare(
      `INSERT INTO membership_request_images (request_id, file_id, file_unique_id, created_at) VALUES (?,?,?,?)`
    )
      .bind(requestId, row.file_id, "", t)
      .run();
  }
  await env.DB.prepare(`DELETE FROM membership_temp_photos WHERE user_id=?`).bind(String(userId)).run();
  return requestId;
}

// Telegram marks forwarded messages. Returns null, or { who, self } (self = forwarded from the applicant's own account).
function detectForward(message, userId) {
  const fo = message.forward_origin;
  const legacy = message.forward_date || message.forward_from || message.forward_from_chat || message.forward_sender_name;
  if (!fo && !legacy) return null;
  const nameOf = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") + (u.username ? ` (@${u.username})` : "");
  let who = "";
  let self = false;
  if (fo) {
    if (fo.type === "user" && fo.sender_user) {
      who = nameOf(fo.sender_user);
      self = String(fo.sender_user.id) === String(userId);
    } else if (fo.type === "hidden_user") who = fo.sender_user_name || "";
    else if (fo.type === "chat" && fo.sender_chat) who = fo.sender_chat.title || "";
    else if (fo.type === "channel" && fo.chat) who = fo.chat.title || "";
  } else if (message.forward_from) {
    who = nameOf(message.forward_from);
    self = String(message.forward_from.id) === String(userId);
  } else if (message.forward_from_chat) who = message.forward_from_chat.title || "";
  else if (message.forward_sender_name) who = message.forward_sender_name;
  return { who: who || "نامشخص", self };
}

// Summary of the user's answers, shown before the form is actually submitted.
async function sendFormPreview(env, chatId, userId, data) {
  const row = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_temp_photos WHERE user_id=?`).bind(String(userId)).first();
  const photoCount = row ? row.c : 0;
  const text =
    `📝 پیش‌نمایش فرم شما\n\n` +
    `1- اسم گیم:\n${data.game_name || "-"}\n\n` +
    `2- اسم واقعی:\n${data.real_name || "-"}\n\n` +
    `3-سن:\n${data.age || "-"}\n\n` +
    `4 - آیا به صورت مداوم در دولت فعالیت دارید؟\n${data.government_activity || "-"}\n\n` +
    `5 - تصاویر:\n${photoCount} عکس\n\n` +
    `6 - معرف:\n${data.family_member ? data.family_member : "پاسخ داده نشد"}\n\n` +
    `7 - دلیل لیو / کیک:\n${data.previous_family_reason || "-"}\n\n` +
    `8 - Voice:\n${data.voice_file_id ? "ضمیمه شد (" + (data.voice_duration || 0) + " ثانیه)" : "-"}\n\n` +
    `اگر همه چیز درست است «تأیید و ارسال» را بزنید.\nبرای اصلاح، «ویرایش» را بزنید تا فرم از سوال اول دوباره پر شود.`;
  await sendMessage(
    env,
    chatId,
    text,
    inline([
      [
        { text: "تأیید و ارسال ✅", callback_data: "mem:submit", style: "success" },
        { text: "ویرایش ✏️", callback_data: "mem:edit", style: "primary" },
      ],
      memCancelRow(),
    ])
  );
}

// Red warnings shown at the top of a NEW request for the admins.
async function buildUserWarnings(env, req) {
  const lines = [];
  const rejected = await env.DB.prepare(`SELECT id FROM membership_requests WHERE user_id=? AND status='REJECTED' AND id<>? LIMIT 1`)
    .bind(String(req.user_id), req.id)
    .first();
  const vf = Number(req.voice_forwarded || 0);
  if (vf === 1) {
    lines.push(`🔴 هشدار: ویس این کاربر فوروارد شده است و احتمالاً از صدای شخص دیگری استفاده کرده (تقلب).\nفوروارد از: ${req.voice_forward_info || "نامشخص"}`);
  } else if (vf === 2) {
    lines.push("⚠️ توجه: ویس این کاربر فوروارد شده است، ولی از خود کاربر است.");
  }
  if (rejected) lines.push("🔴 هشدار: این کاربر قبلاً رد شده است.");
  const u = await getUser(env, req.user_id);
  if (u && Number(u.is_banned) === 1) lines.push("🔴 هشدار: این کاربر بن شده است.");
  return lines.join("\n");
}

async function getGroupId(env) {
  const v = await getSetting(env, "group_chat_id", "");
  return v ? v : null;
}

async function sendToGroup(env, text, extra) {
  try {
    const gid = await getGroupId(env);
    if (!gid) return;
    await sendMessage(env, gid, text, extra);
  } catch (e) {
    console.log("sendToGroup failed", e && e.message ? e.message : e);
  }
}

function buildMembershipSummary(req, imageCount, showStatus, warning) {
  return (
    (warning ? warning + "\n\n" : "") +
    `📋 درخواست عضویت Matrix\n\n` +
    `نام:\n${req.telegram_name || "-"}\n\n` +
    `Username:\n${req.username ? "@" + req.username : "-"}\n\n` +
    `ID:\n${req.user_id}\n\n` +
    `1- اسم گیم:\n${req.game_name}\n\n` +
    `2- اسم واقعی:\n${req.real_name}\n\n` +
    `3-سن:\n${req.age}\n\n` +
    `4 - آیا به صورت مداوم در دولت فعالیت دارید؟\n${req.government_activity}\n\n` +
    `5 - تصاویر:\n${imageCount} عکس ضمیمه شد\n\n` +
    `6 - معرف:\n${req.family_member ? req.family_member : "پاسخ داده نشد"}\n\n` +
    `7 - دلیل لیو / کیک:\n${req.previous_family_reason}\n\n` +
    `8 - Voice:\n${req.voice_file_id ? "ضمیمه شد (" + req.voice_duration + " ثانیه)" : "-"}\n\n` +
    (showStatus ? `وضعیت:\n${REQUEST_STATUS_FA[req.status] || req.status}\n\n` : "") +
    `درخواست عضویت شماره ${req.id}\n\n` +
    `تاریخ:\n${fmtDate(req.created_at)}`
  );
}

// Reads text / photo / voice from an incoming message.
function extractContent(message) {
  if (message.photo && message.photo.length) {
    return { kind: "photo", fileId: message.photo[message.photo.length - 1].file_id, text: (message.caption || "").trim() };
  }
  if (message.voice) {
    return { kind: "voice", fileId: message.voice.file_id, text: (message.caption || "").trim() };
  }
  const t = (message.text || "").trim();
  if (t) return { kind: "text", text: t };
  return null;
}

function contentLabel(c) {
  if (c.kind === "photo") return c.text ? `[عکس] ${c.text}` : "[عکس]";
  if (c.kind === "voice") return c.text ? `[ویس] ${c.text}` : "[ویس]";
  return c.text;
}

// Delivers one text/photo/voice item to ONE chat with a header line. `extra` (buttons) goes on the last message.
async function deliverContent(env, chatId, c, header, extra) {
  if (c.kind === "text") {
    return await sendMessage(env, chatId, `${header}\n\n${c.text}`, extra);
  }
  const full = c.text ? `${header}\n\n${c.text}` : header;
  const fits = full.length <= 1000;
  const caption = fits ? full : header;
  const media = c.kind === "photo"
    ? await sendPhoto(env, chatId, c.fileId, caption, fits ? extra : undefined)
    : await sendVoice(env, chatId, c.fileId, caption, fits ? extra : undefined);
  if (!fits && c.text) await sendMessage(env, chatId, c.text, extra);
  return media;
}

// Log copy for every admin (optionally skipping the admin who did the action).
async function logContentToAdmins(env, c, header, exceptId, extra) {
  const ids = await getAllAdminIds(env);
  for (const id of ids) {
    if (exceptId && String(id) === String(exceptId)) continue;
    await deliverContent(env, id, c, header, extra);
  }
}

const GROUP_REQUEST_WORDS = new Set(["درخواست", "درخواستها", "درخواستهای", "درخواستعضویت"]);
const GROUP_SUPPORT_WORDS = new Set(["پشتیبانی", "پیامپشتیبانی", "پیامهایپشتیبانی"]);

// "درخواست‌ها" / "درخواست ها" / arabic letters -> one comparable form
function normalizeWord(t) {
  return String(t || "")
    .replace(/[\u200c\u200d\u200e\u200f\s]+/g, "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک");
}

async function sendGroupRequestsPanel(env, chatId) {
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_requests WHERE status='OPEN'`).first();
  const total = totalRow ? totalRow.c : 0;
  if (!total) {
    await sendMessage(env, chatId, "درخواست چک‌نشده‌ای وجود ندارد ✅");
    return;
  }
  const rows = (await env.DB.prepare(`SELECT id, telegram_name, user_id, created_at FROM membership_requests WHERE status='OPEN' ORDER BY created_at LIMIT 30`).all()).results || [];
  const kb = rows.map((r) => [{ text: `${r.telegram_name || r.user_id} — ${fmtDate(r.created_at)}`, callback_data: `grq:${r.id}`, style: "primary" }]);
  await sendMessage(env, chatId, `📋 درخواست‌های چک‌نشده (${total})${total > 30 ? "\n۳۰ مورد اول نمایش داده می‌شود" : ""}\n\nروی هر کدام بزنید تا فرم کامل نمایش داده شود:`, inline(kb));
}

async function sendGroupSupportPanel(env, chatId) {
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) as c FROM support_tickets WHERE status='OPEN'`).first();
  const total = totalRow ? totalRow.c : 0;
  if (!total) {
    await sendMessage(env, chatId, "پیام پشتیبانی جواب‌داده‌نشده‌ای وجود ندارد ✅");
    return;
  }
  const rows = (await env.DB.prepare(`SELECT id, name, user_id, created_at FROM support_tickets WHERE status='OPEN' ORDER BY created_at LIMIT 30`).all()).results || [];
  const kb = rows.map((r) => [{ text: `${r.name || r.user_id} — ${fmtDate(r.created_at)}`, callback_data: `grs:${r.id}`, style: "primary" }]);
  await sendMessage(env, chatId, `📨 پیام‌های پشتیبانی جواب داده نشده (${total})${total > 30 ? "\n۳۰ مورد اول نمایش داده می‌شود" : ""}\n\nروی هر کدام بزنید تا پیام نمایش داده شود:`, inline(kb));
}

// Asks the admin for text/photo/voice. In a private chat the next message is the answer.
// In the family group the answer is the admin's REPLY to the prompt message (nothing else in the group is read).
async function promptAdminInput(env, cq, userId, chatId, state, text) {
  const inGroup = cq.message && cq.message.chat && cq.message.chat.type && cq.message.chat.type !== "private";
  if (!inGroup) {
    await setSession(env, userId, state, {});
    await sendMessage(env, chatId, text);
    return;
  }
  const groupText = text.replace(/\n\n\(برای لغو، \/start را بزنید\)/, "");
  const res = await sendMessage(env, chatId, `${groupText}\n\n↩️ روی همین پیام ریپلای کنید و جواب را بنویسید.`);
  const mid = res && res.result && res.result.message_id;
  await setSession(env, userId, state, { prompt_msg: mid, prompt_chat: String(chatId) });
}

function buildTicketSummary(ticket) {
  return (
    `نام: ${ticket.name || "-"}\n` +
    `Username: ${ticket.username ? "@" + ticket.username : "-"}\n` +
    `ID: ${ticket.user_id}\n\n` +
    `پیام:\n${ticket.message}\n\n` +
    `وضعیت: ${TICKET_STATUS_FA[ticket.status] || ticket.status}\n` +
    `تاریخ: ${fmtDate(ticket.created_at)}`
  );
}

// Everything that is the same for every recipient is loaded ONCE per request.
async function prepareRequestData(env, req) {
  const imgs = await env.DB.prepare(`SELECT file_id FROM membership_request_images WHERE request_id=? ORDER BY id`).bind(req.id).all();
  const prior = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_requests WHERE user_id=? AND status='REJECTED' AND id<>?`)
    .bind(String(req.user_id), req.id)
    .first();
  return {
    photos: (imgs.results || []).map((r) => r.file_id),
    priorRejections: prior ? prior.c : 0,
    warning: await buildUserWarnings(env, req),
  };
}

// Photos go out as albums (1 Telegram call per 10 photos instead of 1 per photo).
async function sendPhotoBatch(env, chatId, fileIds, caption) {
  for (let i = 0; i < fileIds.length; i += 10) {
    const chunk = fileIds.slice(i, i + 10);
    const cap = i === 0 ? caption : undefined;
    if (chunk.length === 1) {
      await sendPhoto(env, chatId, chunk[0], cap);
      continue;
    }
    const res = await tgApi(env, "sendMediaGroup", {
      chat_id: chatId,
      media: chunk.map((id, k) => ({ type: "photo", media: id, ...(k === 0 && cap ? { caption: cap } : {}) })),
    });
    if (!res || !res.ok) {
      // album failed: fall back to single photos so nothing is lost
      for (let k = 0; k < chunk.length; k++) await sendPhoto(env, chatId, chunk[k], k === 0 ? cap : undefined);
    }
  }
}

// Telegram refuses texts above 4096 characters: split long text, buttons go on the last part.
async function sendLongMessage(env, chatId, text, extra) {
  const MAX = 3900;
  if (text.length <= MAX) return await sendMessage(env, chatId, text, extra);
  const parts = [];
  let rest = text;
  while (rest.length > MAX) {
    let cut = rest.lastIndexOf("\n", MAX);
    if (cut < MAX / 2) cut = MAX;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  parts.push(rest);
  let last;
  for (let i = 0; i < parts.length; i++) {
    last = await sendMessage(env, chatId, parts[i], i === parts.length - 1 ? extra : undefined);
  }
  return last;
}

// Sends one request to ONE chat: photos -> voice -> form text (form is last/below).
async function sendMembershipRequestTo(env, chatId, req, opts) {
  const o = opts || {};
  const d = o.data || (await prepareRequestData(env, req));
  const warning = o.warning !== undefined ? o.warning : d.warning;
  await sendPhotoBatch(env, chatId, d.photos, `درخواست عضویت شماره ${req.id}`);
  if (req.voice_file_id) {
    const vf = Number(req.voice_forwarded || 0);
    const flag = vf === 1 ? "\n🔴 این ویس فوروارد شده است" : vf === 2 ? "\n⚠️ این ویس فوروارد شده است (از خود کاربر)" : "";
    await sendVoice(env, chatId, req.voice_file_id, `درخواست عضویت شماره ${req.id}${flag}`);
  }
  const rows = [];
  if (o.buttons) {
    if (req.status === "OPEN") {
      rows.push([{ text: "تایید", callback_data: `acc:${req.id}`, style: "success" }, { text: "رد", callback_data: `rej:${req.id}`, style: "danger" }]);
    }
    rows.push([{ text: "💬 پیام به درخواست‌دهنده", callback_data: `msgu:${req.id}`, style: "primary" }]);
    if (d.priorRejections > 0) {
      rows.push([{ text: "🔴 سوابق رد شدن", callback_data: `rejinfo:${req.id}`, style: "danger" }]);
    }
  }
  const kb = rows.length ? inline(rows) : undefined;
  await sendLongMessage(env, chatId, buildMembershipSummary(req, d.photos.length, !!o.showStatus, warning), kb);
}

// Called ONCE when the request is submitted. Admins and the family group are served IN PARALLEL,
// so one slow / failing chat can never cut the others (the group used to be last and got cut).
async function sendMembershipRequestToAdmins(env, requestId) {
  const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(requestId).first();
  if (!req) return;
  const data = await prepareRequestData(env, req);
  const jobs = (await getAllAdminIds(env)).map((id) => ({ chat: id, buttons: true }));
  const gid = await getGroupId(env);
  if (gid) jobs.push({ chat: gid, buttons: true });
  await Promise.allSettled(
    jobs.map(async (j) => {
      try {
        await sendMembershipRequestTo(env, j.chat, req, { buttons: j.buttons, showStatus: false, data });
      } catch (e) {
        console.log("request delivery failed for", j.chat, e && e.message ? e.message : e);
      }
    })
  );
}

// ============================================================
// MESSAGE HANDLER
// ============================================================

async function handleMessage(env, ctx, message) {
  const from = message.from;
  if (!from || from.is_bot) return;
  const userId = String(from.id);
  const chatId = message.chat.id;

  // Group / supergroup messages: the bot never chats there. Only the owner can (un)register the family group.
  if (message.chat.type !== "private") {
    const cmd = ((message.text || "").trim().split(/\s+/)[0] || "").split("@")[0];
    if ((cmd === "/setgroup" || cmd === "/unsetgroup") && (message.chat.type === "group" || message.chat.type === "supergroup")) {
      if (!(await isOwner(env, userId))) return;
      if (cmd === "/setgroup") {
        await setSetting(env, "group_chat_id", String(chatId));
        await auditLog(env, "GROUP_SET", userId, "", String(chatId), message.chat.title || "", "");
        await sendMessage(env, chatId, "✅ این گروه ثبت شد. از این به بعد درخواست‌های عضویت و پیام‌های پشتیبانی جدید اینجا هم ارسال می‌شود.");
      } else {
        await setSetting(env, "group_chat_id", "");
        await auditLog(env, "GROUP_UNSET", userId, "", String(chatId), message.chat.title || "", "");
        await sendMessage(env, chatId, "گروه از لیست ارسال حذف شد.");
      }
    }
    const gid = await getGroupId(env);
    // an admin's reply to one of the bot's prompts in the family group (reject reason, message to applicant, support reply)
    if (gid && String(chatId) === String(gid) && message.reply_to_message && (await isAdmin(env, userId))) {
      const sess = await getSession(env, userId);
      const d = sess.data || {};
      if (sess.state && d.prompt_msg && String(d.prompt_chat) === String(chatId) && Number(d.prompt_msg) === Number(message.reply_to_message.message_id)) {
        await handleStatefulMessage(env, ctx, message, userId, chatId, sess, true);
        return;
      }
    }
    // a bot admin writes a keyword inside the registered family group -> open a panel of buttons
    if (gid && String(chatId) === String(gid) && message.text && (await isAdmin(env, userId))) {
      const word = normalizeWord(message.text);
      if (GROUP_REQUEST_WORDS.has(word)) await sendGroupRequestsPanel(env, chatId);
      else if (GROUP_SUPPORT_WORDS.has(word)) await sendGroupSupportPanel(env, chatId);
    }
    return;
  }

  const { isNew } = await upsertUser(env, from);
  const admin = await isAdmin(env, userId);

  if (isNew && !admin) {
    const label = `این کاربر ربات رو استارت کرد\n\nنام:\n${[from.first_name, from.last_name].filter(Boolean).join(" ")}\nUsername:\n${from.username ? "@" + from.username : "-"}\nID:\n${userId}`;
    await notifyAdmins(env, label);
  }

  const userRow = await getUser(env, userId);
  if (userRow && userRow.is_banned && !admin) {
    return; // banned users get no response
  }

  const text = (message.text || "").trim();
  const session = await getSession(env, userId);

  // ---- /start ----
  if (text === "/start") {
    await clearSession(env, userId);
    await sendMessage(env, chatId, "به ربات Family Matrix خوش آمدید.", mainMenuKeyboard(admin));
    return;
  }

  // ---- state-driven input takes priority ----
  if (session.state) {
    if (await handleStatefulMessage(env, ctx, message, userId, chatId, session, admin)) return;
  }

  // ---- main menu ----
  if (text === BTN_SUPPORT) {
    await clearSession(env, userId);
    await setSession(env, userId, "support_wait_message", {});
    await sendMessage(env, chatId, MSG_SUPPORT_PROMPT, supportKeyboard());
    return;
  }

  if (text === BTN_MEMBERSHIP) {
    const enabled = (await getSetting(env, "membership_requests_enabled", "1")) === "1";
    if (!enabled) {
      const reason = await getSetting(env, "membership_disabled_reason", "");
      await sendMessage(env, chatId, `درخواست عضویت در حال حاضر غیرفعال است.\n\nدلیل:\n${reason || "نامشخص"}`);
      return;
    }
    const openReq = await env.DB.prepare(`SELECT id FROM membership_requests WHERE user_id=? AND status='OPEN'`).bind(userId).first();
    if (openReq) {
      await sendMessage(env, chatId, MSG_ALREADY_PENDING);
      return;
    }
    await startMembershipIntro(env, chatId);
    return;
  }

  if (text === BTN_ADMIN_PANEL) {
    if (!admin) return;
    await ensureAdminRow(env, userId, [from.first_name, from.last_name].filter(Boolean).join(" "));
    await sendAdminPanel(env, chatId, userId);
    return;
  }

  // fallback
  await sendMessage(env, chatId, "برای شروع از دکمه‌های زیر استفاده کنید.", mainMenuKeyboard(admin));
}

async function handleStatefulMessage(env, ctx, message, userId, chatId, session, admin) {
  const state = session.state;
  const data = session.data || {};
  const text = (message.text || "").trim();

  // a prompt that was opened in the family group is answered only there (by replying to it)
  if (data.prompt_msg && message.chat && message.chat.type === "private") {
    await clearSession(env, userId);
    return false;
  }
  // a menu button is never the reject reason / support reply
  if ((state.startsWith("admin_wait_reject_reason:") || state.startsWith("admin_wait_reply:")) && (text === BTN_SUPPORT || text === BTN_MEMBERSHIP || text === BTN_ADMIN_PANEL)) {
    await clearSession(env, userId);
    return false;
  }

  // ---- SUPPORT ----
  if (state === "support_wait_message") {
    if (text === BTN_BACK) {
      await clearSession(env, userId);
      await sendMessage(env, chatId, "به منوی اصلی بازگشتید.", mainMenuKeyboard(admin));
      return true;
    }
    if (text === BTN_SUPPORT || text === BTN_MEMBERSHIP || text === BTN_ADMIN_PANEL) {
      await clearSession(env, userId);
      return false; // a menu button is never a support message
    }
    if (!text) {
      await sendMessage(env, chatId, "لطفا پیام متنی ارسال کنید.");
      return true;
    }
    const user = await getUser(env, userId);
    const t = nowIso();
    const result = await env.DB.prepare(
      `INSERT INTO support_tickets (user_id, username, name, message, status, created_at, updated_at) VALUES (?,?,?,?, 'OPEN', ?, ?)`
    )
      .bind(userId, user ? user.username : "", user ? [user.first_name, user.last_name].filter(Boolean).join(" ") : "", text, t, t)
      .run();
    const ticketId = result.meta.last_row_id;
    await env.DB.prepare(`INSERT INTO support_messages (ticket_id, sender_type, sender_id, message, created_at) VALUES (?, 'user', ?, ?, ?)`)
      .bind(ticketId, userId, text, t)
      .run();
    await clearSession(env, userId);
    await sendMessage(env, chatId, "پیام شما دریافت شد و در اسرع وقت پاسخ داده می‌شود.", mainMenuKeyboard(admin));
    const ticketText = `پیام پشتیبانی جدید\n\nنام:\n${user ? [user.first_name, user.last_name].filter(Boolean).join(" ") : "-"}\nUsername:\n${user && user.username ? "@" + user.username : "-"}\nID:\n${userId}\n\nپیام:\n${text}`;
    await notifyAdmins(
      env,
      ticketText,
      inline([[{ text: "جواب دادن", callback_data: `supreply:${ticketId}`, style: "primary" }]])
    );
    await sendToGroup(env, ticketText, inline([[{ text: "جواب دادن", callback_data: `supreply:${ticketId}`, style: "primary" }]]));
    return true;
  }

  // ---- menu buttons in the middle of the membership form are not answers ----
  if (state.startsWith("mem_") && state !== "mem_confirm" && (text === BTN_SUPPORT || text === BTN_MEMBERSHIP || text === BTN_ADMIN_PANEL || text === BTN_BACK)) {
    await sendMessage(env, chatId, "شما وسط پر کردن فرم هستید. برای خروج از فرم، دکمه‌ی «انصراف» زیر سوال را بزنید.", memKb());
    return true;
  }

  // ---- MEMBERSHIP Q1-Q4, Q7 ----
  const simpleSteps = {
    mem_q1: { field: "game_name", next: "mem_q2", nextQ: Q.q2 },
    mem_q2: { field: "real_name", next: "mem_q3", nextQ: Q.q3 },
    mem_q3: { field: "age", next: "mem_q4", nextQ: Q.q4 },
    mem_q4: { field: "government_activity", next: "mem_q5_photos", nextQ: Q.q5 },
    mem_q7: { field: "previous_family_reason", next: "mem_q8", nextQ: Q.q8 },
  };
  if (simpleSteps[state]) {
    if (!text) {
      await sendMessage(env, chatId, "لطفا پاسخ خود را به صورت متن ارسال کنید.", memKb());
      return true;
    }
    const step = simpleSteps[state];
    data[step.field] = text;
    await sendMessage(env, chatId, "دریافت شد");
    if (step.next === "mem_q5_photos") data.photos = [];
    await setSession(env, userId, step.next, data);
    if (step.next === "mem_q5_photos") {
      await sendMessage(env, chatId, step.nextQ, memKb([[{ text: "ادامه ➡️", callback_data: "mem:photos:continue", style: "primary" }]]));
    } else {
      await sendMessage(env, chatId, step.nextQ, memKb());
    }
    return true;
  }

  // ---- MEMBERSHIP Q5 (photos) ----
  if (state === "mem_q5_photos") {
    if (message.photo && message.photo.length > 0) {
      const best = message.photo[message.photo.length - 1];
      await env.DB.prepare(`INSERT INTO membership_temp_photos (user_id, file_id, created_at) VALUES (?,?,?)`)
        .bind(String(userId), best.file_id, nowIso())
        .run();
      return true;
    }
    await sendMessage(env, chatId, "لطفا عکس ارسال کنید.", memKb([[{ text: "ادامه ➡️", callback_data: "mem:photos:continue", style: "primary" }]]));
    return true;
  }

  // ---- MEMBERSHIP Q6 (optional, text or skip button) ----
  if (state === "mem_q6") {
    if (!text) {
      await sendMessage(env, chatId, "لطفا پاسخ را به صورت متن ارسال کنید یا از دکمه رد شدن استفاده کنید.", memKb([[{ text: "رد شدن از این سوال", callback_data: "mem:q6:skip", style: "primary" }]]));
      return true;
    }
    data.family_member = text;
    await sendMessage(env, chatId, "دریافت شد");
    await setSession(env, userId, "mem_q7", data);
    await sendMessage(env, chatId, Q.q7, memKb());
    return true;
  }

  // ---- MEMBERSHIP Q8 (voice) ----
  if (state === "mem_q8") {
    if (!message.voice) {
      await sendMessage(env, chatId, "لطفا یک پیام صوتی (ویس) ارسال کنید.", memKb());
      return true;
    }
    const duration = message.voice.duration || 0;
    if (duration <= 5) {
      await sendMessage(env, chatId, "ویس شما باید بالای 5 ثانیه باشد. لطفا دوباره ارسال کنید.", memKb());
      return true;
    }
    data.voice_file_id = message.voice.file_id;
    data.voice_duration = duration;
    // a forwarded voice may be somebody else's voice (the user is not told)
    const fwd = detectForward(message, userId);
    data.voice_forwarded = fwd ? (fwd.self ? 2 : 1) : 0;
    data.voice_forward_info = fwd ? fwd.who : "";
    await setSession(env, userId, "mem_confirm", data);
    await sendFormPreview(env, chatId, userId, data);
    return true;
  }

  // ---- MEMBERSHIP: waiting for the user to confirm / edit the preview ----
  if (state === "mem_confirm") {
    await sendMessage(env, chatId, "لطفاً با دکمه‌های پیش‌نمایش، فرم را تأیید کنید، ویرایش کنید یا انصراف بدهید.");
    return true;
  }

  // ---- ADMIN: reply to support ticket ----
  if (state.startsWith("admin_wait_reply:")) {
    if (!admin) return true;
    const ticketId = state.split(":")[1];
    if (!text) {
      await sendMessage(env, chatId, "لطفا پاسخ را به صورت متن ارسال کنید.");
      return true;
    }
    const ticket = await env.DB.prepare(`SELECT * FROM support_tickets WHERE id=?`).bind(ticketId).first();
    if (!ticket) {
      await sendMessage(env, chatId, "این تیکت یافت نشد.");
      await clearSession(env, userId);
      return true;
    }
    const displayName = await getDisplayName(env, userId);
    await sendMessage(env, ticket.user_id, `ادمین ${displayName} به پیام شما پاسخ داد:\n\n${text}`);
    await env.DB.prepare(`UPDATE support_tickets SET status='ANSWERED', updated_at=? WHERE id=?`).bind(nowIso(), ticketId).run();
    await env.DB.prepare(`INSERT INTO support_messages (ticket_id, sender_type, sender_id, message, created_at) VALUES (?, 'admin', ?, ?, ?)`)
      .bind(ticketId, userId, text, nowIso())
      .run();
    await clearSession(env, userId);
    await sendMessage(env, chatId, "پاسخ ارسال شد.");
    await notifyAdmins(env, `ادمین ${displayName} به پیام پشتیبانی ${ticket.name || ticket.user_id} پاسخ داد\n\nپاسخ:\n${text}`);
    return true;
  }

  // ---- ADMIN: free message (text / photo / voice) to an applicant (no accept/reject) ----
  if (state.startsWith("admin_wait_msg_user:")) {
    if (!admin) return true;
    if (text === BTN_SUPPORT || text === BTN_MEMBERSHIP || text === BTN_ADMIN_PANEL) {
      await clearSession(env, userId);
      return false; // let the main menu handle the button
    }
    const mg = message.media_group_id || null;
    if (data.mg && data.mg !== mg) {
      await clearSession(env, userId);
      return false; // the album ended; this is a new message
    }
    const requestId = state.split(":")[1];
    const content = extractContent(message);
    if (!content) {
      await sendMessage(env, chatId, "لطفا متن، عکس یا ویس ارسال کنید.");
      return true;
    }
    const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!req) {
      await sendMessage(env, chatId, "درخواست یافت نشد.");
      await clearSession(env, userId);
      return true;
    }
    const displayName = await getDisplayName(env, userId);
    const sent = await deliverContent(
      env,
      req.user_id,
      content,
      `📩 پیام از طرف ادمین ${displayName} درباره‌ی درخواست عضویت شما:`,
      inline([[{ text: "پاسخ دادن", callback_data: `ureply:${requestId}`, style: "primary" }]])
    );
    if (mg) await setSession(env, userId, state, { ...data, mg });
    else await clearSession(env, userId);
    if (!sent || sent.ok === false) {
      await sendMessage(env, chatId, "ارسال نشد. احتمالاً کاربر ربات را بلاک کرده یا هنوز ربات را استارت نکرده است.");
      return true;
    }
    if (!data.mg) await sendMessage(env, chatId, "پیام برای درخواست‌دهنده ارسال شد.");
    await logContentToAdmins(env, content, `📝 لاگ: ادمین ${displayName} به ${req.telegram_name || req.user_id} (درخواست شماره ${requestId}) پیام داد:`, userId);
    await auditLog(env, "MSG_APPLICANT", userId, displayName, req.user_id, req.telegram_name, contentLabel(content));
    return true;
  }

  // ---- APPLICANT: reply (text / photo / voice) to an admin message -> all admins ----
  if (state.startsWith("user_wait_reply:")) {
    if (text === BTN_SUPPORT || text === BTN_MEMBERSHIP) {
      await clearSession(env, userId);
      return false; // let the main menu handle the button
    }
    const mg = message.media_group_id || null;
    if (data.mg && data.mg !== mg) {
      await clearSession(env, userId);
      return false; // the album ended; this is a new message
    }
    const requestId = state.split(":")[1];
    const content = extractContent(message);
    if (!content) {
      await sendMessage(env, chatId, "لطفا متن، عکس یا ویس ارسال کنید.");
      return true;
    }
    const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!req || String(req.user_id) !== userId) {
      await clearSession(env, userId);
      await sendMessage(env, chatId, "این درخواست یافت نشد.");
      return true;
    }
    if (mg) await setSession(env, userId, state, { mg });
    else await clearSession(env, userId);
    if (!data.mg) await sendMessage(env, chatId, "پاسخ شما برای ادمین‌ها ارسال شد.");
    await logContentToAdmins(
      env,
      content,
      `💬 پاسخ درخواست‌دهنده\n\nنام: ${req.telegram_name || "-"}\nUsername: ${req.username ? "@" + req.username : "-"}\nID: ${req.user_id}\nدرخواست عضویت شماره: ${req.id}`,
      null,
      inline([[{ text: "💬 پیام به درخواست‌دهنده", callback_data: `msgu:${req.id}`, style: "primary" }]])
    );
    return true;
  }

  // ---- ADMIN: reject reason ----
  if (state.startsWith("admin_wait_reject_reason:")) {
    if (!admin) return true;
    const requestId = state.split(":")[1];
    if (!text) {
      await sendMessage(env, chatId, "لطفا دلیل را به صورت متن ارسال کنید.");
      return true;
    }
    const displayName = await getDisplayName(env, userId);
    await clearSession(env, userId);
    await rejectRequest(env, { requestId, reason: text, userMessage: `فرم شما رد شد\n\nدلیل:\n${text}`, userId, displayName, chatId });
    return true;
  }

  // ---- ADMIN: user search ----
  if (state === "admin_wait_search") {
    if (!admin) return true;
    if (text === BTN_SUPPORT || text === BTN_MEMBERSHIP || text === BTN_ADMIN_PANEL) {
      await clearSession(env, userId);
      return false; // let the main menu handle the button
    }
    const q = text.replace(/^@/, "").trim();
    if (!q) {
      await sendMessage(env, chatId, "آیدی عددی یا یوزرنیم کاربر را به صورت متن ارسال کنید.");
      return true;
    }
    let targetId = null;
    if (/^\d+$/.test(q)) {
      targetId = q;
    } else {
      const byUser = await env.DB.prepare(`SELECT telegram_id FROM users WHERE LOWER(username)=LOWER(?)`).bind(q).first();
      if (byUser) {
        targetId = String(byUser.telegram_id);
      } else {
        const byReq = await env.DB.prepare(`SELECT user_id FROM membership_requests WHERE LOWER(username)=LOWER(?) ORDER BY id DESC LIMIT 1`).bind(q).first();
        if (byReq) targetId = String(byReq.user_id);
        else {
          const byTicket = await env.DB.prepare(`SELECT user_id FROM support_tickets WHERE LOWER(username)=LOWER(?) ORDER BY id DESC LIMIT 1`).bind(q).first();
          if (byTicket) targetId = String(byTicket.user_id);
        }
      }
    }
    const target = targetId ? await getUser(env, targetId) : null;
    const reqs = targetId
      ? (await env.DB.prepare(`SELECT id, status, created_at FROM membership_requests WHERE user_id=? ORDER BY id DESC`).bind(targetId).all()).results || []
      : [];
    const tickets = targetId
      ? (await env.DB.prepare(`SELECT id, status, message, created_at FROM support_tickets WHERE user_id=? ORDER BY id DESC`).bind(targetId).all()).results || []
      : [];
    await clearSession(env, userId);
    if (!target && reqs.length === 0 && tickets.length === 0) {
      await sendMessage(env, chatId, "کاربری با این مشخصات پیدا نشد.");
      return true;
    }
    const MAX_ROWS = 15;
    let out = `🔎 اطلاعات کاربر\n\n`;
    if (target) {
      const fullName = [target.first_name, target.last_name].filter(Boolean).join(" ");
      out +=
        `نام: ${fullName || "-"}\n` +
        `Username: ${target.username ? "@" + target.username : "-"}\n` +
        `ID: ${target.telegram_id}\n` +
        `تاریخ عضویت: ${fmtDate(target.created_at)}\n` +
        `وضعیت: ${Number(target.is_banned) === 1 ? "بن شده 🔴" : "بن نشده"}\n`;
    } else {
      out += `ID: ${targetId}\nاین کاربر در لیست کاربران ربات ثبت نشده است.\n`;
    }
    out += `\n📋 درخواست‌های عضویت (${reqs.length}):\n`;
    if (reqs.length === 0) out += `-\n`;
    for (const r of reqs.slice(0, MAX_ROWS)) {
      out += `#${r.id} — ${REQUEST_STATUS_FA[r.status] || r.status} — ${fmtDate(r.created_at)}\n`;
    }
    if (reqs.length > MAX_ROWS) out += `و ${reqs.length - MAX_ROWS} مورد دیگر\n`;
    out += `\n🎫 پیام‌های پشتیبانی (${tickets.length}):\n`;
    if (tickets.length === 0) out += `-\n`;
    for (const t of tickets.slice(0, MAX_ROWS)) {
      const preview = String(t.message || "").replace(/\s+/g, " ").slice(0, 40);
      out += `#${t.id} — ${TICKET_STATUS_FA[t.status] || t.status} — ${fmtDate(t.created_at)}\n«${preview}${String(t.message || "").length > 40 ? "…" : ""}»\n`;
    }
    if (tickets.length > MAX_ROWS) out += `و ${tickets.length - MAX_ROWS} مورد دیگر\n`;
    await sendMessage(env, chatId, out.slice(0, 4000));
    return true;
  }

  // ---- ADMIN: ban ----
  if (state === "admin_wait_ban_id") {
    if (!admin) return true;
    const targetId = text.replace(/[^0-9]/g, "");
    if (!targetId) {
      await sendMessage(env, chatId, "آیدی عددی معتبر ارسال کنید.");
      return true;
    }
    await env.DB.prepare(`UPDATE users SET is_banned=1, updated_at=? WHERE telegram_id=?`).bind(nowIso(), targetId).run();
    await clearSession(env, userId);
    const displayName = await getDisplayName(env, userId);
    await sendMessage(env, chatId, "کاربر بن شد.");
    await notifyAdmins(env, `ادمین ${displayName} کاربر ${targetId} را بن کرد`);
    await auditLog(env, "BAN", userId, displayName, targetId, "", "");
    return true;
  }

  // ---- ADMIN: unban ----
  if (state === "admin_wait_unban_id") {
    if (!admin) return true;
    const targetId = text.replace(/[^0-9]/g, "");
    if (!targetId) {
      await sendMessage(env, chatId, "آیدی عددی معتبر ارسال کنید.");
      return true;
    }
    await env.DB.prepare(`UPDATE users SET is_banned=0, updated_at=? WHERE telegram_id=?`).bind(nowIso(), targetId).run();
    await clearSession(env, userId);
    const displayName = await getDisplayName(env, userId);
    await sendMessage(env, chatId, "کاربر آنبن شد.");
    await notifyAdmins(env, `ادمین ${displayName} کاربر ${targetId} را آنبن کرد`);
    await auditLog(env, "UNBAN", userId, displayName, targetId, "", "");
    return true;
  }

  // ---- ADMIN: broadcast message ----
  if (state === "admin_wait_broadcast_message") {
    if (!admin) return true;
    if (!text) {
      await sendMessage(env, chatId, "لطفا متن پیام همگانی را ارسال کنید.");
      return true;
    }
    data.broadcast_message = text;
    await setSession(env, userId, "admin_wait_broadcast_confirm", data);
    await sendMessage(
      env,
      chatId,
      `پیش‌نمایش پیام همگانی:\n\n${text}`,
      inline([[{ text: "ارسال", callback_data: "bc:send", style: "success" }, { text: "لغو", callback_data: "bc:cancel", style: "danger" }]])
    );
    return true;
  }

  // ---- ADMIN: disable reason ----
  if (state === "admin_wait_disable_reason") {
    if (!admin) return true;
    if (!text) {
      await sendMessage(env, chatId, "لطفا دلیل را ارسال کنید.");
      return true;
    }
    await setSetting(env, "membership_requests_enabled", "0");
    await setSetting(env, "membership_disabled_reason", text);
    await clearSession(env, userId);
    const displayName = await getDisplayName(env, userId);
    await sendMessage(env, chatId, "درخواست عضویت غیرفعال شد.");
    await notifyAdmins(env, `ادمین ${displayName} درخواست عضویت را غیرفعال کرد\n\nدلیل:\n${text}`);
    await auditLog(env, "MEMBERSHIP_DISABLE", userId, displayName, "", "", text);
    return true;
  }

  // ---- ADMIN: add admin ----
  if (state === "admin_wait_add_admin_id") {
    if (!(await isOwner(env, userId))) return true;
    const targetId = text.replace(/[^0-9]/g, "");
    if (!targetId) {
      await sendMessage(env, chatId, "آیدی عددی معتبر ارسال کنید.");
      return true;
    }
    const existing = await env.DB.prepare(`SELECT telegram_id FROM admins WHERE telegram_id=?`).bind(targetId).first();
    if (existing) {
      await sendMessage(env, chatId, "این کاربر از قبل ادمین است.");
      await clearSession(env, userId);
      return true;
    }
    await env.DB.prepare(`INSERT INTO admins (telegram_id, role, display_name, created_at) VALUES (?, 'ADMIN', ?, ?)`)
      .bind(targetId, targetId, nowIso())
      .run();
    await clearSession(env, userId);
    const displayName = await getDisplayName(env, userId);
    await sendMessage(env, chatId, "ادمین جدید اضافه شد.");
    await notifyAdmins(env, `مالک ${displayName} کاربر ${targetId} را به عنوان ادمین اضافه کرد`);
    await auditLog(env, "ADMIN_ADD", userId, displayName, targetId, "", "");
    return true;
  }

  // ---- ADMIN: remove admin ----
  if (state === "admin_wait_remove_admin_id") {
    if (!(await isOwner(env, userId))) return true;
    const targetId = text.replace(/[^0-9]/g, "");
    if (!targetId) {
      await sendMessage(env, chatId, "آیدی عددی معتبر ارسال کنید.");
      return true;
    }
    if (await isOwner(env, targetId)) {
      await sendMessage(env, chatId, "نمی‌توانید مالک را حذف کنید.");
      await clearSession(env, userId);
      return true;
    }
    const del = await env.DB.prepare(`DELETE FROM admins WHERE telegram_id=?`).bind(targetId).run();
    await clearSession(env, userId);
    if (!del.meta.changes) {
      await sendMessage(env, chatId, "این کاربر ادمین نبود.");
      return true;
    }
    const displayName = await getDisplayName(env, userId);
    await sendMessage(env, chatId, "ادمین حذف شد.");
    await notifyAdmins(env, `مالک ${displayName} کاربر ${targetId} را از لیست ادمین‌ها حذف کرد`);
    await auditLog(env, "ADMIN_REMOVE", userId, displayName, targetId, "", "");
    return true;
  }

  // ---- ADMIN: display name change ----
  if (state === "admin_wait_name_change") {
    if (!admin) return true;
    if (!text) {
      await sendMessage(env, chatId, "لطفا نام نمایشی جدید را ارسال کنید.");
      return true;
    }
    await ensureAdminRow(env, userId);
    const oldName = await getDisplayName(env, userId);
    await env.DB.prepare(`UPDATE admins SET display_name=? WHERE telegram_id=?`).bind(text, userId).run();
    await clearSession(env, userId);
    await sendMessage(env, chatId, "نام نمایشی شما بروزرسانی شد.");
    await notifyAdmins(env, `ادمین ${oldName} نام نمایشی خود را به ${text} تغییر داد`);
    await auditLog(env, "ADMIN_NAME_CHANGE", userId, text, userId, oldName, "");
    return true;
  }

  return false;
}

// ============================================================
// ADMIN PANEL
// ============================================================

async function sendAdminPanel(env, chatId, userId) {
  const owner = await isOwner(env, userId);
  const rows = [
    [{ text: "بن کاربر", callback_data: "adm:ban", style: "danger" }, { text: "آنبن کاربر", callback_data: "adm:unban", style: "success" }],
    [{ text: "پیام همگانی", callback_data: "adm:broadcast", style: "primary" }],
    [{ text: "تغییرات ربات", callback_data: "adm:settings", style: "primary" }],
    [{ text: "تغییر اسم ادمین", callback_data: "adm:namechange", style: "primary" }],
    [{ text: "درخواست های جواب داده نشده", callback_data: "adm:unanswered_mem", style: "primary" }],
    [{ text: "پیام پشتیبانی های جواب داده نشده", callback_data: "adm:unanswered_sup", style: "primary" }],
    [{ text: "جستجوی کاربر", callback_data: "adm:search", style: "primary" }],
    [{ text: "خالی کردن درخواست ها و پیام های پشتیبانی", callback_data: "adm:clear", style: "danger" }],
    [{ text: "لیست ادمین‌ها", callback_data: "adm:adminlist", style: "primary" }],
  ];
  if (owner) {
    rows.push([{ text: "افزودن ادمین", callback_data: "adm:addadmin", style: "success" }, { text: "حذف ادمین", callback_data: "adm:removeadmin", style: "danger" }]);
  }
  if (owner) rows.push([{ text: "ریست", callback_data: "adm:reset", style: "danger" }]);
  await sendMessage(env, chatId, "پنل مدیریت:", inline(rows));
}

// ============================================================
// CALLBACK HANDLER
// ============================================================

async function handleCallback(env, ctx, cq) {
  const from = cq.from;
  const userId = String(from.id);
  const chatId = cq.message ? cq.message.chat.id : from.id;
  const data = cq.data || "";

  const userRow = await getUser(env, userId);
  const admin = await isAdmin(env, userId);
  if (userRow && userRow.is_banned && !admin) {
    await answerCallback(env, cq.id, "دسترسی ندارید.", true);
    return;
  }

  // ---- applicant replies to an admin message (any user, must own the request) ----
  if (data.startsWith("ureply:")) {
    const requestId = data.split(":")[1];
    const ownReq = await env.DB.prepare(`SELECT user_id FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!ownReq || String(ownReq.user_id) !== userId) {
      await answerCallback(env, cq.id, "دسترسی ندارید.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await setSession(env, userId, `user_wait_reply:${requestId}`, {});
    await sendMessage(env, chatId, "پاسخ خود را ارسال کنید (متن، عکس یا ویس).\n\n(برای لغو، /start را بزنید)");
    return;
  }

  // ---- membership form callbacks (any user) ----
  if (data === "sup:back") {
    const session = await getSession(env, userId);
    if (session.state === "support_wait_message") {
      await clearSession(env, userId);
    }
    await answerCallback(env, cq.id);
    await sendMessage(env, chatId, "به منوی اصلی بازگشتید.", mainMenuKeyboard(admin));
    return;
  }

  if (data === "mem:accept") {
    await answerCallback(env, cq.id);
    const openReq = await env.DB.prepare(`SELECT id FROM membership_requests WHERE user_id=? AND status='OPEN'`).bind(userId).first();
    if (openReq) {
      await sendMessage(env, chatId, MSG_ALREADY_PENDING);
      return;
    }
    await beginMembershipForm(env, userId);
    return;
  }

  if (data === "mem:photos:continue") {
    const session = await getSession(env, userId);
    if (session.state !== "mem_q5_photos") {
      await answerCallback(env, cq.id);
      return;
    }
    const photoCount = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_temp_photos WHERE user_id=?`).bind(userId).first();
    if (!photoCount || photoCount.c === 0) {
      await answerCallback(env, cq.id, "لطفا حداقل یک عکس ارسال کنید.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await sendMessage(env, chatId, "دریافت شد");
    await setSession(env, userId, "mem_q6", session.data);
    await sendMessage(env, chatId, Q.q6, memKb([[{ text: "رد شدن از این سوال", callback_data: "mem:q6:skip", style: "primary" }]]));
    return;
  }

  if (data === "mem:q6:skip") {
    const session = await getSession(env, userId);
    if (session.state !== "mem_q6") {
      await answerCallback(env, cq.id);
      return;
    }
    await answerCallback(env, cq.id);
    session.data.family_member = "";
    await setSession(env, userId, "mem_q7", session.data);
    await sendMessage(env, chatId, Q.q7, memKb());
    return;
  }

  // ---- cancel the membership form (any step) ----
  if (data === "mem:cancel") {
    const session = await getSession(env, userId);
    await answerCallback(env, cq.id);
    if (!session.state || !String(session.state).startsWith("mem_")) {
      await sendMessage(env, chatId, "این فرم دیگر فعال نیست.", mainMenuKeyboard(admin));
      return;
    }
    await env.DB.prepare(`DELETE FROM membership_temp_photos WHERE user_id=?`).bind(userId).run();
    await clearSession(env, userId);
    await sendMessage(env, chatId, "فرم درخواست عضویت لغو شد. هر زمان خواستید می‌توانید دوباره از بخش «درخواست عضویت» شروع کنید.", mainMenuKeyboard(admin));
    return;
  }

  // ---- final confirmation of the previewed form ----
  if (data === "mem:submit") {
    const session = await getSession(env, userId);
    if (session.state !== "mem_confirm") {
      await answerCallback(env, cq.id, "این فرم دیگر فعال نیست.", true);
      return;
    }
    const openReq = await env.DB.prepare(`SELECT id FROM membership_requests WHERE user_id=? AND status='OPEN'`).bind(userId).first();
    if (openReq) {
      await answerCallback(env, cq.id);
      await clearSession(env, userId);
      await sendMessage(env, chatId, MSG_ALREADY_PENDING);
      return;
    }
    await answerCallback(env, cq.id);
    const user = await getUser(env, userId);
    const requestId = await submitMembershipRequest(env, userId, user, session.data);
    await clearSession(env, userId);
    await sendMessage(env, chatId, MSG_FORM_DONE);
    await sendMembershipRequestToAdmins(env, requestId);
    return;
  }

  // ---- edit: start the form again from question 1 ----
  if (data === "mem:edit") {
    const session = await getSession(env, userId);
    if (session.state !== "mem_confirm") {
      await answerCallback(env, cq.id, "این فرم دیگر فعال نیست.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await sendMessage(env, chatId, "برای ویرایش، فرم را از سوال اول دوباره پر کنید.");
    await beginMembershipForm(env, userId);
    return;
  }

  // ---- everything below requires admin ----
  if (data.startsWith("adm:") || data.startsWith("acc:") || data.startsWith("rej:") || data.startsWith("rejr:") || data.startsWith("rejo:") || data.startsWith("supreply:") ||
      data.startsWith("grq:") || data.startsWith("grs:") || data.startsWith("msgu:") || data.startsWith("rejinfo:") || data.startsWith("panel:") || data.startsWith("supview:") || data.startsWith("admview:") || data.startsWith("adminview:") || data.startsWith("bc:")) {
    if (!admin) {
      await answerCallback(env, cq.id, "شما دسترسی ادمین ندارید.", true);
      return;
    }
  }

  await ensureAdminRow(env, userId, [from.first_name, from.last_name].filter(Boolean).join(" "));
  const displayName = await getDisplayName(env, userId);

  // ---- accept / reject ----
  if (data.startsWith("acc:")) {
    const requestId = data.split(":")[1];
    await answerCallback(env, cq.id);
    const upd = await env.DB.prepare(
      `UPDATE membership_requests SET status='APPROVED', reviewed_at=?, reviewed_by=?, updated_at=? WHERE id=? AND status='OPEN'`
    )
      .bind(nowIso(), userId, nowIso(), requestId)
      .run();
    if (!upd.meta.changes) {
      await sendMessage(env, chatId, MSG_ALREADY_REVIEWED);
      return;
    }
    const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(requestId).first();
    await sendMessage(env, req.user_id, MSG_APPROVED_USER);
    const log = `ادمین ${displayName} درخواست ${req.telegram_name || req.user_id} رو برای ورود به فمیلی قبول کرد`;
    const gid = await getGroupId(env);
    const inGroup = gid && String(chatId) === String(gid);
    await sendMessage(env, chatId, inGroup ? log : "درخواست تایید شد.");
    await notifyAdmins(env, log);
    if (gid && !inGroup) await sendToGroup(env, log);
    await auditLog(env, "ACCEPT", userId, displayName, req.user_id, req.telegram_name, "");
    return;
  }

  if (data.startsWith("rej:")) {
    const requestId = data.split(":")[1];
    const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!req || req.status !== "OPEN") {
      await answerCallback(env, cq.id, MSG_ALREADY_REVIEWED, true);
      return;
    }
    await answerCallback(env, cq.id);
    const rows = REJECT_PRESETS.map((x, i) => [{ text: x.label, callback_data: `rejr:${requestId}:${i}`, style: "danger" }]);
    rows.push([{ text: "دلیل دیگر", callback_data: `rejo:${requestId}`, style: "primary" }]);
    await sendMessage(env, chatId, "دلیل رد را انتخاب کنید:", inline(rows));
    return;
  }

  // ready-made reason chosen -> reject at once
  if (data.startsWith("rejr:")) {
    const [, requestId, idx] = data.split(":");
    const preset = REJECT_PRESETS[Number(idx)];
    const req = await env.DB.prepare(`SELECT status FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!preset || !req || req.status !== "OPEN") {
      await answerCallback(env, cq.id, MSG_ALREADY_REVIEWED, true);
      return;
    }
    await answerCallback(env, cq.id);
    try {
      await tgApi(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
    } catch (e) {}
    await rejectRequest(env, { requestId, reason: preset.reason, userMessage: presetRejectMessage(preset.reason), userId, displayName, chatId });
    return;
  }

  // "other reason" -> the admin writes it (private chat: next message, group: reply to the prompt)
  if (data.startsWith("rejo:")) {
    const requestId = data.split(":")[1];
    const req = await env.DB.prepare(`SELECT status FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!req || req.status !== "OPEN") {
      await answerCallback(env, cq.id, MSG_ALREADY_REVIEWED, true);
      return;
    }
    await answerCallback(env, cq.id);
    try {
      await tgApi(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
    } catch (e) {}
    await promptAdminInput(env, cq, userId, chatId, `admin_wait_reject_reason:${requestId}`, MSG_REJECT_REASON_PROMPT);
    return;
  }

  // ---- family group panel: show a request / support message in full (read-only copy) ----
  if (data.startsWith("grq:")) {
    const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(data.split(":")[1]).first();
    if (!req) {
      await answerCallback(env, cq.id, "درخواست یافت نشد.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await sendMembershipRequestTo(env, chatId, req, { buttons: true, showStatus: req.status !== "OPEN" });
    return;
  }
  if (data.startsWith("grs:")) {
    const ticket = await env.DB.prepare(`SELECT * FROM support_tickets WHERE id=?`).bind(data.split(":")[1]).first();
    if (!ticket) {
      await answerCallback(env, cq.id, "پیام یافت نشد.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await sendLongMessage(
      env,
      chatId,
      buildTicketSummary(ticket),
      ticket.status === "OPEN" ? inline([[{ text: "جواب دادن", callback_data: `supreply:${ticket.id}`, style: "primary" }]]) : undefined
    );
    return;
  }

  // ---- rejection history of the applicant ----
  if (data.startsWith("rejinfo:")) {
    const requestId = data.split(":")[1];
    const cur = await env.DB.prepare(`SELECT user_id, telegram_name FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!cur) {
      await answerCallback(env, cq.id, "درخواست یافت نشد.", true);
      return;
    }
    await answerCallback(env, cq.id);
    const prev =
      (
        await env.DB.prepare(
          `SELECT id, reject_reason, reviewed_by, reviewed_at FROM membership_requests WHERE user_id=? AND status='REJECTED' AND id<>? ORDER BY id DESC`
        )
          .bind(String(cur.user_id), requestId)
          .all()
      ).results || [];
    let out = `🔴 سوابق رد شدن ${cur.telegram_name || cur.user_id}\n\nتعداد رد شدن‌ها: ${prev.length}\n\n`;
    if (prev.length === 0) out += "سابقه‌ای پیدا نشد.\n";
    for (const r of prev.slice(0, 5)) {
      const by = r.reviewed_by ? await getDisplayName(env, r.reviewed_by) : "نامشخص";
      out += `ادمین ${by} به دلیل «${r.reject_reason || "نامشخص"}» قبلا این کاربر رو رد کرده بود\n(درخواست شماره ${r.id} — ${fmtDate(r.reviewed_at)})\n\n`;
    }
    if (prev.length > 5) out += `و ${prev.length - 5} مورد قدیمی‌تر\n`;
    await sendMessage(env, chatId, out.slice(0, 4000), inline([[{ text: "تایید ✅", callback_data: "panel:close", style: "success" }]]));
    return;
  }
  if (data === "panel:close") {
    await answerCallback(env, cq.id);
    try {
      await tgApi(env, "deleteMessage", { chat_id: chatId, message_id: cq.message.message_id });
    } catch (e) {}
    return;
  }

  // ---- message the applicant (works for any request status) ----
  if (data.startsWith("msgu:")) {
    const requestId = data.split(":")[1];
    const req = await env.DB.prepare(`SELECT id, telegram_name, user_id FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!req) {
      await answerCallback(env, cq.id, "درخواست یافت نشد.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await promptAdminInput(env, cq, userId, chatId, `admin_wait_msg_user:${requestId}`, `پیام خود را برای ${req.telegram_name || req.user_id} ارسال کنید (متن، عکس یا ویس).\n\n(برای لغو، /start را بزنید)`);
    return;
  }

  // ---- support reply ----
  if (data.startsWith("supreply:")) {
    const ticketId = data.split(":")[1];
    await answerCallback(env, cq.id);
    await promptAdminInput(env, cq, userId, chatId, `admin_wait_reply:${ticketId}`, "لطفا پاسخ خود را ارسال کنید.");
    return;
  }

  // ---- admin panel top level ----
  if (data === "adm:search") {
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_search", {});
    await sendMessage(env, chatId, "آیدی عددی یا یوزرنیم کاربر را ارسال کنید.");
    return;
  }
  if (data === "adm:ban") {
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_ban_id", {});
    await sendMessage(env, chatId, "آیدی عددی تلگرام کاربر را ارسال کنید.");
    return;
  }
  if (data === "adm:unban") {
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_unban_id", {});
    await sendMessage(env, chatId, "آیدی عددی تلگرام کاربر را ارسال کنید.");
    return;
  }
  if (data === "adm:broadcast") {
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_broadcast_message", {});
    await sendMessage(env, chatId, "متن پیام همگانی را ارسال کنید.");
    return;
  }
  if (data === "adm:settings") {
    await answerCallback(env, cq.id);
    await sendMessage(
      env,
      chatId,
      "تغییرات ربات:",
      inline([[{ text: "فعال کردن درخواست عضویت", callback_data: "adm:settings:enable", style: "success" }], [{ text: "غیرفعال کردن درخواست عضویت", callback_data: "adm:settings:disable", style: "danger" }]])
    );
    return;
  }
  if (data === "adm:settings:enable") {
    await answerCallback(env, cq.id);
    await setSetting(env, "membership_requests_enabled", "1");
    await setSetting(env, "membership_disabled_reason", "");
    await sendMessage(env, chatId, "فعال شد.");
    await notifyAdmins(env, `ادمین ${displayName} درخواست عضویت را فعال کرد`);
    await auditLog(env, "MEMBERSHIP_ENABLE", userId, displayName, "", "", "");
    return;
  }
  if (data === "adm:settings:disable") {
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_disable_reason", {});
    await sendMessage(env, chatId, MSG_DISABLE_REASON_PROMPT);
    return;
  }
  if (data === "adm:namechange") {
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_name_change", {});
    await sendMessage(env, chatId, "نام نمایشی جدید را ارسال کنید.");
    return;
  }
  if (data === "adm:unanswered_mem") {
    await answerCallback(env, cq.id);
    const rows = await env.DB.prepare(`SELECT id, telegram_name, user_id FROM membership_requests WHERE status='OPEN' ORDER BY created_at LIMIT 30`).all();
    const list = rows.results || [];
    if (list.length === 0) {
      await sendMessage(env, chatId, "درخواستی وجود ندارد.");
      return;
    }
    const kb = list.map((r) => [{ text: `درخواست ${r.telegram_name || r.user_id} #${r.id}`, callback_data: `admview:${r.id}`, style: "primary" }]);
    await sendMessage(env, chatId, "درخواست‌های جواب داده نشده:", inline(kb));
    return;
  }
  if (data === "adm:unanswered_sup") {
    await answerCallback(env, cq.id);
    const rows = await env.DB.prepare(`SELECT id, name, user_id FROM support_tickets WHERE status='OPEN' ORDER BY created_at LIMIT 30`).all();
    const list = rows.results || [];
    if (list.length === 0) {
      await sendMessage(env, chatId, "پیامی وجود ندارد.");
      return;
    }
    const kb = list.map((r) => [{ text: `پیام ${r.name || r.user_id} #${r.id}`, callback_data: `supview:${r.id}`, style: "primary" }]);
    await sendMessage(env, chatId, "پیام‌های پشتیبانی جواب داده نشده:", inline(kb));
    return;
  }
  if (data === "adm:adminlist") {
    await answerCallback(env, cq.id);
    const adminRows = await env.DB.prepare(
      `SELECT a.telegram_id AS telegram_id, a.role AS role, a.display_name AS display_name,
              u.username AS username, u.first_name AS first_name, u.last_name AS last_name
       FROM admins a LEFT JOIN users u ON u.telegram_id = a.telegram_id
       ORDER BY a.created_at`
    ).all();
    const admins = adminRows.results || [];
    const ownerId = env.OWNER_TELEGRAM_ID;
    const rows = [];
    if (ownerId) {
      const ownerUser = await env.DB.prepare(`SELECT username, first_name, last_name FROM users WHERE telegram_id=?`).bind(String(ownerId)).first();
      const ownerName = ownerUser ? [ownerUser.first_name, ownerUser.last_name].filter(Boolean).join(" ") || (ownerUser.username ? "@" + ownerUser.username : String(ownerId)) : String(ownerId);
      rows.push([{ text: `👑 ${ownerName}`, callback_data: `adminview:${ownerId}`, style: "primary" }]);
    }
    for (const a of admins) {
      if (String(a.telegram_id) === String(ownerId)) continue;
      const name = [a.first_name, a.last_name].filter(Boolean).join(" ") || (a.username ? "@" + a.username : String(a.telegram_id));
      rows.push([{ text: `🛡 ${name}`, callback_data: `adminview:${a.telegram_id}`, style: "primary" }]);
    }
    if (rows.length === 0) {
      await sendMessage(env, chatId, "ادمینی ثبت نشده.");
      return;
    }
    await sendMessage(env, chatId, "📋 لیست ادمین‌ها\n\nروی هرکدوم بزنید تا مشخصات و آمارش نشون داده بشه:", inline(rows));
    return;
  }
  if (data.startsWith("adminview:")) {
    const targetId = data.split(":")[1];
    await answerCallback(env, cq.id);
    const targetUser = await env.DB.prepare(`SELECT username, first_name, last_name FROM users WHERE telegram_id=?`).bind(targetId).first();
    const targetAdmin = await env.DB.prepare(`SELECT display_name FROM admins WHERE telegram_id=?`).bind(targetId).first();
    const isTargetOwner = String(targetId) === String(env.OWNER_TELEGRAM_ID);
    const name = targetUser ? [targetUser.first_name, targetUser.last_name].filter(Boolean).join(" ") || "-" : "-";
    const username = targetUser && targetUser.username ? "@" + targetUser.username : "-";
    const adminName = isTargetOwner ? "Owner" : (targetAdmin ? targetAdmin.display_name || "-" : "-");
    const approved = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_requests WHERE reviewed_by=? AND status='APPROVED'`).bind(targetId).first();
    const rejected = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_requests WHERE reviewed_by=? AND status='REJECTED'`).bind(targetId).first();
    const answeredTickets = await env.DB.prepare(`SELECT COUNT(DISTINCT ticket_id) as c FROM support_messages WHERE sender_type='admin' AND sender_id=?`).bind(targetId).first();
    const summary = `${isTargetOwner ? "👑" : "🛡"} مشخصات ادمین\n\nنام تلگرام: ${name}\nیوزرنیم: ${username}\nآیدی عددی: ${targetId}\nنام ادمینی در ربات: ${adminName}\n\n📊 آمار\n✅ درخواست‌های تایید شده: ${approved ? approved.c : 0}\n❌ درخواست‌های رد شده: ${rejected ? rejected.c : 0}\n💬 تیکت‌های پشتیبانی جواب‌داده‌شده: ${answeredTickets ? answeredTickets.c : 0}`;
    await sendMessage(env, chatId, summary, inline([[{ text: "بازگشت به لیست ادمین‌ها", callback_data: "adm:adminlist", style: "primary" }]]));
    return;
  }
  if (data.startsWith("admview:")) {
    const requestId = data.split(":")[1];
    await answerCallback(env, cq.id);
    const req = await env.DB.prepare(`SELECT * FROM membership_requests WHERE id=?`).bind(requestId).first();
    if (!req) {
      await sendMessage(env, chatId, "یافت نشد.");
      return;
    }
    // Only to the admin who pressed the button (chatId), never to the group.
    await sendMembershipRequestTo(env, chatId, req, { buttons: true, showStatus: true });
    return;
  }
  if (data.startsWith("supview:")) {
    const ticketId = data.split(":")[1];
    await answerCallback(env, cq.id);
    const ticket = await env.DB.prepare(`SELECT * FROM support_tickets WHERE id=?`).bind(ticketId).first();
    if (!ticket) {
      await sendMessage(env, chatId, "یافت نشد.");
      return;
    }
    const summary = buildTicketSummary(ticket);
    await sendMessage(env, chatId, summary, ticket.status === "OPEN" ? inline([[{ text: "جواب دادن", callback_data: `supreply:${ticket.id}`, style: "primary" }]]) : undefined);
    return;
  }
  if (data === "adm:clear") {
    await answerCallback(env, cq.id);
    await sendMessage(env, chatId, "آیا مطمئن هستید؟ لیست درخواست‌ها و پیام‌های در انتظار بازسازی می‌شود (هیچ داده تاریخی حذف نمی‌شود).", inline([[{ text: "بله", callback_data: "adm:clear:confirm", style: "danger" }, { text: "لغو", callback_data: "adm:clear:cancel", style: "primary" }]]));
    return;
  }
  if (data === "adm:clear:cancel") {
    await answerCallback(env, cq.id, "لغو شد.");
    return;
  }
  if (data === "adm:clear:confirm") {
    await answerCallback(env, cq.id);
    const pendingRequests = await env.DB.prepare(`SELECT id FROM membership_requests WHERE status='OPEN'`).all();
    const requestIds = (pendingRequests.results || []).map((r) => r.id);
    for (const id of requestIds) {
      await env.DB.prepare(`DELETE FROM membership_request_images WHERE request_id=?`).bind(id).run();
    }
    await env.DB.prepare(`DELETE FROM membership_requests WHERE status='OPEN'`).run();
    const pendingTickets = await env.DB.prepare(`SELECT id FROM support_tickets WHERE status='OPEN'`).all();
    const ticketIds = (pendingTickets.results || []).map((r) => r.id);
    for (const id of ticketIds) {
      await env.DB.prepare(`DELETE FROM support_messages WHERE ticket_id=?`).bind(id).run();
    }
    await env.DB.prepare(`DELETE FROM support_tickets WHERE status='OPEN'`).run();
    await sendMessage(env, chatId, `انجام شد. ${requestIds.length} درخواست عضویت و ${ticketIds.length} پیام پشتیبانی در انتظار حذف شد.`);
    await notifyAdmins(env, `ادمین ${displayName} لیست درخواست‌ها و پیام‌های در انتظار را پاک کرد (${requestIds.length} درخواست، ${ticketIds.length} پیام)`);
    await auditLog(env, "CLEAR", userId, displayName, "", "", `requests:${requestIds.length} tickets:${ticketIds.length}`);
    return;
  }
  if (data === "adm:reset") {
    if (!(await isOwner(env, userId))) {
      await answerCallback(env, cq.id, "فقط مالک می‌تواند ریست کند.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await sendMessage(env, chatId, "آیا مطمئن هستید؟ این عملیات تمام درخواست‌ها و پیام‌های پشتیبانی را پاک می‌کند. لیست کاربران و بن‌شده‌ها پاک نمی‌شود.", inline([[{ text: "بله، ادامه", callback_data: "adm:reset:confirm1", style: "danger" }, { text: "لغو", callback_data: "adm:reset:cancel", style: "primary" }]]));
    return;
  }
  if (data === "adm:reset:cancel") {
    await answerCallback(env, cq.id, "لغو شد.");
    return;
  }
  if (data === "adm:reset:confirm1") {
    if (!(await isOwner(env, userId))) {
      await answerCallback(env, cq.id, "فقط مالک می‌تواند ریست کند.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await sendMessage(env, chatId, "این عملیات غیرقابل بازگشت است. تایید نهایی؟", inline([[{ text: "تایید نهایی", callback_data: "adm:reset:confirm2", style: "danger" }, { text: "لغو", callback_data: "adm:reset:cancel", style: "primary" }]]));
    return;
  }
  if (data === "adm:reset:confirm2") {
    if (!(await isOwner(env, userId))) {
      await answerCallback(env, cq.id, "فقط مالک می‌تواند ریست کند.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await performReset(env);
    await sendMessage(env, chatId, "دریافت شد و ربات ریست شد");
    await auditLog(env, "RESET", userId, displayName, "", "", "");
    return;
  }

  if (data === "adm:addadmin") {
    if (!(await isOwner(env, userId))) {
      await answerCallback(env, cq.id, "فقط مالک می‌تواند ادمین اضافه کند.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_add_admin_id", {});
    await sendMessage(env, chatId, "آیدی عددی تلگرام کاربری که می‌خواهید ادمین شود را ارسال کنید.");
    return;
  }
  if (data === "adm:removeadmin") {
    if (!(await isOwner(env, userId))) {
      await answerCallback(env, cq.id, "فقط مالک می‌تواند ادمین حذف کند.", true);
      return;
    }
    await answerCallback(env, cq.id);
    await setSession(env, userId, "admin_wait_remove_admin_id", {});
    await sendMessage(env, chatId, "آیدی عددی تلگرام ادمینی که می‌خواهید حذف کنید را ارسال کنید.");
    return;
  }

  // ---- broadcast confirm ----
  if (data === "bc:cancel") {
    await answerCallback(env, cq.id, "لغو شد.");
    await clearSession(env, userId);
    return;
  }
  if (data === "bc:send") {
    const session = await getSession(env, userId);
    const msg = session.data && session.data.broadcast_message;
    if (!msg) {
      await answerCallback(env, cq.id);
      return;
    }
    await answerCallback(env, cq.id, "پخش پیام شروع شد.");
    await clearSession(env, userId);
    const users = await env.DB.prepare(`SELECT telegram_id FROM users WHERE is_banned=0`).all();
    const list = users.results || [];
    const t = nowIso();
    const bc = await env.DB.prepare(`INSERT INTO broadcasts (message, status, total, success, failed, created_at) VALUES (?, 'in_progress', ?, 0, 0, ?)`)
      .bind(msg, list.length, t)
      .run();
    const broadcastId = bc.meta.last_row_id;
    for (const u of list) {
      await env.DB.prepare(`INSERT INTO broadcast_recipients (broadcast_id, user_id, status, created_at) VALUES (?,?, 'pending', ?)`).bind(broadcastId, u.telegram_id, t).run();
    }
    await sendMessage(env, chatId, `پخش پیام برای ${list.length} کاربر آغاز شد.`);
    await notifyAdmins(env, `ادمین ${displayName} یک پیام همگانی ارسال کرد`);
    await auditLog(env, "BROADCAST", userId, displayName, "", "", msg);
    ctx.waitUntil(processBroadcastBatch(env, broadcastId));
    return;
  }
}

async function performReset(env) {
  // the users table (user count, ban list) is intentionally kept
  await env.DB.prepare(`DELETE FROM membership_requests`).run();
  await env.DB.prepare(`DELETE FROM membership_request_images`).run();
  await env.DB.prepare(`DELETE FROM membership_temp_photos`).run();
  await env.DB.prepare(`DELETE FROM form_sessions`).run();
  await env.DB.prepare(`DELETE FROM support_tickets`).run();
  await env.DB.prepare(`DELETE FROM support_messages`).run();
  await env.DB.prepare(`DELETE FROM broadcasts`).run();
  await env.DB.prepare(`DELETE FROM broadcast_recipients`).run();
  await setSetting(env, "membership_requests_enabled", "1");
  await setSetting(env, "membership_disabled_reason", "");
}

// ============================================================
// BROADCAST PROCESSING (resumable, no queue required)
// ============================================================

async function processBroadcastBatch(env, broadcastId) {
  const BATCH_SIZE = 20;
  const MAX_BATCHES_PER_CALL = 10; // ~200 messages per invocation, then resumes on next webhook call
  let batches = 0;
  while (batches < MAX_BATCHES_PER_CALL) {
    const pending = await env.DB.prepare(`SELECT id, user_id FROM broadcast_recipients WHERE broadcast_id=? AND status='pending' LIMIT ?`)
      .bind(broadcastId, BATCH_SIZE)
      .all();
    const list = pending.results || [];
    if (list.length === 0) break;
    const bc = await env.DB.prepare(`SELECT message FROM broadcasts WHERE id=?`).bind(broadcastId).first();
    for (const r of list) {
      let ok = false;
      try {
        const res = await sendMessage(env, r.user_id, bc ? bc.message : "");
        ok = !!(res && res.ok);
      } catch (e) {
        ok = false;
      }
      await env.DB.prepare(`UPDATE broadcast_recipients SET status=? WHERE id=?`).bind(ok ? "sent" : "failed", r.id).run();
      await env.DB.prepare(`UPDATE broadcasts SET success = success + ?, failed = failed + ? WHERE id=?`).bind(ok ? 1 : 0, ok ? 0 : 1, broadcastId).run();
    }
    batches++;
  }
  const remaining = await env.DB.prepare(`SELECT COUNT(*) as c FROM broadcast_recipients WHERE broadcast_id=? AND status='pending'`).bind(broadcastId).first();
  if (!remaining || remaining.c === 0) {
    await env.DB.prepare(`UPDATE broadcasts SET status='completed', finished_at=? WHERE id=?`).bind(nowIso(), broadcastId).run();
  }
}

async function continueInProgressBroadcasts(env, ctx) {
  const rows = await env.DB.prepare(`SELECT id FROM broadcasts WHERE status='in_progress' LIMIT 3`).all();
  for (const r of rows.results || []) {
    ctx.waitUntil(processBroadcastBatch(env, r.id));
  }
}

// ============================================================
// TOP LEVEL UPDATE HANDLER
// ============================================================

async function handleUpdateSafe(env, ctx, update) {
  try {
    await continueInProgressBroadcasts(env, ctx);
    if (update.message) {
      await handleMessage(env, ctx, update.message);
    } else if (update.callback_query) {
      await handleCallback(env, ctx, update.callback_query);
    }
  } catch (e) {
    console.log("handleUpdate error:", e && e.stack ? e.stack : e);
  }
}

// ============================================================
// HTTP ENTRY POINT
// ============================================================

// ============================================================
// UPDATE ANNOUNCEMENT (sent to all admins once after every deploy that bumps BOT_VERSION)
// ============================================================

// When you change the bot: bump BOT_VERSION and rewrite BOT_CHANGES. Every admin gets the message once.
const BOT_VERSION = "1.4";
const BOT_CHANGES = [
  "پیش‌نمایش فرم قبل از ارسال با دکمه‌ی تأیید و ارسال / ویرایش، و دکمه‌ی انصراف در همه‌ی مراحل فرم",
  "دکمه‌ی «پیام به درخواست‌دهنده» زیر هر فرم (متن، عکس و ویس) و رسیدن جواب متقاضی برای همه‌ی ادمین‌ها",
  "دکمه‌ی «سوابق رد شدن» برای کاربرانی که قبلاً رد شده‌اند",
  "هشدار تقلب برای ویس فوروارد شده و هشدار قرمز برای کاربر قبلاً ردشده یا بن‌شده",
  "جستجوی کاربر در پنل ادمین",
  "آمار روزانه ساعت ۰۰:۰۰ تهران و یادآوری ۷۲ ساعته‌ی درخواست‌های بررسی‌نشده",
  "نوشتن «درخواست» یا «پشتیبانی» توسط ادمین داخل گروه، لیست درخواست‌های چک‌نشده یا پیام‌های پشتیبانی را به‌صورت دکمه باز می‌کند و با زدن هر دکمه، فرم کامل نمایش داده می‌شود",
  "ارسال فرم به گروه کامل و سریع‌تر شد (دیگر نصفه‌نیمه نمی‌آید)",
  "دکمه‌های ربات داخل گروه هم هست: تایید، رد، پیام به درخواست‌دهنده، سوابق رد شدن و جواب دادن به پشتیبانی (فقط برای ادمین‌ها؛ دلیل رد یا متن پیام را با ریپلای روی پیام ربات می‌نویسید)",
  "اعلان آپدیت برای ادمین‌ها و گروه بعد از هر به‌روزرسانی",
  "دلیل‌های آماده برای رد درخواست (عدم موافقت تیم استف / پر بودن فمیلی / نداشتن سوابق کافی) و دکمه‌ی «دلیل دیگر» برای نوشتن دلیل دلخواه",
  "تایید و رد هر درخواست داخل گروه هم گزارش می‌شود (چه کسی و با چه دلیلی)",
  "دستور /whoami که آیدی مالک را به همه نشان می‌داد حذف شد",
  "تاریخ‌ها شمسی و به وقت تهران شدند و شماره‌ی درخواست فارسی شد",
  "در پشتیبانی دکمه‌ی «بازگشت» پایین صفحه می‌آید و دکمه‌های منو دیگر به‌عنوان پیام یا جواب فرم ثبت نمی‌شوند",
  "ریست دیگر لیست کاربران و بن‌شده‌ها را پاک نمی‌کند",
];

let UPDATE_CHECKED = false;

async function announceUpdateIfNeeded(env) {
  if (UPDATE_CHECKED) return;
  UPDATE_CHECKED = true;
  try {
    // atomic: only the first request after a new version "wins" and sends the messages
    const r = await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('announced_version', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value<>excluded.value`
    )
      .bind(BOT_VERSION)
      .run();
    if (!r || !r.meta || !r.meta.changes) return;
    const changes = BOT_CHANGES.map((x) => "• " + x).join("\n");
    const ids = await getAllAdminIds(env);
    const jobs = ids.map(async (id) => {
      const name = await getDisplayName(env, id);
      const text = `سلام ادمین ${name}\nصاحب ربات روی ربات فمیلی تغییرات جدیدی انجام داده\n\nورژن اپدیت : ${BOT_VERSION}\n\nتغییرات اعمال شده :\n${changes}`;
      await sendMessage(env, id, text.slice(0, 4000));
    });
    const gid = await getGroupId(env);
    if (gid) {
      jobs.push(
        sendMessage(env, gid, `سلام ادمین‌ها\nصاحب ربات روی ربات فمیلی تغییرات جدیدی انجام داده\n\nورژن اپدیت : ${BOT_VERSION}\n\nتغییرات اعمال شده :\n${changes}`.slice(0, 4000))
      );
    }
    await Promise.allSettled(jobs);
  } catch (e) {
    console.log("update announcement failed", e && e.message ? e.message : e);
  }
}

// ============================================================
// SCHEDULED JOBS (Cloudflare Cron Trigger, runs hourly at minute 30 UTC = on the hour in Tehran)
// ============================================================

const REMINDER_INTERVAL_MS = 72 * 60 * 60 * 1000;
const REMINDER_TOLERANCE_MS = 10 * 60 * 1000;
const REMINDER_MAX_LINES = 40;

// Every 72 hours: remind all admins about requests that are still OPEN.
async function runOpenRequestsReminder(env, now) {
  const last = await getSetting(env, "last_reminder_at", "");
  const lastMs = last ? new Date(last).getTime() : NaN;
  if (!Number.isFinite(lastMs)) {
    await setSetting(env, "last_reminder_at", now.toISOString());
    return;
  }
  if (now.getTime() - lastMs < REMINDER_INTERVAL_MS - REMINDER_TOLERANCE_MS) return;
  await setSetting(env, "last_reminder_at", now.toISOString());

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) as c FROM membership_requests WHERE status='OPEN'`).first();
  const total = totalRow ? totalRow.c : 0;
  if (!total) return;
  const rows = await env.DB.prepare(
    `SELECT user_id, telegram_name, game_name, username FROM membership_requests WHERE status='OPEN' ORDER BY created_at LIMIT ?`
  )
    .bind(REMINDER_MAX_LINES)
    .all();
  let text = `⏰ درخواست‌های زیر هنوز چک نشده‌اند، لطفاً سریع‌تر بررسی کنید:\n\n`;
  for (const r of rows.results || []) {
    const name = r.telegram_name || r.game_name || (r.username ? "@" + r.username : "-");
    text += `کاربر ${name} (ID: ${r.user_id})\n`;
  }
  if (total > REMINDER_MAX_LINES) text += `\nو ${total - REMINDER_MAX_LINES} درخواست دیگر`;
  await notifyAdmins(env, text);
}

// Every night at 00:00 Asia/Tehran: stats of the day that just ended, sent to all admins.
async function runDailyStats(env, now) {
  const tehran = tehranParts(now);
  if (tehran.hour !== 0) return;
  if ((await getSetting(env, "last_stats_date", "")) === tehran.dateKey) return;
  await setSetting(env, "last_stats_date", tehran.dateKey);

  const start = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const end = now.toISOString();
  const count = async (sql, ...binds) => {
    const row = await env.DB.prepare(sql).bind(...binds).first();
    return row ? row.c : 0;
  };
  const newRequests = await count(`SELECT COUNT(*) as c FROM membership_requests WHERE created_at>=? AND created_at<?`, start, end);
  const approved = await count(`SELECT COUNT(*) as c FROM membership_requests WHERE status='APPROVED' AND reviewed_at>=? AND reviewed_at<?`, start, end);
  const rejected = await count(`SELECT COUNT(*) as c FROM membership_requests WHERE status='REJECTED' AND reviewed_at>=? AND reviewed_at<?`, start, end);
  const users = await count(`SELECT COUNT(*) as c FROM users`);
  const banned = await count(`SELECT COUNT(*) as c FROM users WHERE is_banned=1`);
  const openRequests = await count(`SELECT COUNT(*) as c FROM membership_requests WHERE status='OPEN'`);
  const openTickets = await count(`SELECT COUNT(*) as c FROM support_tickets WHERE status='OPEN'`);

  const dayLabel = fmtJalaliDay(new Date(now.getTime() - 60 * 60 * 1000));
  await notifyAdmins(
    env,
    `📊 آمار روزانه — ${dayLabel}\n\n` +
      `تعداد درخواست‌های عضویت امروز: ${newRequests}\n` +
      `تعداد درخواست‌های تأیید شده امروز: ${approved}\n` +
      `تعداد درخواست‌های رد شده امروز: ${rejected}\n\n` +
      `تعداد کل کاربران: ${users}\n` +
      `تعداد کاربران بن‌شده: ${banned}\n` +
      `تعداد درخواست‌های در انتظار بررسی: ${openRequests}\n` +
      `تعداد تیکت‌های پشتیبانی باز: ${openTickets}`
  );
}

async function runScheduledJobs(env, now) {
  try {
    await runOpenRequestsReminder(env, now);
  } catch (e) {
    console.log("reminder job failed", e && e.message ? e.message : e);
  }
  try {
    await runDailyStats(env, now);
  } catch (e) {
    console.log("daily stats job failed", e && e.message ? e.message : e);
  }
}

export default {
  async fetch(request, env, ctx) {
    let url;
    try {
      url = new URL(request.url);
    } catch (e) {
      return new Response("Bad Request", { status: 400 });
    }

    try {
      await ensureDb(env);
    } catch (e) {
      return new Response("Database initialization error: " + e.message, { status: 500 });
    }
    ctx.waitUntil(announceUpdateIfNeeded(env));

    if (url.pathname === "/setup" && request.method === "GET") {
      const token = url.searchParams.get("token");
      if (!env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("TELEGRAM_WEBHOOK_SECRET secret is not set.", { status: 500 });
      }
      if (!env.TELEGRAM_BOT_TOKEN) {
        return new Response("TELEGRAM_BOT_TOKEN secret is not set.", { status: 500 });
      }
      if (!env.OWNER_TELEGRAM_ID) {
        return new Response("OWNER_TELEGRAM_ID secret is not set.", { status: 500 });
      }
      if (token !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const webhookUrl = `${url.origin}/telegram/webhook`;
      const res = await tgApi(env, "setWebhook", { url: webhookUrl, secret_token: env.TELEGRAM_WEBHOOK_SECRET });
      return new Response(JSON.stringify(res, null, 2), { headers: { "content-type": "application/json" } });
    }

    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      const secret = request.headers.get("x-telegram-bot-api-secret-token");
      if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch (e) {
        return new Response("Bad Request", { status: 400 });
      }
      ctx.waitUntil(handleUpdateSafe(env, ctx, update));
      return new Response("OK");
    }

    return new Response("Matrix Family Bot is running.");
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        await ensureDb(env);
        await announceUpdateIfNeeded(env);
        await runScheduledJobs(env, new Date(event.scheduledTime || Date.now()));
      })()
    );
  },
};
