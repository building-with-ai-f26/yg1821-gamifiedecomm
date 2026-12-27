// Turns a one-page HTML file (816 × 1056 CSS px, scaled to 612 × 792 pt US Letter) into a PDF with macOS WebKit; no browser needed.
// Usage: swift scripts/html-to-pdf.swift docs/demo/one-pager.html docs/demo/credexon-league-one-pager.pdf
import AppKit
import WebKit

let args = CommandLine.arguments
let input = URL(fileURLWithPath: args[1]).standardizedFileURL
let output = URL(fileURLWithPath: args[2])
let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)

class Loader: NSObject, WKNavigationDelegate {
  func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
      let config = WKPDFConfiguration()
      config.rect = CGRect(x: 0, y: 0, width: 612, height: 792)
      web.createPDF(configuration: config) { result in
        switch result {
        case .success(let data): try! data.write(to: output); print("wrote \(output.path) (\(data.count / 1024) KB)")
        case .failure(let error): print("PDF failed: \(error)")
        }
        exit(0)
      }
    }
  }
}
let app = NSApplication.shared
let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 612, height: 792))
web.pageZoom = 0.75 // 816 CSS px on a 612 pt page
let loader = Loader()
web.navigationDelegate = loader
web.loadFileURL(input, allowingReadAccessTo: root)
app.run()
