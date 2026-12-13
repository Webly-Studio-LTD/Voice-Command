import Carbon.HIToolbox

/// System-wide shortcuts via Carbon hot keys (no Accessibility permission needed):
/// ⌃⌥Space toggles the mic, ⌃⌥. stops it talking.
final class Hotkeys {
    enum Key: UInt32 {
        case toggleMic = 1
        case stopTalking = 2
    }

    private static var handler: ((Key) -> Void)?
    private var refs: [EventHotKeyRef?] = []

    init(handler: @escaping (Key) -> Void) {
        Hotkeys.handler = handler
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            var id = EventHotKeyID()
            GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
                              MemoryLayout<EventHotKeyID>.size, nil, &id)
            if let key = Hotkeys.Key(rawValue: id.id) {
                DispatchQueue.main.async { Hotkeys.handler?(key) }
            }
            return noErr
        }, 1, &spec, nil, nil)
        register(.toggleMic, keyCode: UInt32(kVK_Space))
        register(.stopTalking, keyCode: UInt32(kVK_ANSI_Period))
    }

    private func register(_ key: Key, keyCode: UInt32) {
        var ref: EventHotKeyRef?
        let id = EventHotKeyID(signature: OSType(0x5643_4D44), id: key.rawValue) // 'VCMD'
        RegisterEventHotKey(keyCode, UInt32(controlKey | optionKey), id, GetApplicationEventTarget(), 0, &ref)
        refs.append(ref)
    }
}
