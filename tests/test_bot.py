"""DealRadar listener birim testleri."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "listener"))
import bot as b  # noqa: E402


def test_tr_fold_turkish_chars():
    assert b.tr_fold("AYAKKABI İNDİRİMİ ŞOK FİYAT") == "ayakkabi indirimi sok fiyat"
    assert b.tr_fold("Çanta & Gözlük") == "canta & gozluk"


@pytest.mark.parametrize("raw,expected", [
    ("@SicakFirsatlar", "sicakfirsatlar"),
    ("https://t.me/SicakFirsatlar?foo=1", "sicakfirsatlar"),
    ("t.me/indirim_kanali/", "indirim_kanali"),
    ("-1001987654321", "-1001987654321"),
])
def test_normalize_channel_handle(raw, expected):
    assert b.normalize_channel_handle(raw) == expected


def test_match_channel_public_and_private():
    channels = [
        b.ChannelRule(doc_id="c1", handle="firsatkanali", name="Fırsat Kanalı", enabled=True),
        b.ChannelRule(doc_id="c2", handle="-1001234567890", name="Gizli Kanal", enabled=True),
        b.ChannelRule(doc_id="c3", handle="pasifkanal", name="Pasif", enabled=False),
    ]
    assert b.match_channel(channels, 999, "FirsatKanali", "Fırsat").doc_id == "c1"
    assert b.match_channel(channels, 1234567890, None, "Gizli Kanal").doc_id == "c2"
    assert b.match_channel(channels, -1001234567890, None, "Gizli Kanal").doc_id == "c2"
    assert b.match_channel(channels, 111, "pasifkanal", "Pasif") is None
    assert b.match_channel(channels, 222, "baskakanal", "Başka") is None


def test_match_keywords_turkish_and_excludes():
    kws = [
        b.KeywordRule(doc_id="k1", word="ayakkabı", folded=b.tr_fold("ayakkabı"), excludes=[b.tr_fold("bebek"), b.tr_fold("çocuk")]),
        b.KeywordRule(doc_id="k2", word="çanta", folded=b.tr_fold("çanta")),
        b.KeywordRule(doc_id="k3", word="kulaklık", folded=b.tr_fold("kulaklık"), enabled=False),
    ]
    assert b.match_keywords("Nike Spor AYAKKABI %50 indirimde!", kws) == ["ayakkabı"]
    assert b.match_keywords("Bebek ayakkabısı kampanya", kws) == []  # exclude yakalar
    assert b.match_keywords("Deri ÇANTA + koşu ayakkabısı fırsatı", kws) == ["ayakkabı", "çanta"]
    assert b.match_keywords("Bluetooth kulaklık indirimi", kws) == []  # pasif


def test_build_forward_caption():
    cap = b.build_forward_caption("Sıcak Fırsatlar", ["ayakkabı"], "Nike 999 TL <özel>", "https://t.me/test/42")
    assert "<b>Sıcak Fırsatlar</b> kanalında paylaşıldı" in cap
    assert "#ayakkabı" in cap
    assert "Nike 999 TL &lt;özel&gt;" in cap
    assert "https://t.me/test/42" in cap


def test_parse_tme_channel_html():
    import public_watcher as pw

    sample = """
    <div class="tgme_widget_message" data-post="onual_firsat/101">
      <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/img1.jpg')"></a>
      <div class="tgme_widget_message_text">Nike Ayakkabi<br/>🏷️<br/>999 TL</div>
    </div>
    <div class="tgme_widget_message" data-post="onual_firsat/102">
      <div class="tgme_widget_message_text">Deri Canta 450 TL</div>
    </div>
    """.encode("utf-8")
    posts = pw.parse_tme_channel_html(sample, "onual_firsat")
    assert [p.msg_id for p in posts] == [101, 102]
    assert posts[0].photo_urls == ["https://cdn4.telesco.pe/file/img1.jpg"]
    assert "🏷️ 999 TL" in posts[0].text
    assert posts[1].post_url == "https://t.me/onual_firsat/102"
