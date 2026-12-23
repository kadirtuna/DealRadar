#!/usr/bin/env python3
"""
DealRadar Public Channel Watcher — Anlık (15 sn) Mac arka plan servisi + 7/24 GitHub Actions yedeği.

- Firebase Firestore'daki `channels` ve `keywords` koleksiyonlarını canlı okur.
- Herkese açık (`@username`) Telegram kanallarını `https://t.me/s/<handle>` üzerinden
  TG_API_ID gerekmeden tarar; metin, link ve ürün fotoğraflarını indirir.
- Eşleşen mesajları tüm içeriği, resimleri ve "X kanalında paylaşıldı" başlığıyla
  Telegram botunuza gönderir ve Firestore `matches` koleksiyonuna kaydeder.
- `lastMsgId` bilgisini Firestore'da her kanalın dokümanında tuttuğu için Mac servisi
  ve GitHub Actions aynı anda çalışsa bile çift mesaj göndermez.

Kullanım:
  python public_watcher.py            # Mac'te sürekli dinleme (varsayılan 15 sn aralıkla)
  python public_watcher.py --once     # Tek seferlik tarama (GitHub Actions için)
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import logging
import os
import re
import signal
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import requests
from bs4 import BeautifulSoup
from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bot as core  # noqa: E402

log = logging.getLogger("dealradar.public")

HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0 Safari/537.36"
    ),
    "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.5",
}


@dataclass
class PublicPost:
    msg_id: int
    handle: str
    text: str
    photo_urls: list[str]
    post_url: str


def parse_tme_channel_html(html_bytes: bytes, handle: str) -> list[PublicPost]:
    """`https://t.me/s/<handle>` HTML'inden mesajları (eskiden yeniye) çıkarır."""
    soup = BeautifulSoup(html_bytes, "html.parser")
    posts: list[PublicPost] = []
    for msg in soup.select(".tgme_widget_message"):
        data_post = (msg.get("data-post") or "").strip()
        if "/" not in data_post:
            continue
        try:
            msg_id = int(data_post.rsplit("/", 1)[-1])
        except ValueError:
            continue
        txt_el = msg.select_one(".tgme_widget_message_text")
        text = ""
        if txt_el is not None:
            for br in txt_el.find_all("br"):
                br.replace_with("\n")
            text = re.sub(r"\n{3,}", "\n\n", txt_el.get_text("\n", strip=True)).strip()
            # Satır içi emoji/etiket kopmalarını düzelt ("🏷️\n450 TL" -> "🏷️ 450 TL")
            text = re.sub(r"([🏷️📌💬📂🛍️🔗🔥⚡✅📢])\n+", r"\1 ", text)
        photos: list[str] = []
        for ph in msg.select(".tgme_widget_message_photo_wrap"):
            m = re.search(r"url\(['\"]?(https?://[^'\"\)]+)", ph.get("style") or "")
            if m and m.group(1) not in photos:
                photos.append(m.group(1))
        posts.append(PublicPost(
            msg_id=msg_id,
            handle=handle,
            text=text,
            photo_urls=photos,
            post_url=f"https://t.me/{handle}/{msg_id}",
        ))
    posts.sort(key=lambda p: p.msg_id)
    return posts


def fetch_channel_posts(session: requests.Session, handle: str, timeout: int = 15) -> list[PublicPost]:
    url = f"https://t.me/s/{handle}"
    try:
        r = session.get(url, timeout=timeout)
        if r.status_code == 404:
            return []
        r.raise_for_status()
        return parse_tme_channel_html(r.content, handle)
    except requests.RequestException as exc:
        log.warning("[%s] t.me/s/ alınamadı: %s", handle, exc)
        return []


def download_photos(session: requests.Session, urls: list[str], timeout: int = 20) -> list[bytes]:
    out: list[bytes] = []
    for u in urls[:10]:
        try:
            r = session.get(u, timeout=timeout)
            if r.ok and r.content:
                out.append(r.content)
        except requests.RequestException as exc:
            log.warning("Fotoğraf indirilemedi (%s): %s", u[:60], exc)
    return out


def _init_firestore():
    import firebase_admin
    from firebase_admin import credentials, firestore

    if not firebase_admin._apps:
        raw_json = os.getenv("FIREBASE_CREDENTIALS_JSON", "").strip()
        if raw_json:
            cred = credentials.Certificate(json.loads(raw_json))
        else:
            creds_path = os.getenv("FIREBASE_CREDENTIALS", "../serviceAccountKey.json").strip()
            p = Path(creds_path)
            if not p.is_absolute():
                p = (Path(__file__).resolve().parent / p).resolve()
            if not p.exists():
                raise FileNotFoundError(f"Firebase anahtarı bulunamadı: {p}")
            cred = credentials.Certificate(str(p))
        firebase_admin.initialize_app(cred)
    return firestore.client()


def _load_rules_once(db) -> tuple[list[tuple[core.ChannelRule, int]], list[core.KeywordRule]]:
    channels: list[tuple[core.ChannelRule, int]] = []
    for d in db.collection("channels").stream():
        data = d.to_dict() or {}
        handle = core.normalize_channel_handle(str(data.get("handle") or data.get("username") or ""))
        if not handle or handle.startswith("-") or handle.isdigit():
            continue  # Sadece public @username kanallar t.me/s/ ile okunabilir
        rule = core.ChannelRule(
            doc_id=d.id,
            handle=handle,
            name=str(data.get("name") or handle),
            enabled=bool(data.get("enabled", True)),
        )
        last_id = int(data.get("lastMsgId") or 0)
        channels.append((rule, last_id))

    keywords: list[core.KeywordRule] = []
    for d in db.collection("keywords").stream():
        data = d.to_dict() or {}
        word = str(data.get("word") or "").strip()
        if not word:
            continue
        excludes = [core.tr_fold(x) for x in str(data.get("exclude") or "").split(",") if x.strip()]
        ch_ids = data.get("channelIds") if isinstance(data.get("channelIds"), list) else []
        keywords.append(core.KeywordRule(
            doc_id=d.id,
            word=word,
            folded=core.tr_fold(word),
            excludes=excludes,
            channel_ids=[str(x) for x in ch_ids],
            enabled=bool(data.get("enabled", True)),
        ))
    return channels, keywords


def _claim_new_max_id(db, doc_id: str, new_max_id: int) -> int:
    """Atomik olarak lastMsgId'yi günceller ve önceki lastMsgId değerini döndürür (çift gönderimi önler)."""
    from firebase_admin import firestore

    ref = db.collection("channels").document(doc_id)

    @firestore.transactional
    def _txn(transaction):
        snap = ref.get(transaction=transaction)
        prev = int((snap.to_dict() or {}).get("lastMsgId") or 0)
        if new_max_id > prev:
            transaction.set(ref, {"lastMsgId": new_max_id}, merge=True)
        return prev

    return _txn(db.transaction())


def poll_once(db, session: requests.Session, bot_token: str, chat_id: str, backfill: int = 0) -> int:
    t0 = time.monotonic()
    channels, keywords = _load_rules_once(db)
    active_ch = [c for c, _ in channels if c.enabled]
    active_kw = [k for k in keywords if k.enabled]
    sent_total = 0
    checked_total = 0
    channel_details: list[dict] = []

    for ch, cached_last_id in channels:
        if not ch.enabled:
            continue
        posts = fetch_channel_posts(session, ch.handle)
        if not posts:
            channel_details.append({"name": ch.name, "newPosts": 0, "matched": 0})
            continue
        latest_id = posts[-1].msg_id

        # İlk kez taranan kanal: eski mesajları spam'lamadan imleci en sona (veya backfill kadar geriye) koy
        if cached_last_id == 0:
            init_id = posts[-1 - backfill].msg_id if (backfill > 0 and len(posts) > backfill) else latest_id
            prev = _claim_new_max_id(db, ch.doc_id, init_id)
            if prev == 0:
                log.info("[%s] İlk kurulum imleci ayarlandı: lastMsgId=%d", ch.name, init_id)
                if backfill == 0:
                    channel_details.append({"name": ch.name, "newPosts": 0, "matched": 0})
                    continue
                cached_last_id = init_id
            else:
                cached_last_id = prev

        if latest_id <= cached_last_id:
            channel_details.append({"name": ch.name, "newPosts": 0, "matched": 0})
            continue

        # İmleci atomik olarak ilerlet; başka bir worker (Mac / GitHub Actions) zaten ilerlettiyse atla
        prev_id = _claim_new_max_id(db, ch.doc_id, latest_id)
        new_posts = [p for p in posts if p.msg_id > prev_id]
        if not new_posts:
            channel_details.append({"name": ch.name, "newPosts": 0, "matched": 0})
            continue

        checked_total += len(new_posts)
        ch_matched = 0
        log.info("[%s] %d yeni gönderi kontrol ediliyor (#%d..#%d)", ch.name, len(new_posts), new_posts[0].msg_id, new_posts[-1].msg_id)
        for p in new_posts:
            matched = core.match_keywords(p.text, keywords, ch.doc_id)
            if not matched:
                continue
            log.info("🎯 EŞLEŞME [%s] (%s): %s", ch.name, ", ".join(matched), p.text[:80].replace("\n", " "))
            photos = download_photos(session, p.photo_urls)
            caption = core.build_forward_caption(ch.name, matched, p.text, p.post_url)
            if core.send_deal_via_bot(bot_token, chat_id, caption, photos):
                sent_total += 1
                ch_matched += 1
                try:
                    db.collection("matches").add({
                        "channelName": ch.name,
                        "channelHandle": ch.handle,
                        "keywords": matched,
                        "text": p.text[:1500],
                        "postUrl": p.post_url,
                        "photoCount": len(photos),
                        "createdAt": dt.datetime.now(dt.timezone.utc).isoformat(),
                    })
                except Exception as exc:
                    log.warning("Match Firestore'a yazılamadı: %s", exc)
        channel_details.append({"name": ch.name, "newPosts": len(new_posts), "matched": ch_matched})

    now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
    duration_sec = round(time.monotonic() - t0, 1)
    gh_url = ""
    if os.getenv("GITHUB_SERVER_URL") and os.getenv("GITHUB_REPOSITORY") and os.getenv("GITHUB_RUN_ID"):
        gh_url = f"{os.getenv('GITHUB_SERVER_URL')}/{os.getenv('GITHUB_REPOSITORY')}/actions/runs/{os.getenv('GITHUB_RUN_ID')}"

    # Heartbeat + tarama logu (status/logs dokümanında son 40 çalışma)
    try:
        db.collection("status").document("listener").set({
            "online": True,
            "lastSeen": now_iso,
            "activeChannels": len(active_ch),
            "activeKeywords": len(active_kw),
        }, merge=True)

        logs_ref = db.collection("status").document("logs")
        existing = (logs_ref.get().to_dict() or {}).get("runs") or []
        entry = {
            "at": now_iso,
            "durationSec": duration_sec,
            "checked": checked_total,
            "matched": sent_total,
            "activeChannels": len(active_ch),
            "activeKeywords": len(active_kw),
            "channels": channel_details,
            "runUrl": gh_url,
        }
        updated = [entry] + [r for r in existing if isinstance(r, dict)][:39]
        logs_ref.set({"runs": updated})
    except Exception as exc:
        log.warning("Heartbeat/log yazılamadı: %s", exc)

    return sent_total


def main() -> int:
    load_dotenv(Path(__file__).resolve().parent / ".env")
    parser = argparse.ArgumentParser(description="DealRadar Public Kanal Tarayıcı (15 sn Mac / 7/24 Bulut)")
    parser.add_argument("--once", action="store_true", help="Tek sefer tarayıp çık (GitHub Actions için).")
    parser.add_argument("--interval", type=int, default=int(os.getenv("POLL_INTERVAL", "15")),
                        help="Tarama aralığı saniye (varsayılan 15 sn).")
    parser.add_argument("--backfill", type=int, default=0,
                        help="İlk kez görülen kanalda sondan kaç mesaj kontrol edilsin (varsayılan 0).")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stdout,
    )

    bot_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    if not bot_token or not chat_id:
        log.error("TELEGRAM_BOT_TOKEN ve TELEGRAM_CHAT_ID zorunludur.")
        return 2

    db = _init_firestore()
    session = requests.Session()
    session.headers.update(HTTP_HEADERS)

    if args.once:
        sent = poll_once(db, session, bot_token, chat_id, backfill=args.backfill)
        log.info("Tarama tamamlandı (gönderilen=%d).", sent)
        return 0

    stop = False

    def _sig(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGINT, _sig)
    signal.signal(signal.SIGTERM, _sig)

    log.info("🚀 DealRadar anlık takip servisi başladı (%d sn aralıkla taranıyor)...", args.interval)
    while not stop:
        try:
            poll_once(db, session, bot_token, chat_id, backfill=args.backfill)
        except Exception as exc:
            log.error("Tarama döngüsü hatası: %s", exc)
        for _ in range(max(1, args.interval)):
            if stop:
                break
            time.sleep(1)

    try:
        db.collection("status").document("listener").set({"online": False}, merge=True)
    except Exception:
        pass
    log.info("DealRadar servisi durduruldu.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
