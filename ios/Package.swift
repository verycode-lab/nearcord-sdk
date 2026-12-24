// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NearcordSDK",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "NearcordSDK", targets: ["NearcordSDK"])],
    targets: [
        .binaryTarget(
            name: "NearcordProtoBinary",
            url: "https://cdn.nearcord.com/sdk/ios/0.1.1/NearcordProto.xcframework.zip",
            checksum: "10ac908ea8e0544e84cacbee68eb592691a7859859514bf351123c1e6e5ad2b6"
        ),
        .target(
            name: "NearcordSDK",
            dependencies: ["NearcordProtoBinary"],
            resources: [.process("PrivacyInfo.xcprivacy")]
        ),
        .testTarget(name: "NearcordSDKTests", dependencies: ["NearcordSDK"])
    ]
)
