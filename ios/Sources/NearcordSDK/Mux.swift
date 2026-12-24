import Foundation

private let muxBodyLimit = 65_536 - 7

func relayProtocolError() -> NearcordError { NearcordError("relay_protocol_error") }

func muxObject(_ data: Data) throws -> JSONObject {
    guard let object = try? JSONDecoder().decode(JSONObject.self, from: data) else {
        throw relayProtocolError()
    }
    return object
}

/// Only the transport actor accesses a call. Body fragments are produced under ACK credit.
final class MuxCall {
    let path: String
    let options: RPCOptions
    let id: UInt32
    let streaming: Bool
    let authenticated: Bool
    var completion: CheckedContinuation<JSONObject, any Error>?
    var timeout: Task<Void, Never>?
    let maximumDeadline: ContinuousClock.Instant
    var deadline: ContinuousClock.Instant
    private var data: Data
    private let prefix: Data
    private var offset = 0
    private(set) var dispatched = false
    private var streamStarted = false
    private var streamEnding = false
    private var status: Int?
    private var textBytes = 0
    private var event = Data()
    private var response = Data()

    init(id: UInt32, path: String, body: JSONObject, bearer: String?, options: RPCOptions) throws {
        self.id = id
        self.options = options
        self.path = path
        streaming = options.stream || path.hasSuffix("/messages")
        authenticated = bearer != nil
        let now = ContinuousClock.now
        deadline = now.advanced(by: .seconds(options.timeout))
        maximumDeadline = now.advanced(by: .seconds(max(options.timeout, 1_800)))
        guard path.utf8.count <= 256, path.range(of: #"^/v[12]/[A-Za-z0-9_/-]+\z"#, options: .regularExpression) != nil,
            !path.contains("//")
        else { throw NearcordError("invalid_path") }
        let maxResponse = path.hasSuffix("/image") || path.hasSuffix("/workspace/read") ? 12 : 8
        guard (1...maxResponse * 1_048_576).contains(options.limit) else { throw NearcordError("invalid_limit") }
        if path == "/v1/capabilities" {
            guard body.isEmpty else { throw NearcordError("invalid_body") }
            data = Data()
        } else {
            data = try JSONEncoder().encode(body)
        }
        let requestLimit: Int
        switch path {
        case _ where path.hasSuffix("/interactions/respond"): requestLimit = 32 * 1_048_576
        case "/v1/signage": requestLimit = 10 * 1_048_576
        case _ where path.hasSuffix("/messages") || path.hasSuffix("/steer"): requestLimit = 12 * 1_048_576
        case _ where path.hasSuffix("/live"): requestLimit = 1_048_576
        default: requestLimit = 96 * 1024
        }
        guard data.count <= requestLimit else { throw NearcordError("request_too_large") }
        var headers = [
            "content-type": "application/json", "accept": streaming ? "application/x-ndjson" : "application/json",
        ]
        if let bearer { headers["authorization"] = "Bearer " + bearer }
        var prefix = Data()
        for field in [Data(path.utf8), try JSONEncoder().encode(headers)] {
            prefix.append(UInt8(field.count >> 8))
            prefix.append(UInt8(truncatingIfNeeded: field.count))
            prefix.append(field)
        }
        self.prefix = prefix
    }

    var hasMore: Bool { !dispatched || offset < data.count }

    /// Includes the mux header, outer envelope, nonce counter and AEAD tag.
    var nextWireSize: Int {
        min(muxBodyLimit, (dispatched ? 0 : prefix.count) + data.count - offset) + 7 + 10 + 8 + 16
    }

    func nextFrame() throws -> Data {
        let head = !dispatched
        var body = head ? prefix : Data()
        let count = min(muxBodyLimit - body.count, data.count - offset)
        body.append(data[offset..<(offset + count)])
        offset += count
        let complete = offset == data.count
        let flags: UInt16 = (head && streaming ? 1 : 0) | (complete ? 2 : 0)
        let frame = try NearcordProto.encodeMuxFrame(type: head ? 0x10 : 0x11, requestID: id, meta: flags, body: body)
        dispatched = true
        if complete {
            data = Data()
            offset = 0
        }
        return frame
    }

    func accept(type: UInt8, meta: UInt16, bytes: Data) throws -> JSONObject? {
        switch type {
        case 0x22:
            guard streaming, !streamStarted, status == nil else { throw relayProtocolError() }
            streamStarted = true
            if (200..<300).contains(meta) { options.onAccepted?() }
        case 0x23:
            guard streamStarted, status == nil else { throw relayProtocolError() }
            if meta == 0 {
                guard event.isEmpty, textBytes + bytes.count <= 1_048_576,
                    let text = String(data: bytes, encoding: .utf8)
                else { throw relayProtocolError() }
                textBytes += bytes.count
                if options.stream { options.onDelta?(text) }
            } else {
                guard meta <= 3, meta != 1 || event.isEmpty,
                    event.count + bytes.count <= 256 * 1024
                else { throw relayProtocolError() }
                event.append(bytes)
                if meta != 2 {
                    let object = try muxObject(event)
                    event.removeAll(keepingCapacity: false)
                    if ["interaction_requested", "interaction_resolved"].contains(object["type"]?.string ?? "") {
                        deadline = min(maximumDeadline, max(deadline, .now.advanced(by: .seconds(330))))
                    }
                    options.onEvent?(object)
                }
            }
        case 0x20, 0x24:
            streamEnding = type == 0x24
            guard event.isEmpty, status == nil, streamEnding ? streaming : !streamStarted else {
                throw relayProtocolError()
            }
            let code = Int(meta & 1023)
            status = code
            if !streamStarted && !streamEnding && (200..<300).contains(code) { options.onAccepted?() }
            return try append(bytes, end: meta & 0x8000 != 0)
        case 0x21:
            guard status != nil else { throw relayProtocolError() }
            return try append(bytes, end: meta == 2)
        default: throw relayProtocolError()
        }
        return nil
    }

    private func append(_ bytes: Data, end: Bool) throws -> JSONObject? {
        guard bytes.count <= options.limit - response.count else { throw NearcordError("response_too_large") }
        response.append(bytes)
        guard end, let status else { return nil }
        // The authenticated response head already establishes a terminal HTTP outcome.
        let json: JSONObject
        if status >= 300 { json = (try? muxObject(response)) ?? [:] } else { json = try muxObject(response) }
        if !(200..<300).contains(status) || (streamEnding && json["type"]?.string == "error") {
            var code = json[streamEnding ? "code" : "error"]?.string
            if status == 401, code == "unauthorized" { code = authenticated ? "pairing_revoked" : "invalid_invitation" }
            if status == 415, code == nil { code = "unsupported_media_type" }
            throw NearcordError(code ?? "http_error", httpStatus: status, mediaType: json["mediaType"]?.string)
        }
        if streamEnding {
            guard json["type"]?.string == "done",
                json["reply"]?.string != nil || json["started"]?.bool == true
            else { throw relayProtocolError() }
        }
        return json
    }
}
