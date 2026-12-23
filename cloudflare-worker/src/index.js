/**
 * DealRadar Cloudflare Worker — Her 1 dakikada bir (cron) 7/24 bulut tarayıcı.
 *
 * - Firebase Firestore REST API (Service Account RS256 JWT, Web Crypto API ile sıfır bağımlılık)
 * - Public Telegram kanallarını (https://t.me/s/<handle>) tarar, fotoğrafları indirir
 * - Türkçe karakter duyarlı eşleştirme (trFold) + hariç tutma (exclude) kelimeleri
 * - Eşleşen ürünleri tüm metni + resimleri (tekli/albüm) + kanal adıyla Telegram botuna atar
 * - status/listener ve status/logs (son 40 çalışma) dokümanlarını günceller
 */

// ---------------------------------------------------------------------------
// 1. TÜRKÇE METİN NORMALİZASYONU VE EŞLEŞTİRME
// ---------------------------------------------------------------------------

const TR_UPPER = { I: "ı", İ: "i", Â: "â", Î: "î", Û: "û" };
const TR_ASCII = { ı: "i", ş: "s", ğ: "g", ü: "u", ö: "o", ç: "c", â: "a", î: "i", û: "u" };

export function trFold(text) {
  if (!text) return "";
  let s = String(text).normalize("NFC");
  s = s.replace(/[IİÂÎÛ]/g, (c) => TR_UPPER[c] || c).toLowerCase().replace(/i\u0307/g, "i");
  s = s.replace(/[ışğüöçâîû]/g, (c) => TR_ASCII[c] || c);
  s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return s.replace(/\s+/g, " ").trim();
}

export function normalizeHandle(raw) {
  return String(raw || "")
    .trim()
    .replace(/^(?:https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, "")
    .split("?")[0]
    .replace(/^\/+|\/+$/g, "")
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();
}

export function matchKeywords(text, keywords, channelDocId) {
  const folded = trFold(text);
  if (!folded) return [];
  const matched = [];
  for (const kw of keywords) {
    if (!kw.enabled || !kw.folded) continue;
    if (kw.channelIds?.length && channelDocId && !kw.channelIds.includes(channelDocId)) continue;
    if (folded.includes(kw.folded)) {
      if (kw.excludes?.some((ex) => ex && folded.includes(ex))) continue;
      matched.push(kw.word);
    }
  }
  return matched;
}

// ---------------------------------------------------------------------------
// 2. t.me/s/<handle> HTML AYRIŞTIRICI (BAĞIMSIZ, SAF JS)
// ---------------------------------------------------------------------------

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

export function parseTmeHtml(html, handle) {
  const posts = [];
  // Her mesaj bloğu data-post="<handle>/<id>" ile başlar
  const markerRe = /data-post="([^/"\s]+\/\d+)"/gi;
  const matches = [...html.matchAll(markerRe)];

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : html.length;
    const block = html.slice(start, end);
    const dataPost = matches[i][1];
    const msgId = Number(dataPost.split("/").pop());
    if (!Number.isFinite(msgId)) continue;

    // Mesaj metni (<div class="tgme_widget_message_text ...">...</div>)
    let text = "";
    const txtMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (txtMatch) {
      let raw = txtMatch[1]
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/p>/gi, "\n")
        .replace(/<[^>]+>/g, "");
      raw = decodeHtmlEntities(raw);
      text = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l, idx, arr) => l || (idx > 0 && arr[idx - 1]))
        .join("\n")
        .replace(/([🏷️📌💬📂🛍️🔗🔥⚡✅📢])\n+/g, "$1 ")
        .trim();
    }

    // Ürün fotoğrafları (tgme_widget_message_photo_wrap ... background-image:url('...'))
    const photoUrls = [];
    const phRe = /tgme_widget_message_photo_wrap[^>]*style="[^"]*url\(['"]?(https?:\/\/[^'")\s]+)/gi;
    for (const pm of block.matchAll(phRe)) {
      const u = decodeHtmlEntities(pm[1]);
      if (!photoUrls.includes(u)) photoUrls.push(u);
    }

    posts.push({
      msgId,
      handle,
      text,
      photoUrls,
      postUrl: `https://t.me/${handle}/${msgId}`,
    });
  }

  // Aynı msgId varsa tekilleştir, eskiden yeniye sırala
  const byId = new Map();
  for (const p of posts) byId.set(p.msgId, p);
  return [...byId.values()].sort((a, b) => a.msgId - b.msgId);
}

// ---------------------------------------------------------------------------
// 3. FIREBASE SERVICE ACCOUNT JWT (WEB CRYPTO) + FIRESTORE REST API
// ---------------------------------------------------------------------------

function b64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToArrayBuffer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

let cachedToken = { token: "", exp: 0 };

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken.token && cachedToken.exp - 60 > now) return cachedToken.token;

  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: sa.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signingInput = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
  const jwt = `${signingInput}.${b64url(sig)}`;

  const res = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  if (!res.ok) throw new Error(`OAuth token hatası (${res.status}): ${await res.text()}`);
  const data = await res.json();
  cachedToken = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return cachedToken.token;
}

export function fromFsValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ("mapValue" in v) return fromFsFields(v.mapValue.fields || {});
  return null;
}

export function fromFsFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = fromFsValue(v);
  return out;
}

export function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsValue) } };
  if (typeof val === "object") return { mapValue: { fields: toFsFields(val) } };
  return { stringValue: String(val) };
}

export function toFsFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = toFsValue(v);
  return fields;
}

class FirestoreClient {
  constructor(projectId, token) {
    this.base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
    this.headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  }

  async listCollection(name) {
    const res = await fetch(`${this.base}/${name}?pageSize=200`, { headers: this.headers });
    if (!res.ok) throw new Error(`Firestore list ${name} hatası: ${res.status}`);
    const data = await res.json();
    return (data.documents || []).map((d) => ({
      id: d.name.split("/").pop(),
      ...fromFsFields(d.fields),
    }));
  }

  async getDoc(path) {
    const res = await fetch(`${this.base}/${path}`, { headers: this.headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore get ${path} hatası: ${res.status}`);
    const data = await res.json();
    return fromFsFields(data.fields);
  }

  async patchDoc(path, obj) {
    const mask = Object.keys(obj).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
    const res = await fetch(`${this.base}/${path}?${mask}`, {
      method: "PATCH",
      headers: this.headers,
      body: JSON.stringify({ fields: toFsFields(obj) }),
    });
    if (!res.ok) throw new Error(`Firestore patch ${path} hatası: ${res.status}`);
  }

  async addDoc(col, obj) {
    const res = await fetch(`${this.base}/${col}`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ fields: toFsFields(obj) }),
    });
    if (!res.ok) throw new Error(`Firestore add ${col} hatası: ${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// 4. TELEGRAM BOT GÖNDERİMİ (METİN + TEK FOTO + ALBÜM)
// ---------------------------------------------------------------------------

function escHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildCaption(channelName, matchedWords, originalText, postUrl) {
  const tags = matchedWords
    .map((w) => "#" + w.replace(/[^a-zA-Z0-9çğıöşüÇĞİÖŞÜ_]+/g, "_").replace(/^_+|_+$/g, ""))
    .join(" ");
  const lines = [
    `📢 <b>${escHtml(channelName)}</b> kanalında paylaşıldı`,
    `🏷️ <b>Eşleşen:</b> ${escHtml(tags)}`,
  ];
  if (postUrl) lines.push(`🔗 <a href="${escHtml(postUrl)}">Orijinal Mesaja Git</a>`);
  const header = lines.join("\n");
  const body = escHtml((originalText || "").trim());
  return body ? `${header}\n\n${body}` : header;
}

async function sendTelegramDeal(botToken, chatId, captionHtml, photoUrls) {
  const api = `https://api.telegram.org/bot${botToken}`;
  const urls = (photoUrls || []).slice(0, 10);

  if (urls.length === 0) {
    const res = await fetch(`${api}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: captionHtml.slice(0, 4000), parse_mode: "HTML" }),
    });
    return res.ok;
  }

  const overflow = captionHtml.length > 1000;
  const photoCaption = overflow ? captionHtml.split("\n\n")[0].slice(0, 1000) : captionHtml;

  let ok = false;
  if (urls.length === 1) {
    const res = await fetch(`${api}/sendPhoto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, photo: urls[0], caption: photoCaption, parse_mode: "HTML" }),
    });
    ok = res.ok;
  } else {
    const media = urls.map((u, idx) => ({
      type: "photo",
      media: u,
      ...(idx === 0 ? { caption: photoCaption, parse_mode: "HTML" } : {}),
    }));
    const res = await fetch(`${api}/sendMediaGroup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, media }),
    });
    ok = res.ok;
  }

  // Telegram bazen dış CDN URL'sini çekemezse metin olarak yedek gönder
  if (!ok) {
    const res = await fetch(`${api}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: captionHtml.slice(0, 4000), parse_mode: "HTML" }),
    });
    return res.ok;
  }

  if (overflow) {
    await fetch(`${api}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: captionHtml.slice(0, 4000), parse_mode: "HTML" }),
    });
  }
  return true;
}

// ---------------------------------------------------------------------------
// 5. ANA TARAMA AKIŞI
// ---------------------------------------------------------------------------

async function runPoll(env) {
  const t0 = Date.now();
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const token = await getAccessToken(sa);
  const fs = new FirestoreClient(sa.project_id, token);

  const [rawChannels, rawKeywords] = await Promise.all([
    fs.listCollection("channels"),
    fs.listCollection("keywords"),
  ]);

  const channels = rawChannels
    .map((c) => ({
      id: c.id,
      handle: normalizeHandle(c.handle || c.username || ""),
      name: String(c.name || c.handle || ""),
      enabled: c.enabled !== false,
      lastMsgId: Number(c.lastMsgId || 0),
    }))
    .filter((c) => c.handle && !c.handle.startsWith("-") && !/^\d+$/.test(c.handle));

  const keywords = rawKeywords
    .map((k) => ({
      id: k.id,
      word: String(k.word || "").trim(),
      folded: trFold(k.word || ""),
      excludes: String(k.exclude || "").split(",").map((x) => trFold(x)).filter(Boolean),
      channelIds: Array.isArray(k.channelIds) ? k.channelIds.map(String) : [],
      enabled: k.enabled !== false,
    }))
    .filter((k) => k.word);

  const activeChannels = channels.filter((c) => c.enabled);
  const activeKeywords = keywords.filter((k) => k.enabled);

  let checkedTotal = 0;
  let matchedTotal = 0;
  const channelDetails = [];

  for (const ch of activeChannels) {
    try {
      const resp = await fetch(`https://t.me/s/${ch.handle}`, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; DealRadar/1.0)" },
      });
      if (!resp.ok) {
        channelDetails.push({ name: ch.name, newPosts: 0, matched: 0 });
        continue;
      }
      const posts = parseTmeHtml(await resp.text(), ch.handle);
      if (!posts.length) {
        channelDetails.push({ name: ch.name, newPosts: 0, matched: 0 });
        continue;
      }
      const latestId = posts[posts.length - 1].msgId;
      if (ch.lastMsgId === 0) {
        await fs.patchDoc(`channels/${ch.id}`, { lastMsgId: latestId });
        channelDetails.push({ name: ch.name, newPosts: 0, matched: 0 });
        continue;
      }
      if (latestId <= ch.lastMsgId) {
        channelDetails.push({ name: ch.name, newPosts: 0, matched: 0 });
        continue;
      }

      const newPosts = posts.filter((p) => p.msgId > ch.lastMsgId);
      await fs.patchDoc(`channels/${ch.id}`, { lastMsgId: latestId });
      checkedTotal += newPosts.length;

      let chMatched = 0;
      for (const p of newPosts) {
        const matched = matchKeywords(p.text, activeKeywords, ch.id);
        if (!matched.length) continue;
        const caption = buildCaption(ch.name, matched, p.text, p.postUrl);
        const ok = await sendTelegramDeal(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, caption, p.photoUrls);
        if (ok) {
          matchedTotal++;
          chMatched++;
          await fs.addDoc("matches", {
            channelName: ch.name,
            channelHandle: ch.handle,
            keywords: matched,
            text: p.text.slice(0, 1500),
            postUrl: p.postUrl,
            photoCount: p.photoUrls.length,
            createdAt: new Date().toISOString(),
          });
        }
      }
      channelDetails.push({ name: ch.name, newPosts: newPosts.length, matched: chMatched });
    } catch (err) {
      console.error(`[${ch.handle}] Hata:`, err);
      channelDetails.push({ name: ch.name, newPosts: 0, matched: 0 });
    }
  }

  const nowIso = new Date().toISOString();
  const durationSec = Math.round(((Date.now() - t0) / 1000) * 10) / 10;

  await fs.patchDoc("status/listener", {
    online: true,
    lastSeen: nowIso,
    activeChannels: activeChannels.length,
    activeKeywords: activeKeywords.length,
    engine: "Cloudflare Workers (1 dk)",
  });

  // Yalnızca yeni gönderi kontrol edildiyse veya son log 5+ dk önceyse log ekle
  // (böylece 40'lık geçmiş birkaç saatlik veriyi gösterir, her boş dakikada taşmaz)
  const logsDoc = await fs.getDoc("status/logs");
  const existing = Array.isArray(logsDoc?.runs) ? logsDoc.runs : [];
  const lastAt = existing[0]?.at ? new Date(existing[0].at).getTime() : 0;
  const shouldLog = checkedTotal > 0 || matchedTotal > 0 || (Date.now() - lastAt) >= 5 * 60 * 1000;

  if (shouldLog) {
    const entry = {
      at: nowIso,
      durationSec,
      checked: checkedTotal,
      matched: matchedTotal,
      activeChannels: activeChannels.length,
      activeKeywords: activeKeywords.length,
      channels: channelDetails,
      runUrl: "",
    };
    await fs.patchDoc("status/logs", { runs: [entry, ...existing.slice(0, 39)] });
  }

  const result = { ok: true, checkedTotal, matchedTotal, durationSec };
  console.log("DealRadar poll:", JSON.stringify(result));
  return result;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runPoll(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", engine: "cloudflare-workers" });
    }
    if (url.pathname === "/run" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      if (auth !== `Bearer ${env.TELEGRAM_BOT_TOKEN}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      return Response.json(await runPoll(env));
    }
    return new Response("DealRadar Worker aktif (her 1 dakikada bir otomatik taranır).", { status: 200 });
  },
};
