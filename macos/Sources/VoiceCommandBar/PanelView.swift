import SwiftUI

struct PanelView: View {
    @EnvironmentObject var model: AppModel
    @State private var typed = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            if let problem = model.problem {
                Text(problem).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            if !model.transcript.isEmpty {
                Text(model.transcript).italic().foregroundStyle(.secondary).lineLimit(3)
            } else if !model.lastReply.isEmpty {
                Text(model.lastReply).font(.callout).lineLimit(4)
            }
            TextField("Type a command…", text: $typed)
                .textFieldStyle(.roundedBorder)
                .onSubmit {
                    model.submit(typed)
                    typed = ""
                }
            ForEach(model.confirmations) { c in ConfirmationCard(c: c) }
            sessionList
            Divider()
            footer
        }
        .padding(14)
        .frame(width: 380)
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button { model.toggleMic() } label: {
                Image(systemName: model.micOn ? "mic.fill" : "mic.slash.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(model.micOn ? Color.orange.opacity(0.9) : Color.secondary.opacity(0.2)))
                    .foregroundStyle(model.micOn ? .white : .secondary)
            }
            .buttonStyle(.plain)
            .help("Toggle mic (⌃⌥Space)")
            VStack(alignment: .leading, spacing: 2) {
                Text(model.stateText).font(.headline)
                Text(model.serverNote).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if model.speaking {
                Button("Stop talking") { model.speechOut.stopAll() }
                    .controlSize(.small)
                    .help("⌃⌥.")
            }
        }
    }

    @ViewBuilder private var sessionList: some View {
        let live = model.sessions.filter { $0.status != "stopped" }.reversed()
        if live.isEmpty {
            Text("No sessions. Try “start a session on Orchard to run the tests”.")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            ScrollView {
                VStack(spacing: 8) {
                    ForEach(Array(live)) { s in SessionRow(s: s) }
                }
            }
            .frame(maxHeight: 320)
        }
    }

    private var footer: some View {
        HStack {
            Button("Dashboard") { model.openDashboard() }
            Button("Log") { model.openLog() }
            Toggle("Launch at login", isOn: Binding(get: { model.launchAtLogin }, set: { model.setLaunchAtLogin($0) }))
                .toggleStyle(.checkbox)
            Toggle("Badge", isOn: $model.showBadge)
                .toggleStyle(.checkbox)
                .help("Floating status badge that stays visible over full-screen apps")
            Spacer()
            Button("Quit") { NSApp.terminate(nil) }
        }
        .controlSize(.small)
    }
}

private struct ConfirmationCard: View {
    @EnvironmentObject var model: AppModel
    let c: ConfirmationInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(c.label): \(c.reason)").font(.subheadline.weight(.semibold))
            Text(c.detail).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary).lineLimit(3)
            HStack {
                Button("Allow") { model.confirm(c.id, approve: true) }.tint(.green)
                Button("Block") { model.confirm(c.id, approve: false) }.tint(.red)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.yellow.opacity(0.12)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.yellow.opacity(0.6)))
    }
}

private struct SessionRow: View {
    @EnvironmentObject var model: AppModel
    let s: SessionInfo

    private var color: Color {
        switch s.status {
        case "working", "starting": .blue
        case "idle": .green
        case "needs_input", "awaiting_confirmation": .yellow
        case "error": .red
        default: .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(s.label).font(.subheadline.weight(.semibold))
                Text(s.status.replacingOccurrences(of: "_", with: " "))
                    .font(.caption2)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background(Capsule().fill(color.opacity(0.18)))
                    .foregroundStyle(color)
                Spacer()
                if s.status == "working" || s.status == "awaiting_confirmation" {
                    Button { model.interrupt(s.id) } label: { Image(systemName: "pause.circle") }
                        .buttonStyle(.borderless).help("Interrupt")
                }
                Button { model.end(s.id) } label: { Image(systemName: "xmark.circle") }
                    .buttonStyle(.borderless).help("End session")
            }
            Text(s.lastSpoken ?? s.task).font(.caption).foregroundStyle(.secondary).lineLimit(2)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.secondary.opacity(0.08)))
    }
}
