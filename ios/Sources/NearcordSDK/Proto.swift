import Foundation
import NearcordProtoBinary

/// Native protocol status from nearcord_proto.h. Includes pin and AEAD verification failures.
struct NearcordProtoFailure: Error, Equatable, Sendable {
    let status: Int32
}

private func checked(_ status: Int32) throws {
    guard status == 0 else { throw NearcordProtoFailure(status: status) }
}

private func borrowingBytes<R>(_ data: Data, _ body: (NearcordBytes) throws -> R) rethrows -> R {
    try data.withUnsafeBytes { bytes in
        try body(NearcordBytes(ptr: bytes.bindMemory(to: UInt8.self).baseAddress, len: bytes.count))
    }
}

/// Transfer the allocation to Data. The custom deallocator wipes it through Rust,
/// including plaintext, private keys, and unused allocation capacity.
private func takeBytes(_ buffer: inout NearcordByteBuf) -> Data {
    guard buffer.len > 0, let pointer = buffer.ptr else {
        nearcord_proto_buf_free(&buffer)
        return Data()
    }
    let count = buffer.len
    let capacity = buffer.cap
    buffer = NearcordByteBuf()
    return Data(
        bytesNoCopy: pointer, count: count,
        deallocator: .custom { pointer, count in
            var owned = NearcordByteBuf(ptr: pointer.assumingMemoryBound(to: UInt8.self), len: count, cap: capacity)
            nearcord_proto_buf_free(&owned)
        })
}

private func outputBuffer(_ operation: (UnsafeMutablePointer<NearcordByteBuf>) -> Int32) throws -> Data {
    var output = NearcordByteBuf()
    try checked(operation(&output))
    return takeBytes(&output)
}

private func utf8String(_ data: Data) throws -> String {
    guard let value = String(data: data, encoding: .utf8) else { throw NearcordProtoFailure(status: -6) }
    return value
}

enum NearcordProto {
    static func generateIdentity() throws -> (secretKey: Data, publicKey: Data) {
        var secret = NearcordByteBuf()
        var pub = NearcordByteBuf()
        try checked(nearcord_proto_generate_identity(&secret, &pub))
        return (takeBytes(&secret), takeBytes(&pub))
    }

    static func identityPin(secretKey: Data) throws -> Data {
        try borrowingBytes(secretKey) { secret in
            try outputBuffer { nearcord_proto_identity_pin(secret, $0) }
        }
    }

    static func bridgeID(publicKey: Data) throws -> String {
        try borrowingBytes(publicKey) { key in
            try utf8String(outputBuffer { nearcord_proto_bridge_id_from_public_key(key, $0) })
        }
    }

    static func deviceMAUHash(appID: String, publicKey: Data) throws -> String {
        try borrowingBytes(Data(appID.utf8)) { app in
            try borrowingBytes(publicKey) { key in
                try utf8String(outputBuffer { nearcord_proto_device_mau_hash(app, key, $0) })
            }
        }
    }

    static func pairCodeHash(_ code: String) throws -> String {
        try borrowingBytes(Data(code.utf8)) { digits in
            try utf8String(outputBuffer { nearcord_proto_pair_code_hash(digits, $0) })
        }
    }

    static func encodeClientFrame(flags: UInt8, seq: UInt64, payload: Data) throws -> Data {
        try borrowingBytes(payload) { bytes in
            try outputBuffer { nearcord_proto_encode_client_frame(flags, seq, bytes, $0) }
        }
    }

    static func decodeClientFrame(_ data: Data) throws -> (flags: UInt8, seq: UInt64, payload: Data) {
        var flags: UInt8 = 0
        var seq: UInt64 = 0
        let payload = try borrowingBytes(data) { bytes in
            try outputBuffer { nearcord_proto_decode_client_frame(bytes, &flags, &seq, $0) }
        }
        return (flags, seq, payload)
    }

    static func encodeMuxFrame(type: UInt8, requestID: UInt32, meta: UInt16, body: Data) throws -> Data {
        try borrowingBytes(body) { bytes in
            try outputBuffer { nearcord_proto_encode_mux_frame(type, requestID, meta, bytes, $0) }
        }
    }

    static func decodeMuxFrame(_ data: Data) throws -> (type: UInt8, requestID: UInt32, meta: UInt16, body: Data) {
        var type: UInt8 = 0
        var id: UInt32 = 0
        var meta: UInt16 = 0
        let body = try borrowingBytes(data) { bytes in
            try outputBuffer { nearcord_proto_decode_mux_frame(bytes, &type, &id, &meta, $0) }
        }
        return (type, id, meta, body)
    }

    /// The published section 6.1 fixture. No live session handle or private input is accepted.
    static func referenceVector() throws -> Data {
        try outputBuffer { nearcord_proto_reference_vector($0) }
    }
}

/// The Rust handle table serializes access, including concurrent close. A handle
/// is never a pointer into Rust memory. An established session cannot be reused
/// for another handshake.
final class PqClientSession: Sendable {
    private let handle: UInt64
    private init(handle: UInt64) { self.handle = handle }
    deinit { close() }

    static func clientInit(secretKey: Data) throws -> (session: PqClientSession, hello: Data) {
        var handle: UInt64 = 0
        let hello = try borrowingBytes(secretKey) { key in
            try outputBuffer { nearcord_proto_client_init(key, &handle, $0) }
        }
        return (PqClientSession(handle: handle), hello)
    }

    func clientFinish(serverHello: Data, expectedBridgePublicKey: Data) throws -> Data {
        try borrowingBytes(serverHello) { hello in
            try borrowingBytes(expectedBridgePublicKey) { key in
                try outputBuffer { nearcord_proto_client_finish(handle, hello, key, $0) }
            }
        }
    }

    static func serverAccept(clientHello: Data, secretKey: Data) throws -> (
        session: PqClientSession, hello: Data, devicePublicKey: Data
    ) {
        var handle: UInt64 = 0
        var message = NearcordByteBuf()
        var device = NearcordByteBuf()
        try borrowingBytes(clientHello) { hello in
            try borrowingBytes(secretKey) { key in
                try checked(nearcord_proto_server_accept(hello, key, &handle, &message, &device))
            }
        }
        return (PqClientSession(handle: handle), takeBytes(&message), takeBytes(&device))
    }

    func serverFinalize(clientFinish: Data) throws -> Data {
        try borrowingBytes(clientFinish) { finish in
            try outputBuffer { nearcord_proto_server_finalize(handle, finish, $0) }
        }
    }

    func sasCode() throws -> String {
        try utf8String(outputBuffer { nearcord_proto_session_sas(handle, $0) })
    }

    func peerIdentityPin() throws -> Data {
        try outputBuffer { nearcord_proto_peer_identity_pin(handle, $0) }
    }

    func transcript() throws -> Data {
        try outputBuffer { nearcord_proto_session_transcript(handle, $0) }
    }

    func seal(flags: UInt8, seq: UInt64, payload: Data) throws -> Data {
        try borrowingBytes(payload) { bytes in
            try outputBuffer { nearcord_proto_seal_payload(handle, flags, seq, bytes, $0) }
        }
    }

    /// DATA sequences already accepted by Rust are discarded and return nil.
    func open(flags: UInt8, seq: UInt64, payload: Data) throws -> Data? {
        var duplicate: UInt8 = 0
        let plaintext = try borrowingBytes(payload) { bytes in
            try outputBuffer { nearcord_proto_open_payload(handle, flags, seq, bytes, $0, &duplicate) }
        }
        return duplicate == 0 ? plaintext : nil
    }

    func close() { nearcord_proto_close_session(handle) }
}
