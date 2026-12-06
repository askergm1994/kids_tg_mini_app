// Сервер оплаты для «Новогоднего расследования» (Cloudflare Worker).
// Хранилище: KV namespace, привязанный как ACCESS.
// Переменные: BOT_TOKEN (секрет), WEBHOOK_SECRET (секрет, любые буквы/цифры),
//             OWNER_ID (Telegram ID владельца), PRICE (звёзд, по умолчанию 100),
//             APP_URL (адрес игры), ALLOW_ORIGIN (откуда открывается игра).
//
// Пути:
//   POST /tg       — вебхук Telegram (оплата, команды бота)
//   POST /access   — игра спрашивает: открыта ли полная версия для этого человека
//   POST /invoice  — игра просит ссылку на оплату
//   GET  /setup?key=WEBHOOK_SECRET — один раз: подключить вебхук и команды бота

const json = (data, status = 200, origin = "*") => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": origin, "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, OPTIONS" }
});

async function tgApi(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {})
  });
  return r.json();
}

const enc = new TextEncoder();
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, "0")).join("");

// Проверка подписи initData (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)
export async function verifyInitData(initData, botToken, maxAgeSec = 7 * 24 * 3600) {
  if (!initData || typeof initData !== "string") return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const check = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = await hmac("WebAppData", botToken);
  const calc = hex(await hmac(secret, check));
  if (calc.length !== hash.length) return null;
  let diff = 0; for (let i = 0; i < calc.length; i++) diff |= calc.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff) return null;
  const authDate = Number(p.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return null;
  try { return JSON.parse(p.get("user") || "null"); } catch (e) { return null; }
}

const isOwner = (env, id) => String(id) === String(env.OWNER_ID || "");
async function accessOf(env, id) {
  // /testpay: the owner temporarily sees the game like a buyer (to try the payment himself)
  if (isOwner(env, id) && await env.ACCESS.get("ownerTest") === null) return "free";
  if (await env.ACCESS.get(`free:${id}`) !== null) return "free";
  if (await env.ACCESS.get(`paid:${id}`) !== null) return "paid";
  return "none";
}
const price = env => Math.max(1, parseInt(env.PRICE || "100", 10));

async function onUpdate(env, u) {
  // 1) Telegram спрашивает «можно ли принять оплату» — отвечаем за 10 секунд
  if (u.pre_checkout_query) {
    const q = u.pre_checkout_query;
    const ok = q.currency === "XTR" && q.total_amount === price(env) && String(q.invoice_payload) === `unlock:${q.from.id}`;
    return tgApi(env, "answerPreCheckoutQuery", ok
      ? { pre_checkout_query_id: q.id, ok: true }
      : { pre_checkout_query_id: q.id, ok: false, error_message: "Цена изменилась. Откройте игру и нажмите «Открыть» ещё раз." });
  }
  const m = u.message;
  if (!m || !m.from) return;
  const chat = m.chat.id, from = m.from.id;
  const say = (text, extra) => tgApi(env, "sendMessage", { chat_id: chat, text, ...(extra || {}) });

  // 2) оплата прошла — открываем игру навсегда
  if (m.successful_payment) {
    const sp = m.successful_payment;
    await env.ACCESS.put(`paid:${from}`, JSON.stringify({ charge: sp.telegram_payment_charge_id, stars: sp.total_amount, at: new Date().toISOString(), name: m.from.first_name || "" }));
    if (env.OWNER_ID) {  // tell the owner about every purchase
      const f = m.from, who = [f.first_name, f.last_name].filter(Boolean).join(" ") || "без имени";
      const paidCount = (await env.ACCESS.list({ prefix: "paid:" })).keys.length;
      await tgApi(env, "sendMessage", { chat_id: Number(env.OWNER_ID), text: `🎉 Новая покупка!\n${who}${f.username ? " (@" + f.username + ")" : ""}\nID: ${from}\n${sp.total_amount} ⭐\nВсего покупок: ${paidCount}` }).catch(() => {});
    }
    return say("Спасибо! Вся игра открыта навсегда. Вернитесь в игру и нажмите «Продолжить» ⭐");
  }

  const text = (m.text || "").trim();
  const [cmdRaw, arg] = text.split(/\s+/, 2);
  const cmd = (cmdRaw || "").replace(/@.*$/, "").toLowerCase();
  // game address for a button; pay=1 turns on the payment demo on that phone, pay=0 turns it off
  const appUrl = pay => { if (!env.APP_URL) return null; const u = new URL(env.APP_URL); u.searchParams.delete("pay"); if (pay !== undefined) u.searchParams.set("pay", pay); return u.toString(); };
  const button = (text, pay) => env.APP_URL ? { reply_markup: { inline_keyboard: [[{ text, web_app: { url: appUrl(pay) } }]] } } : undefined;
  const play = button("▶ Играть");

  if (cmd === "/start") return say("Привет! Это новогодняя игра для малышей. Нажмите «Играть» 🎄", play);
  if (cmd === "/id") return say(`Ваш Telegram ID: ${from}`);
  if (cmd === "/paysupport") return say("Вопросы по оплате: напишите сюда в чат, мы ответим. Если игра не открылась после оплаты, закройте и снова откройте игру.");
  if (cmd === "/terms") return say(`Первые вопросы игры бесплатные. Полная игра открывается один раз за ${price(env)} ⭐ и остаётся открытой навсегда для этого аккаунта Telegram.`);

  // команды владельца
  if (!isOwner(env, from)) return;
  const idArg = (arg || "").replace(/\D/g, "");
  if (cmd === "/free") {
    if (!idArg) return say("Напишите так: /free 123456789 (номер человека; он может узнать его командой /id)");
    await env.ACCESS.put(`free:${idArg}`, new Date().toISOString());
    return say(`Готово: ${idArg} играет бесплатно.`);
  }
  if (cmd === "/unfree") {
    if (!idArg) return say("Напишите так: /unfree 123456789");
    await env.ACCESS.delete(`free:${idArg}`);
    return say(`Готово: ${idArg} убран из бесплатного списка.`);
  }
  if (cmd === "/list") {
    const free = (await env.ACCESS.list({ prefix: "free:" })).keys.map(k => k.name.slice(5));
    const paid = (await env.ACCESS.list({ prefix: "paid:" })).keys.map(k => k.name.slice(5));
    return say(`Бесплатно (кроме вас): ${free.length ? free.join(", ") : "никого"}\nОплатили: ${paid.length}${paid.length ? " — " + paid.join(", ") : ""}`);
  }
  if (cmd === "/refund") {
    if (!idArg) return say("Напишите так: /refund 123456789 — вернуть человеку звёзды и закрыть ему игру.");
    const rec = await env.ACCESS.get(`paid:${idArg}`, "json");
    if (!rec) return say("Этот человек не платил.");
    const r = await tgApi(env, "refundStarPayment", { user_id: Number(idArg), telegram_payment_charge_id: rec.charge });
    if (!r.ok) return say(`Не получилось: ${r.description || "ошибка"}`);
    await env.ACCESS.delete(`paid:${idArg}`);
    return say(`Звёзды возвращены, игра для ${idArg} снова закрыта.`);
  }
  if (cmd === "/testpay") {
    if (await env.ACCESS.get("ownerTest") === null) { await env.ACCESS.put("ownerTest", "1"); return say("Режим проверки включён: игра для вас теперь платная, как для покупателя. Откройте игру этой кнопкой. Выключить: снова /testpay", button("▶ Проверить оплату", "1")); }
    await env.ACCESS.delete("ownerTest"); return say("Режим проверки выключен: вы снова играете бесплатно. Откройте игру этой кнопкой один раз, чтобы убрать экран оплаты.", button("▶ Играть", "0"));
  }
  if (cmd === "/help") return say("Команды владельца:\n/free ID — играет бесплатно\n/unfree ID — убрать из бесплатных\n/list — кто бесплатно и кто оплатил\n/refund ID — вернуть звёзды\n/testpay — проверить оплату на себе (вкл/выкл)");
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = env.ALLOW_ORIGIN || "*";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, OPTIONS", "access-control-max-age": "86400" } });

    if (url.pathname === "/tg" && req.method === "POST") {
      if (req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) return new Response("no", { status: 403 });
      const u = await req.json().catch(() => null);
      if (u) { try { await onUpdate(env, u); } catch (e) { console.log("update failed", e && e.stack || e); } }
      return new Response("ok");
    }

    if ((url.pathname === "/access" || url.pathname === "/invoice") && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const user = await verifyInitData(body.initData, env.BOT_TOKEN);
      if (!user || !user.id) return json({ error: "auth" }, 401, origin);
      const access = await accessOf(env, user.id);
      if (url.pathname === "/access") return json({ access, price: price(env) }, 200, origin);
      if (access !== "none") return json({ access }, 200, origin);
      const r = await tgApi(env, "createInvoiceLink", {
        title: "Вся игра «Новогоднее расследование»",
        description: "Все вопросы игры навсегда для этого аккаунта Telegram.",
        payload: `unlock:${user.id}`, currency: "XTR",
        prices: [{ label: "Вся игра", amount: price(env) }]
      });
      if (!r.ok) return json({ error: "invoice", detail: r.description }, 502, origin);
      return json({ link: r.result }, 200, origin);
    }

    if (url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("Нужен правильный ключ ?key=", { status: 403 });
      const hook = await tgApi(env, "setWebhook", { url: `${url.origin}/tg`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message", "pre_checkout_query"], drop_pending_updates: true });
      const cmds = await tgApi(env, "setMyCommands", { commands: [
        { command: "start", description: "Играть" }, { command: "id", description: "Мой Telegram ID" },
        { command: "terms", description: "Условия" }, { command: "paysupport", description: "Помощь с оплатой" }
      ] });
      const me = await tgApi(env, "getMe");
      const ok = hook.ok && cmds.ok && me.ok;
      return new Response(ok
        ? `Готово! Бот @${me.result.username} подключён к серверу оплаты.\nВладелец (OWNER_ID): ${env.OWNER_ID || "НЕ ЗАДАН"}\nЦена: ${price(env)} звёзд.`
        : `Что-то не так:\n${JSON.stringify({ hook, cmds, me }, null, 2)}`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    return new Response("Сервер оплаты игры работает.", { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
};
