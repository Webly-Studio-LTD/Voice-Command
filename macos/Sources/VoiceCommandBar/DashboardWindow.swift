import AppKit
import WebKit

/// The fleet dashboard in its own window. It can open on top of a full-screen app instead of
/// switching you back to the desktop.
@MainActor
final class DashboardWindow {
    static let shared = DashboardWindow()
    private var window: NSWindow?

    func show(port: Int) {
        if window == nil {
            let web = WKWebView(frame: .zero)
            web.load(URLRequest(url: URL(string: "http://127.0.0.1:\(port)/dashboard")!))
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
                             styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
            w.title = "Claude Fleet"
            w.contentView = web
            w.isReleasedWhenClosed = false
            w.collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
            w.center()
            w.setFrameAutosaveName("FleetWindow")
            window = w
        } else if let web = window?.contentView as? WKWebView, web.url == nil || web.isLoading == false && web.title?.isEmpty != false {
            web.reload() // the server may not have been up the first time
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }
}
