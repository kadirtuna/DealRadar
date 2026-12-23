import { initializeApp } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  updateDoc,
} from "https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js";

const ALLOWED_EMAIL = "kadirtunaceeng@gmail.com";
const LS_CONFIG_KEY = "dealradar_firebase_config";

const $ = (id) => document.getElementById(id);
const views = {
  setup: $("setup-view"),
  login: $("login-view"),
  dash: $("dashboard-view"),
};

function showView(name) {
  Object.entries(views).forEach(([k, el]) => el.classList.toggle("hidden", k !== name));
}

function getFirebaseConfig() {
  const staticCfg = window.DEALRADAR_FIREBASE_CONFIG;
  if (staticCfg && staticCfg.apiKey && staticCfg.projectId) return staticCfg;
  try {
    const raw = localStorage.getItem(LS_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.apiKey && parsed.projectId) return parsed;
    }
  } catch {}
  return null;
}

function normalizeHandle(raw) {
  return (raw || "")
    .trim()
    .replace(/^(?:https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, "")
    .split("?")[0]
    .replace(/^\/+|\/+$/g, "")
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();
}

function esc(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

function formatDate(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("tr-TR", {
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

// Sekme geçişleri
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    $(`tab-${btn.dataset.tab}`).classList.remove("hidden");
  });
});

// Kurulum kaydetme
$("save-config-btn").addEventListener("click", () => {
  const errEl = $("setup-error");
  errEl.classList.add("hidden");
  try {
    const parsed = JSON.parse($("config-input").value.trim());
    if (!parsed.apiKey || !parsed.projectId) {
      throw new Error("apiKey ve projectId alanları zorunludur.");
    }
    localStorage.setItem(LS_CONFIG_KEY, JSON.stringify(parsed));
    location.reload();
  } catch (e) {
    errEl.textContent = "Geçersiz JSON: " + e.message;
    errEl.classList.remove("hidden");
  }
});

let unsubs = [];
function clearUnsubs() {
  unsubs.forEach((u) => { try { u(); } catch {} });
  unsubs = [];
}

function boot(config) {
  const app = initializeApp(config);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  $("google-login-btn").addEventListener("click", async () => {
    const errEl = $("login-error");
    errEl.classList.add("hidden");
    try {
      await signInWithPopup(auth, provider);
    } catch (e) {
      if (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment") {
        await signInWithRedirect(auth, provider);
      } else {
        errEl.textContent = "Giriş hatası: " + e.message;
        errEl.classList.remove("hidden");
      }
    }
  });

  $("logout-btn").addEventListener("click", () => signOut(auth));

  // Yeni anahtar kelime ekle
  $("keyword-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const word = $("kw-word").value.trim();
    const exclude = $("kw-exclude").value.trim();
    if (!word) return;
    await addDoc(collection(db, "keywords"), {
      word,
      exclude,
      enabled: true,
      createdAt: new Date().toISOString(),
    });
    $("kw-word").value = "";
    $("kw-exclude").value = "";
  });

  // Yeni kanal ekle
  $("channel-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const handle = normalizeHandle($("ch-handle").value);
    const name = $("ch-name").value.trim() || `@${handle}`;
    if (!handle) return;
    await addDoc(collection(db, "channels"), {
      handle,
      name,
      enabled: true,
      createdAt: new Date().toISOString(),
    });
    $("ch-handle").value = "";
    $("ch-name").value = "";
  });

  function subscribeAll() {
    clearUnsubs();

    // 1. Anahtar kelimeler
    unsubs.push(
      onSnapshot(query(collection(db, "keywords"), orderBy("createdAt", "desc")), (snap) => {
        const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        $("stat-keywords").textContent = items.filter((i) => i.enabled !== false).length;
        const container = $("keywords-list");
        if (!items.length) {
          container.innerHTML = `<div class="empty">Henüz anahtar kelime eklenmedi. Yukarıdan "ayakkabı" gibi bir kelime ekleyin.</div>`;
          return;
        }
        container.innerHTML = items.map((kw) => `
          <div class="item-card ${kw.enabled === false ? "paused" : ""}">
            <div>
              <div class="item-title">#${esc(kw.word)}</div>
              <div class="item-sub">${kw.exclude ? `Hariç: ${esc(kw.exclude)}` : "Tüm kanallarda aktif"}</div>
            </div>
            <div class="item-actions">
              <button class="btn ghost sm" data-edit-kw="${kw.id}" data-word="${esc(kw.word)}" data-exclude="${esc(kw.exclude || "")}">✏️ Düzenle</button>
              <button class="btn ghost sm" data-toggle-kw="${kw.id}" data-enabled="${kw.enabled !== false}">
                ${kw.enabled === false ? "Aktif Et" : "Duraklat"}
              </button>
              <button class="btn danger sm" data-del-kw="${kw.id}">Sil</button>
            </div>
          </div>
        `).join("");

        container.querySelectorAll("[data-edit-kw]").forEach((b) => {
          b.onclick = async () => {
            const newExclude = prompt(
              `"#${b.dataset.word}" için hariç tutulacak kelimeler (virgülle ayırın):`,
              b.dataset.exclude || ""
            );
            if (newExclude === null) return;
            await updateDoc(doc(db, "keywords", b.dataset.editKw), { exclude: newExclude.trim() });
          };
        });
        container.querySelectorAll("[data-toggle-kw]").forEach((b) => {
          b.onclick = () => updateDoc(doc(db, "keywords", b.dataset.toggleKw), {
            enabled: b.dataset.enabled !== "true",
          });
        });
        container.querySelectorAll("[data-del-kw]").forEach((b) => {
          b.onclick = () => deleteDoc(doc(db, "keywords", b.dataset.delKw));
        });
      })
    );

    // 2. Kanallar
    unsubs.push(
      onSnapshot(query(collection(db, "channels"), orderBy("createdAt", "desc")), (snap) => {
        const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        $("stat-channels").textContent = items.filter((i) => i.enabled !== false).length;
        const container = $("channels-list");
        if (!items.length) {
          container.innerHTML = `<div class="empty">Henüz Telegram kanalı eklenmedi. Yukarıdan @kanaladi veya kanal ID ekleyin.</div>`;
          return;
        }
        container.innerHTML = items.map((ch) => `
          <div class="item-card ${ch.enabled === false ? "paused" : ""}">
            <div>
              <div class="item-title">${esc(ch.name)}</div>
              <div class="item-sub">${esc(ch.handle.startsWith("-") ? `ID: ${ch.handle}` : `@${ch.handle}`)}</div>
            </div>
            <div class="item-actions">
              <button class="btn ghost sm" data-toggle-ch="${ch.id}" data-enabled="${ch.enabled !== false}">
                ${ch.enabled === false ? "Aktif Et" : "Duraklat"}
              </button>
              <button class="btn danger sm" data-del-ch="${ch.id}">Sil</button>
            </div>
          </div>
        `).join("");

        container.querySelectorAll("[data-toggle-ch]").forEach((b) => {
          b.onclick = () => updateDoc(doc(db, "channels", b.dataset.toggleCh), {
            enabled: b.dataset.enabled !== "true",
          });
        });
        container.querySelectorAll("[data-del-ch]").forEach((b) => {
          b.onclick = () => deleteDoc(doc(db, "channels", b.dataset.delCh));
        });
      })
    );

    // 3. Yakalanan fırsatlar (son 50)
    unsubs.push(
      onSnapshot(query(collection(db, "matches"), orderBy("createdAt", "desc"), limit(50)), (snap) => {
        const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        $("stat-matches").textContent = items.length;
        const container = $("matches-list");
        if (!items.length) {
          container.innerHTML = `<div class="empty">Henüz eşleşen fırsat yakalanmadı.</div>`;
          return;
        }
        container.innerHTML = items.map((m) => `
          <div class="match-card">
            <div class="match-meta">
              <span class="badge channel">📢 ${esc(m.channelName)}</span>
              ${(m.keywords || []).map((k) => `<span class="badge">#${esc(k)}</span>`).join("")}
              ${m.photoCount ? `<span class="muted">🖼️ ${m.photoCount} foto</span>` : ""}
              <span class="muted">${esc(formatDate(m.createdAt))}</span>
            </div>
            <div class="match-body">${esc(m.text || "")}</div>
            ${m.postUrl ? `<a class="match-link" href="${esc(m.postUrl)}" target="_blank" rel="noopener">Orijinal Mesaja Git ↗</a>` : ""}
          </div>
        `).join("");
      })
    );

    // 4. Dinleyici durumu
    unsubs.push(
      onSnapshot(doc(db, "status", "listener"), (snap) => {
        const el = $("listener-status");
        const data = snap.data();
        if (!data || !data.online) {
          el.className = "status-pill offline";
          el.textContent = "⚪ Dinleyici çevrimdışı";
          return;
        }
        const ageMin = (Date.now() - new Date(data.lastSeen).getTime()) / 60000;
        if (ageMin < 45) {
          el.className = "status-pill online";
          el.textContent = `🟢 Bulut dinleyici aktif (${formatDate(data.lastSeen)})`;
        } else {
          el.className = "status-pill offline";
          el.textContent = `🟡 Son tarama: ${formatDate(data.lastSeen)}`;
        }
      })
    );
    // 5. Tarama logları (son 40 çalışma)
    unsubs.push(
      onSnapshot(doc(db, "status", "logs"), (snap) => {
        const container = $("logs-list");
        const runs = (snap.data()?.runs || []).filter((r) => r && r.at);
        if (!runs.length) {
          container.innerHTML = `<div class="empty">Henüz tarama logu kaydedilmedi. İlk taramadan sonra burada görünecek.</div>`;
          return;
        }
        container.innerHTML = runs.map((r) => {
          const chSummary = (r.channels || [])
            .map((c) => `${esc(c.name)}: ${c.newPosts || 0} yeni${c.matched ? ` (🎯 ${c.matched})` : ""}`)
            .join(" · ");
          const matchBadge = r.matched > 0
            ? `<span class="badge channel">🎯 ${r.matched} eşleşme</span>`
            : `<span class="badge">${r.checked || 0} yeni gönderi</span>`;
          return `
            <div class="match-card">
              <div class="match-meta">
                <span class="item-title" style="font-size:13px">✅ ${esc(formatDate(r.at))}</span>
                ${matchBadge}
                <span class="muted">⏱ ${esc(String(r.durationSec ?? 0))} sn</span>
                <span class="muted">${r.activeChannels ?? 0} kanal · ${r.activeKeywords ?? 0} kelime</span>
              </div>
              <div class="item-sub">${chSummary || "Kanal detayı yok"}</div>
              ${r.runUrl ? `<a class="match-link" href="${esc(r.runUrl)}" target="_blank" rel="noopener">GitHub Actions Logu ↗</a>` : ""}
            </div>
          `;
        }).join("");
      })
    );
  }

  onAuthStateChanged(auth, async (user) => {
    clearUnsubs();
    const errEl = $("login-error");
    if (!user) {
      showView("login");
      return;
    }
    if ((user.email || "").toLowerCase() !== ALLOWED_EMAIL) {
      await signOut(auth);
      errEl.textContent = `Erişim reddedildi (${user.email}). Yalnızca ${ALLOWED_EMAIL} giriş yapabilir.`;
      errEl.classList.remove("hidden");
      showView("login");
      return;
    }
    $("user-email").textContent = user.email;
    showView("dash");
    subscribeAll();
  });
}

const cfg = getFirebaseConfig();
if (cfg) {
  boot(cfg);
} else {
  showView("setup");
}
