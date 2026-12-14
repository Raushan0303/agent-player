// swift-tools-version: 6.3
import PackageDescription

let package = Package(
    name: "Vesper",
    platforms: [.macOS(.v26)],
    products: [.executable(name: "Vesper", targets: ["Vesper"])],
    targets: [
        // WebRTC's echo canceller (AEC3), built by scripts/build_aec3.sh into Vendor/aec3.
        .systemLibrary(name: "CAEC", path: "Sources/CAEC"),
        .executableTarget(
            name: "Vesper",
            dependencies: ["CAEC"],
            linkerSettings: [.unsafeFlags(["-L\(Context.packageDirectory)/Vendor/aec3"])]
        ),
    ],
    swiftLanguageModes: [.v6]
)
