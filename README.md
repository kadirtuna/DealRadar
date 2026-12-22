# DealRadar — Telegram İndirim Kanalı Filtreleyici (Web + Mac + iPhone)

Takip ettiğiniz Telegram indirim kanallarını gerçek zamanlı dinler, yalnızca belirlediğiniz
**anahtar kelimelerle** (ör. `ayakkabı`, `çanta`) eşleşen mesajları **tüm metni, resimleri (albüm dahil)
ve hangi kanalda paylaşıldığı bilgisiyle** kendi Telegram botunuza yönlendirir.

- **Web / iPhone / Mac ortak panel:** `https://kadirtuna.github.io/DealRadar/` (ücretsiz GitHub Pages)
- **Güvenlik:** Yalnızca `kadirtunaceeng@gmail.com` (Google Sign-In + Firestore Security Rules) erişebilir.
- **Gerçek zamanlı:** Panelden yeni kelime veya kanal eklediğinizde dinleyici `< 1 sn` içinde güncellenir.

---

## 3 Dakikalık İlk Kurulum

### 1. Firebase (Ücretsiz Spark Plan)
1. https://console.firebase.google.com → **Create a project** (`dealradar`).
2. **Authentication → Sign-in method → Google** → Etkinleştirin.
   - **Settings → Authorized domains** kısmına `kadirtuna.github.io` ekleyin.
3. **Firestore Database → Create database** (Production mode).
   - **Rules** sekmesine bu repodaki `firestore.rules` içeriğini yapıştırıp **Publish** edin.
4. **Project Settings → General → Your apps → Web (`</>`)** → çıkan `firebaseConfig` JSON'ını
   `https://kadirtuna.github.io/DealRadar/` açıldığında kurulum kutusuna yapıştırın
   *(veya `docs/firebase-config.js` dosyasına kaydedip push edin)*.
5. **Project Settings → Service accounts → Generate new private key** → inen JSON'ı
   `DealRadar/serviceAccountKey.json` olarak kaydedin.

### 2. Telegram Dinleyiciyi Başlatma (`listener/bot.py`)
1. https://my.telegram.org → **API development tools** → `TG_API_ID` ve `TG_API_HASH` alın.
2. `@BotFather` → `/newbot` ile indirim bildirimleri için bir bot oluşturup `TELEGRAM_BOT_TOKEN` alın (bota `/start` basın).
3. `listener/.env.example` dosyasını `listener/.env` olarak kopyalayıp değerleri doldurun.
4. Çalıştırın:
   ```bash
   cd listener
   python3 -m venv .venv && source .venv/bin/activate
   pip install -r requirements.txt
   python bot.py --list-dialogs   # Üye olduğunuz kanalların @username / ID listesi
   python bot.py                  # Gerçek zamanlı dinleyiciyi başlat
   ```

### 3. Mac & iPhone Uygulaması
- **Mac:** `macos/DealRadar.app` dosyasına çift tıklayın (isterseniz `/Applications` klasörüne sürükleyin).
- **iPhone:** Safari'de `https://kadirtuna.github.io/DealRadar/` adresini açın → **Paylaş → Ana Ekrana Ekle**
  (tam ekran uygulama simgesi olarak kurulur, sertifika süresi dolmaz). İsterseniz `ios/DealRadarApp.swift` ile Xcode'dan da derleyebilirsiniz.
