import AppKit
import Combine
import SwiftUI

/// A small floating status capsule that stays visible over full-screen apps (where the menu bar hides).
/// It never takes focus, so clicking it doesn't pull you out of Terminal.
@MainActor
final class BadgeController {
    private let model: AppModel
    private let panel: BadgePanel
    private let host: FirstMouseHostingView<AnyView>
    private var subs = Set<AnyCancellable>()
    private var placing = false

    private static let anchorKey = "badgeAnchor" // [centreX, distance from the screen's top edge]

    init(model: AppModel) {
        self.model = model
        host = FirstMouseHostingView(rootView: AnyView(BadgeView().environmentObject(model)))
        panel = BadgePanel(contentRect: NSRect(x: 0, y: 0, width: 160, height: 36),
                           styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true // sets the level to .floating, so raise it after
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.isMovableByWindowBackground = true
        panel.contentView = host

        // Re-fit after every state change (async, so SwiftUI has laid out the new content).
        model.objectWillChange
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.refresh() }
            .store(in: &subs)
        NotificationCenter.default.publisher(for: NSWindow.didMoveNotification, object: panel)
            .sink { [weak self] _ in self?.rememberPosition() }
            .store(in: &subs)
        NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)
            .sink { [weak self] _ in self?.refresh() }
            .store(in: &subs)
        refresh()
    }

    private func refresh() {
        guard model.showBadge else {
            panel.orderOut(nil)
            return
        }
        let size = host.fittingSize
        let (centreX, fromTop, screen) = anchor()
        var frame = NSRect(x: centreX - size.width / 2, y: screen.frame.maxY - fromTop - size.height,
                           width: size.width, height: size.height)
        // Keep it on screen if the anchor came from a bigger display.
        frame.origin.x = min(max(frame.minX, screen.frame.minX + 4), screen.frame.maxX - frame.width - 4)
        frame.origin.y = min(max(frame.minY, screen.frame.minY + 4), screen.frame.maxY - frame.height)
        placing = true
        panel.setFrame(frame, display: true)
        placing = false
        panel.orderFrontRegardless()
    }

    /// Where the badge's top-centre sits. Default: centred, just below the menu bar.
    private func anchor() -> (CGFloat, CGFloat, NSScreen) {
        let screens = NSScreen.screens
        if let saved = UserDefaults.standard.array(forKey: Self.anchorKey) as? [Double], saved.count == 2,
           let screen = screens.first(where: { $0.frame.minX <= saved[0] && saved[0] <= $0.frame.maxX }) {
            return (saved[0], saved[1], screen)
        }
        let screen = NSScreen.main ?? screens[0]
        return (screen.frame.midX, screen.frame.maxY - screen.visibleFrame.maxY + 6, screen)
    }

    private func rememberPosition() {
        guard !placing, let screen = panel.screen else { return }
        let top = screen.frame.maxY - panel.frame.maxY
        UserDefaults.standard.set([Double(panel.frame.midX), Double(top)], forKey: Self.anchorKey)
    }
}

final class BadgePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// Lets the first click on a button work without activating the app first.
final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

struct BadgeView: View {
    @EnvironmentObject var model: AppModel

    private enum Mode { case offline, confirm(ConfirmationInfo), hearing, speaking, thinking, idle }

    private var mode: Mode {
        if !model.connected { return .offline }
        if let c = model.confirmations.first { return .confirm(c) }
        if model.hearing, !model.transcript.isEmpty { return .hearing }
        if model.speaking { return .speaking }
        if model.thinking { return .thinking }
        return .idle
    }

    private var tint: Color {
        switch mode {
        case .offline: .gray
        case .confirm: .yellow
        case .hearing: .orange
        case .speaking: .green
        case .thinking: .blue
        case .idle: model.micOn ? .orange : .gray
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            Button { model.toggleMic() } label: {
                Image(systemName: model.micOn ? "mic.fill" : "mic.slash.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(model.micOn ? Color.white : Color.secondary)
                    .frame(width: 22, height: 22)
                    .background(Circle().fill(model.micOn ? Color.orange : Color.secondary.opacity(0.25)))
            }
            .buttonStyle(.plain)
            .help("Mic on/off (⌃⌥Space)")
            .accessibilityLabel(model.micOn ? "Mute microphone" : "Unmute microphone")

            content

            if model.workingCount > 0 {
                Text("\(model.workingCount) working")
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Capsule().fill(Color.blue.opacity(0.25)))
                    .foregroundStyle(.blue)
            }
        }
        .padding(.leading, 6).padding(.trailing, 10).padding(.vertical, 5)
        .fixedSize()
        .background(Capsule().fill(.regularMaterial))
        .overlay(Capsule().stroke(tint.opacity(0.7), lineWidth: 1.5))
        .clipShape(Capsule())
        .padding(4) // room for the stroke inside the window
        .contextMenu {
            Button("Open dashboard") { model.openDashboard() }
            Button("Open log") { model.openLog() }
            Button("Stop talking") { model.speechOut.stopAll() }
            Divider()
            Button("Hide badge") { model.showBadge = false }
        }
    }

    /// Keep the badge compact: the newest words of a transcript, the opening words of speech.
    private func clip(_ text: String, keepEnd: Bool, max: Int = 64) -> String {
        guard text.count > max else { return text }
        return keepEnd ? "…" + text.suffix(max) : text.prefix(max) + "…"
    }

    @ViewBuilder private var content: some View {
        switch mode {
        case .offline:
            Text("Connecting…").font(.callout).foregroundStyle(.secondary)
        case .confirm(let c):
            VStack(alignment: .leading, spacing: 1) {
                Text("\(c.label): \(c.reason)").font(.callout.weight(.semibold))
                if model.confirmations.count > 1 {
                    Text("+\(model.confirmations.count - 1) more waiting").font(.caption2).foregroundStyle(.secondary)
                }
            }
            Button("Allow") { model.confirm(c.id, approve: true) }.buttonStyle(PillButton(color: .green))
            Button("Block") { model.confirm(c.id, approve: false) }.buttonStyle(PillButton(color: .red))
        case .hearing:
            Text(clip(model.transcript, keepEnd: true)).font(.callout).italic().lineLimit(1)
        case .speaking:
            Image(systemName: "speaker.wave.2.fill").foregroundStyle(.green)
            Text(clip(model.speakingText ?? "", keepEnd: false)).font(.callout).lineLimit(1)
            Button { model.speechOut.stopAll() } label: { Image(systemName: "stop.fill") }
                .buttonStyle(.plain).foregroundStyle(.secondary).help("Stop talking (⌃⌥.)")
                .accessibilityLabel("Stop talking")
        case .thinking:
            ProgressView().controlSize(.small)
            Text("Thinking…").font(.callout)
        case .idle:
            Text(model.micOn ? "Listening" : "Muted").font(.callout).foregroundStyle(.secondary)
        }
    }
}

/// Solid coloured pill. System prominent buttons turn grey in a window that never becomes key, which this one never does.
private struct PillButton: ButtonStyle {
    let color: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.callout.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 10).padding(.vertical, 3)
            .background(Capsule().fill(color.opacity(configuration.isPressed ? 0.6 : 0.9)))
    }
}
