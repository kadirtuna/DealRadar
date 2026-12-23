import test from "node:test";
import assert from "node:assert/strict";
import {
  trFold,
  normalizeHandle,
  matchKeywords,
  parseTmeHtml,
  buildCaption,
  toFsFields,
  fromFsFields,
} from "./src/index.js";

test("trFold handles Turkish uppercase/lowercase & accents", () => {
  assert.equal(trFold("AYAKKABI İNDİRİMİ ŞOK FİYAT"), "ayakkabi indirimi sok fiyat");
  assert.equal(trFold("Çanta & Gözlük"), "canta & gozluk");
});

test("normalizeHandle cleans @, t.me and query strings", () => {
  assert.equal(normalizeHandle("@OnuAl_Firsat"), "onual_firsat");
  assert.equal(normalizeHandle("https://t.me/onual_ekstra?foo=1"), "onual_ekstra");
  assert.equal(normalizeHandle("t.me/test_chan/"), "test_chan");
});

test("matchKeywords supports Turkish & exclude words", () => {
  const kws = [
    { word: "ayakkabı", folded: trFold("ayakkabı"), excludes: [trFold("bebek")], enabled: true },
    { word: "çanta", folded: trFold("çanta"), excludes: [], enabled: true },
  ];
  assert.deepEqual(matchKeywords("Nike AYAKKABI 999 TL", kws), ["ayakkabı"]);
  assert.deepEqual(matchKeywords("Bebek ayakkabısı 200 TL", kws), []);
  assert.deepEqual(matchKeywords("Deri ÇANTA + koşu ayakkabısı", kws), ["ayakkabı", "çanta"]);
});

test("parseTmeHtml extracts msgId, text, and photos", () => {
  const html = `
    <div class="tgme_widget_message" data-post="onual_firsat/201">
      <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn.telesco.pe/a.jpg')"></a>
      <div class="tgme_widget_message_text">Nike Ayakkabı<br/>🏷️<br/>999 TL</div>
    </div>
    <div class="tgme_widget_message" data-post="onual_firsat/202">
      <div class="tgme_widget_message_text">Deri Çanta 450 TL</div>
    </div>`;
  const posts = parseTmeHtml(html, "onual_firsat");
  assert.deepEqual(posts.map((p) => p.msgId), [201, 202]);
  assert.deepEqual(posts[0].photoUrls, ["https://cdn.telesco.pe/a.jpg"]);
  assert.ok(posts[0].text.includes("🏷️ 999 TL"));
  assert.equal(posts[1].postUrl, "https://t.me/onual_firsat/202");
});

test("Firestore value round-trip", () => {
  const sample = { ok: true, count: 5, score: 2.5, tags: ["a", "b"], nested: { name: "x" } };
  assert.deepEqual(fromFsFields(toFsFields(sample)), sample);
});

test("buildCaption formats channel, tags and escapes HTML", () => {
  const cap = buildCaption("OnuAl: Ekstra", ["ayakkabı"], "Nike <özel> 999 TL", "https://t.me/onual_ekstra/1");
  assert.ok(cap.includes("<b>OnuAl: Ekstra</b> kanalında paylaşıldı"));
  assert.ok(cap.includes("#ayakkabı"));
  assert.ok(cap.includes("&lt;özel&gt;"));
});
