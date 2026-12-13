import AppKit
import SwiftUI

@main
struct VoiceCommandBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        MenuBarExtra {
            PanelView().environmentObject(delegate.model)
        } label: {
            MenuBarIcon().environmentObject(delegate.model)
        }
        .menuBarExtraStyle(.window)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = AppModel()
    private var badge: BadgeController?

    private var sigterm: DispatchSourceSignal?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Treat a kill like Quit, so the server we started is stopped too.
        signal(SIGTERM, SIG_IGN)
        sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        sigterm?.setEventHandler { NSApp.terminate(nil) }
        sigterm?.resume()
        if CommandLine.arguments.contains("--selftest") {
            Task {
                await SelfTest.run()
                NSApp.terminate(nil)
            }
            return
        }
        model.boot()
        badge = BadgeController(model: model)
    }

    func applicationWillTerminate(_ notification: Notification) {
        model.shutdown()
    }
}

struct MenuBarIcon: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        Image(systemName: model.iconName)
    }
}
