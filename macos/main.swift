import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var popupWindow: NSWindow?

    private let appURL = URL(string: "https://kadirtuna.github.io/DealRadar/")!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true

        webView = WKWebView(frame: .zero, configuration: config)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        // Google OAuth'un WebView'da sorunsuz çalışması için Safari uyumlu User-Agent
        webView.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

        let frame = NSRect(x: 0, y: 0, width: 980, height: 740)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "DealRadar — İndirim Takip"
        window.minSize = NSSize(width: 480, height: 560)
        window.center()
        window.contentView = webView
        window.makeKeyAndOrderFront(nil)

        setupMenu()
        webView.load(URLRequest(url: appURL))
        NSApp.activate(ignoringOtherApps: true)
    }

    private func setupMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Yenile", action: #selector(reloadPage), keyEquivalent: "r")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "DealRadar'dan Çık", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Düzenle")
        editMenu.addItem(withTitle: "Kes", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Kopyala", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Yapıştır", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Tümünü Seç", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func reloadPage() {
        webView.reload()
    }

    // Google Sign-In popup desteği
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           let host = url.host,
           host.contains("t.me") || host.contains("telegram.me") {
            NSWorkspace.shared.open(url)
            return nil
        }
        let popupWeb = WKWebView(frame: NSRect(x: 0, y: 0, width: 520, height: 640), configuration: configuration)
        popupWeb.uiDelegate = self
        popupWeb.customUserAgent = webView.customUserAgent
        let win = NSWindow(
            contentRect: popupWeb.frame,
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Google ile Giriş Yap"
        win.contentView = popupWeb
        win.center()
        win.makeKeyAndOrderFront(nil)
        popupWindow = win
        return popupWeb
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView === popupWindow?.contentView {
            popupWindow?.close()
            popupWindow = nil
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
