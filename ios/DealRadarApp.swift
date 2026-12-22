// iOS (iPhone) SwiftUI Sarmalayıcı
// Not: iPhone'da en pratik yöntem Safari'de https://kadirtuna.github.io/DealRadar/ adresini açıp
// "Paylaş -> Ana Ekrana Ekle" (PWA) yapmaktır (sertifika süresi dolmaz).
// İsterseniz Xcode'da yeni bir iOS App projesi açıp bu dosyayı yapıştırarak da derleyebilirsiniz.
import SwiftUI
import WebKit

@main
struct DealRadarIOSApp: App {
    var body: some Scene {
        WindowGroup {
            DealRadarWebView(url: URL(string: "https://kadirtuna.github.io/DealRadar/")!)
                .ignoresSafeArea(.all, edges: .bottom)
        }
    }
}

struct DealRadarWebView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
