// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "VoiceCommandBar",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "VoiceCommandBar",
            path: "Sources/VoiceCommandBar",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
