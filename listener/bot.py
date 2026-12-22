#!/usr/bin/env python3
"""
DealRadar Listener — Gerçek zamanlı Telegram İndirim Kanalı Filtreleyici.

- Firebase Firestore'daki `channels` ve `keywords` koleksiyonlarını `on_snapshot`
  ile canlı dinler (Web / iPhone / Mac uygulamasından eklenen her kanal veya
  kelime < 1 saniyede aktif olur, yeniden başlatma gerekmez).
- Telethon (Telegram Client API) ile üye olduğunuz tüm public/private kanalları
  anlık dinler (tekli fotoğraf, çoklu fotoğraf albümü ve metin mesajları dahil).
- Türkçe karakter duyarlı eşleştirme (tr_fold) yapar; isteğe bağlı hariç tutma
  (exclude) kelimelerini destekler.
- Eşleşen mesajları tüm içeriği, resimleri ve "Hangi kanalda paylaşıldı" bilgisiyle
  kendi Telegram botunuza yönlendirir ve Firestore `matches` koleksiyonuna kaydeder.

Kullanım:
  python bot.py                  # Dinleyiciyi başlat
  python bot.py --list-dialogs   # Üye olduğunuz kanalları (username ve ID) listele
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import html
import io
import json
import logging
import os
import re
import sys
import threading
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import requests
from dotenv import load_dotenv

log = logging.getLogger("dealradar")

# --------------------------------------------------------------------------- #
# 1. TÜRKÇE METİN NORMALİZASYONU VE EŞLEŞTİRME
# --------------------------------------------------------------------------- #

_TR_UPPER_MAP = str.maketrans({"I": "ı", "İ": "i", "Â": "â", "Î": "î", "Û": "û"})
_TR_ASCII_MAP = str.maketrans({
    "ı": "i", "ş": "s", "ğ": "g", "ü": "u", "ö": "o", "ç": "c", "â": "a", "î": "i", "û": "u",
})


def tr_fold(text: str) -> str:
    """Türkçe büyük/küçük harf ve aksan duyarsız normalizasyon."""
    if not text:
        return ""
    text = unicodedata.normalize("NFC", text)
    text = text.translate(_TR_UPPER_MAP).lower().replace("i\u0307", "i")
    text = text.translate(_TR_ASCII_MAP)
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", text).strip()


def normalize_channel_handle(raw: str) -> str:
    """'@indirimkanali', 'https://t.me/indirimkanali', '-100123456' -> temiz tanımlayıcı."""
    s = (raw or "").strip()
    s = re.sub(r"^(?:https?://)?(www\.)?(t\.me|telegram\.me)/", "", s, flags=re.I)
    s = s.split("?")[0].strip("/").lstrip("@").strip()
    return s.lower()


@dataclass
class ChannelRule:
    doc_id: str
    handle: str  # normalize edilmiş username veya "-100..." numeric ID
    name: str
    enabled: bool = True


@dataclass
class KeywordRule:
    doc_id: str
    word: str
    folded: str
    excludes: list[str] = field(default_factory=list)  # folded hariç tutma kelimeleri
    channel_ids: list[str] = field(default_factory=list)  # boş = tüm kanallar
    enabled: bool = True


def match_channel(
    channels: list[ChannelRule],
    chat_id: Optional[int],
    username: Optional[str],
    title: Optional[str] = None,
) -> Optional[ChannelRule]:
    """Gelen mesajın takip edilen kanallardan birine ait olup olmadığını kontrol eder."""
    u_norm = normalize_channel_handle(username or "")
    id_str = str(chat_id) if chat_id is not None else ""
    # Telethon channel ID bazen pozitif (12345), bazen -10012345 olabilir
    alt_id = id_str.removeprefix("-100") if id_str.startswith("-100") else (f"-100{id_str}" if id_str else "")
    t_fold = tr_fold(title or "")

    for ch in channels:
        if not ch.enabled:
            continue
        h = normalize_channel_handle(ch.handle)
        if not h:
            continue
        if u_norm and h == u_norm:
            return ch
        if id_str and h in (id_str, alt_id):
            return ch
        if t_fold and tr_fold(ch.name) == t_fold and not u_norm:
            return ch
    return None


def match_keywords(
    text: str,
    keywords: list[KeywordRule],
    channel_doc_id: Optional[str] = None,
) -> list[str]:
    """Metinde eşleşen aktif anahtar kelimelerin listesini döndürür."""
    folded = tr_fold(text)
    if not folded:
        return []
    matched: list[str] = []
    for kw in keywords:
        if not kw.enabled or not kw.folded:
            continue
        if kw.channel_ids and channel_doc_id and channel_doc_id not in kw.channel_ids:
            continue
        if kw.folded in folded:
            if kw.excludes and any(ex in folded for ex in kw.excludes if ex):
                continue
            matched.append(kw.word)
    return matched


# --------------------------------------------------------------------------- #
# 2. TELEGRAM BOT YÖNLENDİRİCİ (METİN + TEK FOTO + ALBÜM)
# --------------------------------------------------------------------------- #


def _esc(s: str) -> str:
    return html.escape(s or "", quote=False)


def build_forward_caption(
    channel_name: str,
    matched_words: list[str],
    original_text: str,
    post_url: Optional[str] = None,
) -> str:
    tags = " ".join(f"#{re.sub(r'[^a-zA-Z0-9çğıöşüÇĞİÖŞÜ_]+', '_', w).strip('_')}" for w in matched_words)
    header_lines = [
        f"📢 <b>{_esc(channel_name)}</b> kanalında paylaşıldı",
        f"🏷️ <b>Eşleşen:</b> {_esc(tags)}",
    ]
    if post_url:
        header_lines.append(f'🔗 <a href="{_esc(post_url)}">Orijinal Mesaja Git</a>')
    header = "\n".join(header_lines)
    body = _esc(original_text.strip())
    return f"{header}\n\n{body}" if body else header


def send_deal_via_bot(
    bot_token: str,
    chat_id: str,
    caption_html: str,
    photos: list[bytes],
) -> bool:
    """Eşleşen ilanı resimleriyle birlikte kullanıcının Telegram botuna gönderir."""
    api = f"https://api.telegram.org/bot{bot_token}"
    try:
        if not photos:
            # Sadece metin (4096 karakter sınırına göre böl)
            for i in range(0, max(1, len(caption_html)), 4000):
                r = requests.post(
                    f"{api}/sendMessage",
                    json={
                        "chat_id": chat_id,
                        "text": caption_html[i:i + 4000],
                        "parse_mode": "HTML",
                        "disable_web_page_preview": False,
                    },
                    timeout=30,
                )
                if not r.ok:
                    log.error("sendMessage hatası %s: %s", r.status_code, r.text[:300])
                    return False
            return True

        # Fotoğraf caption sınırı 1024 karakterdir; uzunsa fotoyu başlıkla atıp tam metni altına ekle
        overflow = len(caption_html) > 1000
        photo_caption = caption_html if not overflow else caption_html.split("\n\n", 1)[0][:1000]

        if len(photos) == 1:
            r = requests.post(
                f"{api}/sendPhoto",
                data={"chat_id": chat_id, "caption": photo_caption, "parse_mode": "HTML"},
                files={"photo": ("deal.jpg", io.BytesIO(photos[0]), "image/jpeg")},
                timeout=45,
            )
            if not r.ok:
                log.error("sendPhoto hatası %s: %s", r.status_code, r.text[:300])
                return False
        else:
            # Çoklu fotoğraf albümü (en fazla 10 medya)
            media = []
            files = {}
            for idx, img_bytes in enumerate(photos[:10]):
                attach_name = f"photo{idx}"
                item = {"type": "photo", "media": f"attach://{attach_name}"}
                if idx == 0:
                    item["caption"] = photo_caption
                    item["parse_mode"] = "HTML"
                media.append(item)
                files[attach_name] = (f"deal_{idx}.jpg", io.BytesIO(img_bytes), "image/jpeg")
            r = requests.post(
                f"{api}/sendMediaGroup",
                data={"chat_id": chat_id, "media": json.dumps(media)},
                files=files,
                timeout=60,
            )
            if not r.ok:
                log.error("sendMediaGroup hatası %s: %s", r.status_code, r.text[:300])
                return False

        if overflow:
            for i in range(0, len(caption_html), 4000):
                requests.post(
                    f"{api}/sendMessage",
                    json={"chat_id": chat_id, "text": caption_html[i:i + 4000], "parse_mode": "HTML"},
                    timeout=30,
                )
        return True
    except requests.RequestException as exc:
        log.error("Telegram bot gönderim hatası: %s", exc)
        return False


# --------------------------------------------------------------------------- #
# 3. FİRESTORE CANLI SENKRONİZASYON DEPOSU
# --------------------------------------------------------------------------- #


class LiveRulesStore:
    """Firestore'dan `channels` ve `keywords` koleksiyonlarını gerçek zamanlı dinler."""

    def __init__(self, creds_path: str):
        import firebase_admin
        from firebase_admin import credentials, firestore

        if not firebase_admin._apps:
            cred = credentials.Certificate(creds_path)
            firebase_admin.initialize_app(cred)
        self.db = firestore.client()
        self._lock = threading.Lock()
        self.channels: list[ChannelRule] = []
        self.keywords: list[KeywordRule] = []
        self._watches = []

    def start(self) -> None:
        def on_channels(docs, _changes, _read_time):
            parsed: list[ChannelRule] = []
            for d in docs:
                data = d.to_dict() or {}
                handle = normalize_channel_handle(str(data.get("handle") or data.get("username") or ""))
                if not handle:
                    continue
                parsed.append(ChannelRule(
                    doc_id=d.id,
                    handle=handle,
                    name=str(data.get("name") or handle),
                    enabled=bool(data.get("enabled", True)),
                ))
            with self._lock:
                self.channels = parsed
            log.info("[Firestore] Kanallar güncellendi: %d aktif / %d toplam",
                     sum(1 for c in parsed if c.enabled), len(parsed))
            self.write_heartbeat()

        def on_keywords(docs, _changes, _read_time):
            parsed: list[KeywordRule] = []
            for d in docs:
                data = d.to_dict() or {}
                word = str(data.get("word") or "").strip()
                if not word:
                    continue
                raw_exc = data.get("exclude") or ""
                excludes = [tr_fold(x) for x in str(raw_exc).split(",") if x.strip()]
                ch_ids = data.get("channelIds") or []
                if not isinstance(ch_ids, list):
                    ch_ids = []
                parsed.append(KeywordRule(
                    doc_id=d.id,
                    word=word,
                    folded=tr_fold(word),
                    excludes=excludes,
                    channel_ids=[str(x) for x in ch_ids],
                    enabled=bool(data.get("enabled", True)),
                ))
            with self._lock:
                self.keywords = parsed
            log.info("[Firestore] Anahtar kelimeler güncellendi: %d aktif / %d toplam",
                     sum(1 for k in parsed if k.enabled), len(parsed))
            self.write_heartbeat()

        self._watches.append(self.db.collection("channels").on_snapshot(on_channels))
        self._watches.append(self.db.collection("keywords").on_snapshot(on_keywords))

    def snapshot(self) -> tuple[list[ChannelRule], list[KeywordRule]]:
        with self._lock:
            return list(self.channels), list(self.keywords)

    def write_heartbeat(self, online: bool = True) -> None:
        try:
            with self._lock:
                ch_cnt = sum(1 for c in self.channels if c.enabled)
                kw_cnt = sum(1 for k in self.keywords if k.enabled)
            self.db.collection("status").document("listener").set({
                "online": online,
                "lastSeen": dt.datetime.now(dt.timezone.utc).isoformat(),
                "activeChannels": ch_cnt,
                "activeKeywords": kw_cnt,
            }, merge=True)
        except Exception as exc:
            log.warning("Heartbeat yazılamadı: %s", exc)

    def record_match(
        self,
        channel_name: str,
        channel_handle: str,
        matched_words: list[str],
        text: str,
        post_url: Optional[str],
        photo_count: int,
    ) -> None:
        try:
            self.db.collection("matches").add({
                "channelName": channel_name,
                "channelHandle": channel_handle,
                "keywords": matched_words,
                "text": text[:1500],
                "postUrl": post_url or "",
                "photoCount": photo_count,
                "createdAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            })
        except Exception as exc:
            log.warning("Match Firestore'a yazılamadı: %s", exc)

    def stop(self) -> None:
        self.write_heartbeat(online=False)
        for w in self._watches:
            try:
                w.unsubscribe()
            except Exception:
                pass


# --------------------------------------------------------------------------- #
# 4. TELETHON GERÇEK ZAMANLI DİNLEYİCİ
# --------------------------------------------------------------------------- #


async def run_listener(list_dialogs_only: bool = False) -> int:
    from telethon import TelegramClient, events

    api_id_raw = os.getenv("TG_API_ID", "").strip()
    api_hash = os.getenv("TG_API_HASH", "").strip()
    bot_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    creds_path = os.getenv("FIREBASE_CREDENTIALS", "../serviceAccountKey.json").strip()

    if not api_id_raw or not api_hash:
        log.error("TG_API_ID ve TG_API_HASH (.env içinde) zorunludur. https://my.telegram.org adresinden alabilirsiniz.")
        return 2

    session_file = str(Path(__file__).resolve().parent / "dealradar_user")
    client = TelegramClient(session_file, int(api_id_raw), api_hash)
    await client.start()

    if list_dialogs_only:
        print("\nÜye olduğunuz Telegram Kanalları ve Grupları:\n")
        async for dialog in client.iter_dialogs():
            if dialog.is_channel:
                uname = getattr(dialog.entity, "username", None)
                handle = f"@{uname}" if uname else str(dialog.id)
                print(f"  {dialog.name:<40} | {handle}")
        await client.disconnect()
        return 0

    if not bot_token or not chat_id:
        log.error("TELEGRAM_BOT_TOKEN ve TELEGRAM_CHAT_ID zorunludur.")
        await client.disconnect()
        return 2

    resolved_creds = Path(creds_path)
    if not resolved_creds.is_absolute():
        resolved_creds = (Path(__file__).resolve().parent / resolved_creds).resolve()
    if not resolved_creds.exists():
        log.error("Firebase anahtar dosyası bulunamadı: %s", resolved_creds)
        await client.disconnect()
        return 2

    store = LiveRulesStore(str(resolved_creds))
    store.start()

    async def process_post(chat, text: str, messages: list) -> None:
        channels, keywords = store.snapshot()
        chat_id_num = getattr(chat, "id", None)
        username = getattr(chat, "username", None)
        title = getattr(chat, "title", None) or username or str(chat_id_num)

        matched_ch = match_channel(channels, chat_id_num, username, title)
        if matched_ch is None:
            return
        matched_words = match_keywords(text, keywords, matched_ch.doc_id)
        if not matched_words:
            return

        log.info("🎯 EŞLEŞME [%s] (%s): %s", matched_ch.name, ", ".join(matched_words), text[:80].replace("\n", " "))

        photos: list[bytes] = []
        for m in messages:
            if getattr(m, "photo", None):
                try:
                    raw = await client.download_media(m, file=bytes)
                    if isinstance(raw, (bytes, bytearray)):
                        photos.append(bytes(raw))
                except Exception as exc:
                    log.warning("Fotoğraf indirilemedi: %s", exc)

        first_id = getattr(messages[0], "id", None) if messages else None
        post_url = f"https://t.me/{username}/{first_id}" if (username and first_id) else None
        caption = build_forward_caption(matched_ch.name, matched_words, text, post_url)

        ok = await asyncio.to_thread(send_deal_via_bot, bot_token, chat_id, caption, photos)
        if ok:
            store.record_match(matched_ch.name, matched_ch.handle, matched_words, text, post_url, len(photos))

    @client.on(events.Album)
    async def on_album(event):
        chat = await event.get_chat()
        text = event.raw_text or ""
        if not text:
            text = "\n".join(m.raw_text for m in event.messages if getattr(m, "raw_text", None))
        await process_post(chat, text, list(event.messages))

    @client.on(events.NewMessage)
    async def on_new_message(event):
        # Albümün parçası olan mesajlar on_album'da toplu işlenir
        if event.message.grouped_id is not None:
            return
        chat = await event.get_chat()
        await process_post(chat, event.raw_text or "", [event.message])

    # Periyodik heartbeat (5 dakikada bir)
    async def heartbeat_loop():
        while True:
            await asyncio.sleep(300)
            store.write_heartbeat(online=True)

    hb_task = asyncio.create_task(heartbeat_loop())
    log.info("🚀 DealRadar dinleyici aktif! Yeni indirim mesajları bekleniyor...")
    try:
        await client.run_until_disconnected()
    finally:
        hb_task.cancel()
        store.stop()
    return 0


def main() -> int:
    load_dotenv(Path(__file__).resolve().parent / ".env")
    parser = argparse.ArgumentParser(description="DealRadar Telegram İndirim Kanalı Dinleyici")
    parser.add_argument("--list-dialogs", action="store_true", help="Üye olduğunuz kanalları listele ve çık.")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stdout,
    )
    return asyncio.run(run_listener(list_dialogs_only=args.list_dialogs))


if __name__ == "__main__":
    sys.exit(main())
