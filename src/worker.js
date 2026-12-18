const ALERTS_SOURCE_URL = "https://api.ukrainealarm.com/api/v3/alerts";
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const KV_STATE_KEY = "state:v1";
const KV_SUB_PREFIX = "sub:";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const te = new TextEncoder();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/state")) {
      const state = await loadState(env);
      const cutoff = Date.now() - FIVE_HOURS_MS;
      const history = (state.history || []).filter((e) => e.ts >= cutoff);

      return jsonResponse({
        ok: true,
        updatedAt: state.updatedAt || null,
        vapidPublicKey: env.VAPID_PUBLIC_KEY || "",
        alerts: state.alerts || [],
        history,
      });
    }

    if (request.method === "POST" && url.pathname === "/subscribe") {
      const body = await request.json().catch(() => null);
      const sub = body?.subscription;
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        return jsonResponse({ ok: false, error: "Invalid subscription" }, 400);
      }

      const regions = Array.isArray(body.regions) ? [...new Set(body.regions.map(String))] : [];
      const lang = typeof body.lang === "string" ? body.lang : "uk-UA";
      const id = await sha256Hex(sub.endpoint);

      await env.ALERTS_KV.put(
        KV_SUB_PREFIX + id,
        JSON.stringify({ subscription: sub, regions, lang, updatedAt: Date.now() })
      );

      return jsonResponse({ ok: true, id });
    }

    if (request.method === "POST" && url.pathname === "/unsubscribe") {
      const body = await request.json().catch(() => null);
      const endpoint = body?.endpoint;
      if (!endpoint) return jsonResponse({ ok: false, error: "Missing endpoint" }, 400);

      const id = await sha256Hex(endpoint);
      await env.ALERTS_KV.delete(KV_SUB_PREFIX + id);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAlertCheck(env));
  },
};

async function runAlertCheck(env) {
  const now = Date.now();
  const cutoff = now - FIVE_HOURS_MS;
  const prevState = await loadState(env);
  const prevMap = new Map((prevState.alerts || []).map((a) => [a.location_title, a]));

  const currentAlerts = await fetchNormalizedAlerts(env, now);
  const currentMap = new Map(currentAlerts.map((a) => [a.location_title, a]));

  const history = (prevState.history || []).filter((e) => e.ts >= cutoff);
  const changes = [];

  for (const [region, alertObj] of currentMap.entries()) {
    if (!prevMap.has(region)) {
      const ev = { region, kind: "alert", alert_type: alertObj.alert_type, ts: alertObj.started_at || now };
      history.push(ev);
      changes.push(ev);
    }
  }

  for (const [region] of prevMap.entries()) {
    if (!currentMap.has(region)) {
      const ev = { region, kind: "clear", alert_type: "air_raid", ts: now };
      history.push(ev);
      changes.push(ev);
    }
  }

  history.sort((a, b) => b.ts - a.ts);

  await env.ALERTS_KV.put(
    KV_STATE_KEY,
    JSON.stringify({
      updatedAt: now,
      alerts: currentAlerts,
      history: history.slice(0, 1500),
    })
  );

  if (!changes.length) return;
  await broadcastChanges(env, changes);
}

async function fetchNormalizedAlerts(env, now) {
  const headers = { Accept: "application/json" };
  if (env.UKRAINE_ALARM_TOKEN) headers.Authorization = env.UKRAINE_ALARM_TOKEN;

  const res = await fetch(ALERTS_SOURCE_URL, { headers });
  if (!res.ok) throw new Error(`Source HTTP ${res.status}`);
  const raw = await res.json();
  const list = Array.isArray(raw) ? raw : raw.alerts || [];

  const out = [];
  for (const item of list) {
    const region = String(item.location_title || item.region || "").trim();
    if (!region) continue;

    const activeAlerts = Array.isArray(item.activeAlerts) ? item.activeAlerts : null;
    if (activeAlerts) {
      for (const act of activeAlerts) {
        if (act.type && act.type !== "AIR") continue;
        out.push({
          location_title: region,
          alert_type: "air_raid",
          started_at: act.lastUpdate || item.lastUpdate || now,
        });
      }
    } else if (!item.alert_type || item.alert_type === "air_raid") {
      out.push({
        location_title: region,
        alert_type: "air_raid",
        started_at: item.started_at || now,
      });
    }
  }
  return out;
}

async function broadcastChanges(env, changes) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;

  let cursor;
  const subscribers = [];
  do {
    const page = await env.ALERTS_KV.list({ prefix: KV_SUB_PREFIX, cursor });
    for (const key of page.keys) {
      const raw = await env.ALERTS_KV.get(key.name, "json");
      if (raw?.subscription?.endpoint) subscribers.push({ keyName: key.name, ...raw });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  for (const subRecord of subscribers) {
    const subscribedRegions = new Set(subRecord.regions || []);
    const matched = changes.filter((c) => subscribedRegions.size === 0 || subscribedRegions.has(c.region));
    if (!matched.length) continue;

    const payload = buildPushPayload(matched, subRecord.lang);
    try {
      const status = await sendWebPush(subRecord.subscription, payload, env);
      if (status === 404 || status === 410) await env.ALERTS_KV.delete(subRecord.keyName);
    } catch {}
  }
}

function buildPushPayload(changes, lang) {
  const first = changes[0];
  const isClear = first.kind === "clear";
  const titles = {
    "ru-RU": isClear ? "Отбой воздушной тревоги" : "Воздушная тревога",
    "en-US": isClear ? "Air Raid Alert Over" : "Air Raid Alert",
    "uk-UA": isClear ? "Відбій тривоги" : "Повітряна тривога",
  };
  const title = titles[lang] || titles["uk-UA"];
  const body = changes.map((c) => `${c.kind === "clear" ? "✓" : "🚨"} ${c.region}`).join(", ");

  return JSON.stringify({
    title,
    body,
    region: first.region,
    kind: first.kind,
    ts: first.ts,
    url: "./",
    tag: `alert-${first.region}-${first.kind}`,
  });
}

async function loadState(env) {
  return (await env.ALERTS_KV.get(KV_STATE_KEY, "json")) || { updatedAt: null, alerts: [], history: [] };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest("SHA-256", te.encode(str));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendWebPush(subscription, payloadStr, env) {
  const endpoint = subscription.endpoint;
  const audience = new URL(endpoint).origin;
  const vapidJwt = await createVapidJwt(audience, env.VAPID_SUBJECT || "mailto:admin@example.com", env);
  const encryptedBody = await encryptAes128Gcm(subscription.keys, te.encode(payloadStr));

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      TTL: "120",
      Urgency: "high",
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: `vapid t=${vapidJwt}, k=${env.VAPID_PUBLIC_KEY}`,
    },
    body: encryptedBody,
  });

  return res.status;
}

async function createVapidJwt(audience, subject, env) {
  const header = b64url(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const claim = b64url(te.encode(JSON.stringify({ aud: audience, exp, sub: subject })));
  const unsigned = `${header}.${claim}`;

  const key = await importVapidPrivateKey(env.VAPID_PRIVATE_KEY, env.VAPID_PUBLIC_KEY);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

async function importVapidPrivateKey(privB64u, pubB64u) {
  const rawPriv = fromB64url(privB64u);
  if (rawPriv.length === 32 && pubB64u) {
    const rawPub = fromB64url(pubB64u);
    return crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: b64url(rawPub.slice(1, 33)),
        y: b64url(rawPub.slice(33, 65)),
        d: b64url(rawPriv),
        ext: true,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"]
    );
  }
  return crypto.subtle.importKey("pkcs8", rawPriv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

async function encryptAes128Gcm(keys, plaintext) {
  const uaPublic = fromB64url(keys.p256dh);
  const authSecret = fromB64url(keys.auth);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const localKeyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const localPublic = new Uint8Array(await crypto.subtle.exportKey("raw", localKeyPair.publicKey));

  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, localKeyPair.privateKey, 256)
  );

  const keyInfo = concatBytes(te.encode("WebPush: info\0"), uaPublic, localPublic);
  const prk = await hkdfExtractAndExpand(authSecret, sharedSecret, keyInfo, 32);
  const cek = await hkdfExtractAndExpand(salt, prk, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExtractAndExpand(salt, prk, te.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const padded = concatBytes(plaintext, new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  return concatBytes(salt, rs, new Uint8Array([localPublic.length]), localPublic, ciphertext);
}

async function hkdfExtractAndExpand(salt, ikm, info, length) {
  const saltKey = await crypto.subtle.importKey("raw", salt.length ? salt : new Uint8Array(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prk = new Uint8Array(await crypto.subtle.sign("HMAC", saltKey, ikm));
  const prkKey = await crypto.subtle.importKey("raw", prk, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const t = new Uint8Array(await crypto.subtle.sign("HMAC", prkKey, concatBytes(info, new Uint8Array([1]))));
  return t.slice(0, length);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob((str + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
