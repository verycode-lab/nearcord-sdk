import Foundation
import XCTest

@testable import NearcordSDK

final class ProtoTests: XCTestCase {
    private func hex(_ data: some Sequence<UInt8>) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    func testPublishedReferenceVector() throws {
        XCTAssertEqual(
            try NearcordProto.bridgeID(publicKey: Data(repeating: 0x11, count: 32)),
            "G53mamfDoXORxDW21eiocCn_rx2k9pA8zXZ6fJhMo3M")
        let fixture = try NearcordProto.referenceVector()
        XCTAssertEqual(fixture.count, 133)
        XCTAssertEqual(hex(fixture.prefix(32)), "a616eac4f69ad1bd45173deb30346172f6e6b343a5907976a97c7fb0be01980e")
        XCTAssertEqual(
            hex(fixture.dropFirst(32).prefix(32)), "ab313b1a6c5c5664e264e66294aae21f0c09e8596d78c61c2515758f145e98ab")
        XCTAssertEqual(
            hex(fixture.dropFirst(64).prefix(32)), "e9f5a04864e47c2a54eb885b82391bc26cadab6e14f7ecda88fab119bfb71b52")
        let ciphertext = Data(fixture.dropFirst(96))
        XCTAssertEqual(hex(ciphertext), "00000000000000015aea37f12cae16eec4d050222f1f2eb9dd21a4d72224272e36c05b713c")
        let frame = try NearcordProto.encodeClientFrame(flags: 1, seq: 1, payload: ciphertext)
        XCTAssertEqual(
            hex(frame), "0201000000000000000100000000000000015aea37f12cae16eec4d050222f1f2eb9dd21a4d72224272e36c05b713c"
        )
        let decoded = try NearcordProto.decodeClientFrame(frame)
        XCTAssertEqual(decoded.flags, 1)
        XCTAssertEqual(decoded.seq, 1)
        XCTAssertEqual(decoded.payload, ciphertext)
    }

    func testPQCommitRevealAndReplay() throws {
        let device = try NearcordProto.generateIdentity()
        let bridge = try NearcordProto.generateIdentity()
        let client = try PqClientSession.clientInit(secretKey: device.secretKey)
        let server = try PqClientSession.serverAccept(clientHello: client.hello, secretKey: bridge.secretKey)
        XCTAssertEqual(client.hello.count, 3233)
        XCTAssertEqual(server.hello.count, 6494)
        XCTAssertEqual(server.devicePublicKey, device.publicKey)
        XCTAssertThrowsError(try client.session.sasCode())
        XCTAssertThrowsError(try server.session.sasCode())
        let finish = try client.session.clientFinish(
            serverHello: server.hello, expectedBridgePublicKey: bridge.publicKey)
        XCTAssertEqual(finish.count, 3422)
        XCTAssertEqual(try server.session.serverFinalize(clientFinish: finish), device.publicKey)
        XCTAssertEqual(try client.session.peerIdentityPin(), try NearcordProto.identityPin(secretKey: bridge.secretKey))
        XCTAssertEqual(try server.session.peerIdentityPin(), try NearcordProto.identityPin(secretKey: device.secretKey))
        let sas = try client.session.sasCode()
        XCTAssertNotNil(sas.range(of: #"^[0-9]{3}-[0-9]{3}$"#, options: .regularExpression))
        XCTAssertEqual(sas, try server.session.sasCode())
        XCTAssertEqual(try client.session.transcript().count, 32)
        XCTAssertEqual(try client.session.transcript(), try server.session.transcript())
        let empty = try client.session.seal(flags: 1, seq: 1, payload: Data())
        XCTAssertEqual(try server.session.open(flags: 1, seq: 1, payload: empty), Data())
        XCTAssertNil(try server.session.open(flags: 1, seq: 1, payload: empty))
        let response = Data([1, 2, 3])
        let sealed = try server.session.seal(flags: 1, seq: 1, payload: response)
        var damaged = sealed
        damaged[damaged.index(before: damaged.endIndex)] ^= 1
        XCTAssertThrowsError(try client.session.open(flags: 1, seq: 1, payload: damaged))
        XCTAssertEqual(try client.session.open(flags: 1, seq: 1, payload: sealed), response)
        client.session.close()
        client.session.close()
        XCTAssertThrowsError(try client.session.transcript())
    }

    func testPeerVerificationAndCorruptReveal() throws {
        let device = try NearcordProto.generateIdentity()
        let bridge = try NearcordProto.generateIdentity()
        let wrongBridge = try NearcordProto.generateIdentity()
        let client = try PqClientSession.clientInit(secretKey: device.secretKey)
        let server = try PqClientSession.serverAccept(clientHello: client.hello, secretKey: bridge.secretKey)
        XCTAssertThrowsError(
            try client.session.clientFinish(serverHello: server.hello, expectedBridgePublicKey: wrongBridge.publicKey))
        XCTAssertThrowsError(try client.session.sasCode())
        XCTAssertThrowsError(try server.session.transcript())
        let second = try PqClientSession.clientInit(secretKey: device.secretKey)
        let fresh = try PqClientSession.serverAccept(clientHello: second.hello, secretKey: bridge.secretKey)
        var finish = try second.session.clientFinish(
            serverHello: fresh.hello, expectedBridgePublicKey: bridge.publicKey)
        finish[finish.index(before: finish.endIndex)] ^= 1
        XCTAssertThrowsError(try fresh.session.serverFinalize(clientFinish: finish))
        XCTAssertThrowsError(try fresh.session.sasCode())
    }

    func testFramingBoundariesAndInputErrors() throws {
        let maximum = Data(repeating: 1, count: 262_118)
        XCTAssertEqual(
            try NearcordProto.encodeClientFrame(flags: 1, seq: 1, payload: maximum).count, maximum.count + 10)
        XCTAssertThrowsError(try NearcordProto.encodeClientFrame(flags: 1, seq: 1, payload: maximum + Data([1])))
        XCTAssertThrowsError(try NearcordProto.decodeClientFrame(Data()))
        XCTAssertThrowsError(try PqClientSession.clientInit(secretKey: Data()))
        XCTAssertThrowsError(try NearcordProto.pairCodeHash("12"))
        XCTAssertEqual(try NearcordProto.pairCodeHash("123-456-789"), try NearcordProto.pairCodeHash("123456789"))
        let frame = try NearcordProto.encodeMuxFrame(type: 0x23, requestID: 0x1234, meta: 3, body: Data([42]))
        XCTAssertEqual(Array(frame), [0x23, 0, 0, 0x12, 0x34, 0, 3, 42])
        let parsed = try NearcordProto.decodeMuxFrame(frame)
        XCTAssertEqual(parsed.type, 0x23)
        XCTAssertEqual(parsed.requestID, 0x1234)
        XCTAssertEqual(parsed.meta, 3)
        XCTAssertEqual(parsed.body, Data([42]))
        XCTAssertThrowsError(try NearcordProto.encodeMuxFrame(type: 0x23, requestID: 1, meta: 4, body: Data([42])))
        XCTAssertThrowsError(try NearcordProto.decodeMuxFrame(Data([0x23, 0, 0, 0, 1, 0, 4, 42])))
    }
}
