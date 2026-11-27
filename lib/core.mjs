// Логика анкеты. Хранилище передаётся снаружи (Netlify Blobs или заглушка для тестов):
//   store.get(key, {type: "json"}), store.setJSON(key, value), store.list({prefix}), store.delete(key)
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { YEAR, TOPICS, DEFAULT_DEPARTMENTS } from "./config.mjs";

const TOPIC_COUNT = TOPICS.length;
const RESP_PREFIX = "r/";

// ------------------------------------------------------------------ helpers

function json(code, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function nowKz() {
  // Время Казахстана (UTC+5) в виде "2026-11-27 17:02:06"
  return new Date(Date.now() + 5 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function adminToken(password) {
  return createHmac("sha256", password).update("anketa-admin-session").digest("hex");
}

function isAdmin(req, password) {
  if (!password) return false;
  const cookie = req.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "anketa_admin" && safeEqual(v.join("="), adminToken(password))) return true;
  }
  return false;
}

async function readBody(req, limit = 100_000) {
  const text = await req.text();
  if (text.length > limit) throw new Error("too large");
  return text ? JSON.parse(text) : {};
}

async function getSettings(store) {
  return (await store.get("settings", { type: "json" })) || {};
}

function departmentsOf(settings) {
  return Array.isArray(settings.departments) && settings.departments.length
    ? settings.departments : DEFAULT_DEPARTMENTS;
}

// Все ответы. Каждая анкета хранится отдельной записью (без конфликтов при
// одновременной отправке), а для быстрого подсчёта ведётся сводный кэш:
// при каждом просмотре итогов догружаются только новые записи.
async function loadRows(store) {
  const cache = (await store.get("cache", { type: "json" })) || { rows: [] };
  const known = new Set(cache.rows.map(r => r[0]));
  const { blobs } = await store.list({ prefix: RESP_PREFIX });
  const fresh = blobs.map(b => b.key).filter(k => !known.has(k));
  if (fresh.length) {
    for (let i = 0; i < fresh.length; i += 50) {
      const part = await Promise.all(fresh.slice(i, i + 50).map(async k => [k, await store.get(k, { type: "json" })]));
      for (const [k, r] of part) if (r) cache.rows.push([k, r.t, r.d, r.s]);
    }
    cache.rows.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : 1));
    await store.setJSON("cache", cache);
  }
  return cache.rows; // [key, created_at, department, "5341..." — оценки по порядку тем]
}

function computeResults(rows, settings, department) {
  const byDept = {};
  for (const r of rows) byDept[r[2]] = (byDept[r[2]] || 0) + 1;
  const sel = department ? rows.filter(r => r[2] === department) : rows;

  const dist = TOPICS.map(() => [0, 0, 0, 0, 0]);
  for (const r of sel) {
    for (let i = 0; i < TOPIC_COUNT; i++) {
      const v = +r[3][i];
      if (v >= 1 && v <= 5) dist[i][v - 1]++;
    }
  }
  const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
  const topics = TOPICS.map((t, i) => {
    const d = dist[i], total = d.reduce((a, b) => a + b, 0);
    const avg = total ? d.reduce((s, c, j) => s + (j + 1) * c, 0) / total : 0;
    return {
      ...t, distribution: d, votes: total, average: round(avg, 2),
      fives: d[4], fives_share: total ? round(d[4] / total * 100, 1) : 0,
      ones: d[0], ones_share: total ? round(d[0] / total * 100, 1) : 0,
    };
  });
  return {
    year: YEAR,
    closed: !!settings.closed,
    closed_at: settings.closed_at || "",
    can_edit_departments: true,
    topics_count: TOPIC_COUNT,
    participants: sel.length,
    total_participants: rows.length,
    by_department: Object.entries(byDept)
      .map(([department, count]) => ({ department, count }))
      .sort((a, b) => b.count - a.count || a.department.localeCompare(b.department, "ru")),
    departments: departmentsOf(settings),
    filter: department || "",
    last_response: rows.length ? rows[rows.length - 1][1] : null,
    topics,
  };
}

function toCsv(rows, settings) {
  const q = v => {
    const s = String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  const add = arr => lines.push(arr.map(q).join(";"));
  add(["№ анкеты", "Дата", "Подразделение", ...TOPICS.map(t => `${t.id}. ${t.title}`)]);
  rows.forEach((r, i) => add([i + 1, r[1], r[2], ...r[3].split("")]));
  lines.push("");
  add(["Итоги по темам"]);
  add(["№", "Аспект", "Тема", "Голосов", "Средний балл", "1", "2", "3", "4", "5", "Доля «5», %"]);
  for (const t of computeResults(rows, settings).topics) {
    add([t.id, t.section, t.title, t.votes, String(t.average).replace(".", ","),
      ...t.distribution, String(t.fives_share).replace(".", ",")]);
  }
  return "﻿" + lines.join("\r\n"); // BOM — чтобы Excel открыл кириллицу
}

// ------------------------------------------------------------------ routes

export async function handle(req, { store, env }) {
  try {
    return await route(req, store, env);
  } catch (e) {
    console.error(e);
    return json(500, { error: "Внутренняя ошибка сервера" });
  }
}

async function route(req, store, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;
  const password = env.ADMIN_PASSWORD || "";

  // --- публичная часть
  if (path === "/api/config" && method === "GET") {
    const s = await getSettings(store);
    return json(200, { year: YEAR, closed: !!s.closed, topics: TOPICS, departments: departmentsOf(s) });
  }

  if (path === "/api/submit" && method === "POST") {
    const s = await getSettings(store);
    if (s.closed) return json(403, { error: "Опрос завершён, ответы больше не принимаются" });
    let dept, answers;
    try {
      const data = await readBody(req);
      dept = String(data.department || "").trim();
      answers = data.answers && typeof data.answers === "object" ? data.answers : {};
    } catch {
      return json(400, { error: "Некорректные данные" });
    }
    if (!departmentsOf(s).includes(dept)) return json(400, { error: "Выберите подразделение из списка" });
    const missing = TOPICS.filter(t => answers[t.id] === undefined).map(t => t.id);
    if (missing.length) return json(400, { error: "Оцените все темы", missing });
    const scores = TOPICS.map(t => Number(answers[t.id]));
    if (Object.keys(answers).length !== TOPIC_COUNT || scores.some(v => !Number.isInteger(v) || v < 1 || v > 5)) {
      return json(400, { error: "Некорректные оценки" });
    }
    const key = `${RESP_PREFIX}${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    await store.setJSON(key, { t: nowKz(), d: dept, s: scores.join("") });
    return json(200, { ok: true });
  }

  // --- администратор
  if (path === "/api/login" && method === "POST") {
    if (!password) return json(500, { error: "Пароль администратора не задан в настройках Netlify (ADMIN_PASSWORD)" });
    let pwd = "";
    try { pwd = String((await readBody(req, 10_000)).password || ""); } catch {}
    if (!safeEqual(pwd, password)) return json(401, { error: "Неверный пароль" });
    return json(200, { ok: true }, {
      "Set-Cookie": `anketa_admin=${adminToken(password)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`,
    });
  }

  if (path.startsWith("/api/admin/") || path === "/api/results" || path === "/api/export.csv") {
    if (!isAdmin(req, password)) return json(401, { error: "Требуется вход" });

    if (path === "/api/results" && method === "GET") {
      const [rows, s] = await Promise.all([loadRows(store), getSettings(store)]);
      return json(200, computeResults(rows, s, (url.searchParams.get("department") || "").trim() || null));
    }
    if (path === "/api/export.csv" && method === "GET") {
      const [rows, s] = await Promise.all([loadRows(store), getSettings(store)]);
      const stamp = nowKz().replace(/[-:]/g, "").replace(" ", "_").slice(0, 13);
      return new Response(toCsv(rows, s), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="anketa_${YEAR}_${stamp}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }
    if (path === "/api/admin/status" && method === "POST") {
      let closed;
      try { closed = !!(await readBody(req, 1_000)).closed; } catch { return json(400, { error: "Некорректные данные" }); }
      const s = await getSettings(store);
      await store.setJSON("settings", { ...s, closed, closed_at: closed ? nowKz() : "" });
      return json(200, { ok: true, closed });
    }
    if (path === "/api/admin/departments" && method === "POST") {
      let list;
      try { list = (await readBody(req, 50_000)).departments; } catch { return json(400, { error: "Некорректные данные" }); }
      if (!Array.isArray(list)) return json(400, { error: "Некорректные данные" });
      list = [...new Set(list.map(x => String(x).trim()).filter(Boolean))];
      if (!list.length) return json(400, { error: "Список не может быть пустым" });
      if (list.length > 300 || list.some(x => x.length > 300)) return json(400, { error: "Слишком длинный список" });
      const s = await getSettings(store);
      await store.setJSON("settings", { ...s, departments: list });
      return json(200, { ok: true, departments: list });
    }
    if (path === "/api/admin/reset" && method === "POST") {
      let confirm = "";
      try { confirm = String((await readBody(req, 1_000)).confirm || ""); } catch {}
      if (confirm !== "УДАЛИТЬ") return json(400, { error: "Удаление не подтверждено" });
      const { blobs } = await store.list({ prefix: RESP_PREFIX });
      for (let i = 0; i < blobs.length; i += 50) {
        await Promise.all(blobs.slice(i, i + 50).map(b => store.delete(b.key)));
      }
      await store.delete("cache");
      return json(200, { ok: true, deleted: blobs.length });
    }
    if (path === "/api/admin/logout" && method === "POST") {
      return json(200, { ok: true }, { "Set-Cookie": "anketa_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
    }
  }

  return json(404, { error: "Не найдено" });
}
