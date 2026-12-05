// ============================================================
// Aylantica v4.75 — WATCHDOG СНАРУЖИ (§72 «НАБЛЮДАТЕЛЬ СНАРУЖИ»).
//
// 🔴 ПРЕЦЕДЕНТЫ (почему это живёт НЕ на проде):
//   (а) v4.63.1 — канарейка ЗАПИСИ была зелёной при мёртвом рендере
//       (мерила не тот слой);
//   (б) v4.66/v4.74 — канарейка РЕНДЕРА живёт НА проде → при 402
//       не может ни выполниться, ни алертить; о простое узнали
//       СЛУЧАЙНО оба раза.
//
// КОНТРАКТЫ:
//   1. Исполняется ВНЕ наблюдаемой платформы (GitHub Actions,
//      публичный репо aylantica-watchdog; cron */5).
//   2. Алерт — НАПРЯМУЮ Bot API (api.telegram.org), НЕ через
//      прод-роут: отказ прода не должен ломать доставку алерта.
//   3. Состояние дедупа — локальный файл (кэш workflow), НЕ БД
//      прода: БД может быть недоступна вместе с продом.
//   4. Ноль тяжёлых SSR: 3 лёгких GET за прогон (login/tg/витрина
//      точки), каждый — с маркером DOM (§11 НЕ-ВАКУУМНОСТЬ:
//      200 без маркера = отказ, Vercel-заглушка 402 не пройдёт).
//   5. Дедуп: ОДИН алерт на эпизод (ok→fail); молчание пока fail;
//      ОДНО сообщение при восстановлении (fail→ok).
//   6. Watchdog НЕ падает при недоступности прода — это его
//      рабочий режим (exit 0; exit 1 только при внутренней ошибке).
//   7. Секреты (bot token, chat id) — только через ENV, никогда
//      в логах/сообщениях/состоянии.
//   8. SELFTEST=1 — live-доказательство: добавляется подложная
//      поверхность (404-путь), алерт реальный с меткой [ТЕСТ].
//
// Маркеры измерены 05.12.2026 на aylantic.vercel.app (живой прод).
// ============================================================

export const SURFACES = [
  { id: "login", path: "/login", marker: "пароль", title: "Вход web-CRM" },
  { id: "tg", path: "/tg", marker: "Проверяем Telegram", title: "Мост /tg" },
  { id: "point-u-pashi", path: "/t/u-pashi", marker: "u-pashi", title: "Витрина реальной точки «У Паши»" },
];

/** Подложная поверхность для live-доказательства (SELFTEST=1):
 *  путь не существует → реальный 404 → реальный алерт с меткой [ТЕСТ]. */
export const SELFTEST_SURFACE = {
  id: "selftest-dokazatelstvo",
  path: "/watchdog-selftest-404",
  marker: "маркер-которого-не-существует",
  title: "ПОДЛОЖНАЯ поверхность (live-доказательство)",
};

/** ASCII-only: HTTP-заголовки не принимают кириллицу (ByteString;
 *  прецедент v4.75-смоука: «§72» в UA валило fetch TypeError). */
export const USER_AGENT = "aylantica-watchdog/1.0 (outside-vercel; canon-72)";

/** Минимальный размер тела: защита от вакуумного 200 (пустая страница). */
export const MIN_BODY_BYTES = 1024;

/** Проверка одной поверхности. ok = 200 + маркер в DOM + тело не пустое.
 *  Возвращает факт с причиной отказа (§43: каждый отказ несёт причину). */
export async function probeSurface(base, s, fetchImpl = fetch, timeoutMs = 15000) {
  const started = Date.now();
  try {
    const res = await fetchImpl(`${base.replace(/\/$/, "")}${s.path}`, {
      redirect: "manual", // 3xx на заглушку = отказ, не следуем
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - started;
    const status = res.status;
    if (status !== 200) {
      return { id: s.id, ok: false, reason: `HTTP ${status}`, ms, status };
    }
    const body = await res.text();
    if (body.length < MIN_BODY_BYTES) {
      return { id: s.id, ok: false, reason: `вакуумное тело ${body.length} байт`, ms, status };
    }
    if (!body.includes(s.marker)) {
      return { id: s.id, ok: false, reason: `маркер DOM не найден: «${s.marker}»`, ms, status };
    }
    return { id: s.id, ok: true, reason: null, ms, status, bytes: body.length };
  } catch (e) {
    return {
      id: s.id,
      ok: false,
      reason: e?.name === "TimeoutError" || e?.name === "AbortError" ? "таймаут" : `сетевой отказ: ${e?.name || e}`,
      ms: Date.now() - started,
      status: null,
    };
  }
}

/** Решение по эпизоду: prev (из файла состояния) + текущие результаты.
 *  Действия: 'alert' (ok→fail, ОДИН раз), 'recover' (fail→ok, один раз),
 *  'none' (без изменений / внутри эпизода — молчим, дедуп). */
export function decide(prev, results, nowIso) {
  const failed = results.filter((r) => !r.ok);
  const status = failed.length === 0 ? "ok" : "fail";
  const prevStatus = prev?.status ?? "ok";
  let action = "none";
  if (status === "fail" && prevStatus !== "fail") action = "alert";
  if (status === "ok" && prevStatus === "fail") action = "recover";
  return {
    status,
    action,
    since: status === "fail" && prevStatus === "fail" ? prev.since : nowIso,
    failed: failed.map((r) => r.id),
    // тест-эпизод помечаем, чтобы восстановление тоже было с меткой [ТЕСТ]
    test:
      failed.some((r) => r.id === SELFTEST_SURFACE.id) ||
      (status === "ok" && prevStatus === "fail" && prev?.test === true),
  };
}

/** Отправка алерта НАПРЯМУЮ Bot API (api.telegram.org) — не через прод.
 *  Возвращает { ok, message_id } — message_id = живое доказательство. */
export async function sendTelegram(botToken, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok !== true) {
    return { ok: false, message_id: null, error: `HTTP ${res.status}: ${JSON.stringify(data?.description ?? data).slice(0, 200)}` };
  }
  return { ok: true, message_id: data.result?.message_id ?? null, error: null };
}

/** Тексты сообщений (без секретов; метка [ТЕСТ] для live-доказательства). */
export function buildFailMessage(results, surfaces, isTest) {
  const lines = results
    .filter((r) => !r.ok)
    .map((r) => `  • ${surfaces.find((s) => s.id === r.id)?.title ?? r.id}: ${r.reason}`);
  return [
    `${isTest ? "[ТЕСТ] " : ""}[ALERT] Aylantica прод недоступен`,
    ...lines,
    "",
    `Проверка каждые 5 мин (watchdog вне Vercel${isTest ? ", прогон live-доказательства" : ""}).`,
    "Повторных алертов не будет — молчим до восстановления.",
  ].join("\n");
}

export function buildRecoverMessage(prev, nowIso, isTest) {
  const mins = prev?.since ? Math.max(1, Math.round((Date.parse(nowIso) - Date.parse(prev.since)) / 60000)) : null;
  return [
    `${isTest ? "[ТЕСТ] " : ""}[RECOVERY] Aylantica прод снова жив`,
    `Все поверхности: HTTP 200 + маркер DOM.`,
    mins ? `Эпизод отказа: с ${prev.since} (~${mins} мин).` : `Эпизод: ${prev?.since ?? "неизвестно"}.`,
  ].join("\n");
}

// ── CLI-режим (node probe.mjs) ──────────────────────────────
const isMain = typeof process !== "undefined" && process.argv[1] && process.argv[1].endsWith("probe.mjs");
if (isMain) {
  const PROD_BASE = process.env.PROD_BASE || "https://aylantic.vercel.app";
  const BOT_TOKEN = process.env.WATCHDOG_BOT_TOKEN || "";
  const CHAT_ID = process.env.WATCHDOG_CHAT_ID || "";
  const STATE_FILE = process.env.STATE_FILE || ".watchdog-state/state.json";
  const SELFTEST = process.env.SELFTEST === "1";
  const DRY_RUN = process.env.DRY_RUN === "1";

  if (!BOT_TOKEN || !CHAT_ID) {
    console.error("НЕТ КОНФИГА: WATCHDOG_BOT_TOKEN/WATCHDOG_CHAT_ID (секреты workflow)");
    process.exit(1);
  }

  const surfaces = SELFTEST ? [...SURFACES, SELFTEST_SURFACE] : SURFACES;
  const results = [];
  for (const s of surfaces) {
    const r = await probeSurface(PROD_BASE, s);
    results.push(r);
    console.log(`${r.ok ? "OK  " : "FAIL"} ${s.path} ${r.ok ? `(200, маркер, ${r.bytes} байт, ${r.ms}мс)` : `— ${r.reason} (${r.ms}мс)`}`);
  }

  let prev = null;
  try {
    prev = JSON.parse((await import("node:fs")).readFileSync(STATE_FILE, "utf8"));
  } catch {
    console.log(`состояние: нет файла (первый прогон / кэш сброшен) — базлайн ok`);
  }

  const nowIso = new Date().toISOString();
  const decision = decide(prev, results, nowIso);
  console.log(`вердикт: ${decision.status} → действие ${decision.action}${decision.test ? " [ТЕСТ]" : ""}`);

  if ((decision.action === "alert" || decision.action === "recover") && !DRY_RUN) {
    const text =
      decision.action === "alert"
        ? buildFailMessage(results, surfaces, decision.test)
        : buildRecoverMessage(prev, nowIso, decision.test);
    const sent = await sendTelegram(BOT_TOKEN, CHAT_ID, text);
    if (sent.ok) {
      console.log(`${decision.action === "alert" ? "ALERT_SENT" : "RECOVERY_SENT"} message_id=${sent.message_id} (Bot API напрямую)`);
    } else {
      console.error(`ОТПРАВКА НЕ УДАЛАСЬ: ${sent.error}`);
      // не падаем: состояние всё равно пишем, чтобы не спамить при каждом прогоне
    }
  } else if (decision.action === "none") {
    console.log("дедуп: без изменений — молчим (один алерт на эпизод)");
  }

  const fs = await import("node:fs");
  fs.mkdirSync(STATE_FILE.split("/").slice(0, -1).join("/"), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ ...decision, at: nowIso, prod: PROD_BASE }, null, 1));
  console.log(`состояние записано: ${STATE_FILE}`);
  // exit 0 всегда: недоступность прода — рабочий режим наблюдателя
}
