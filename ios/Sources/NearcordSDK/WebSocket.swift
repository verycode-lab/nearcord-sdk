import Foundation

/// A redirect would cross the credential check made for the initial upgrade.
final class RelaySocketDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

func relaySocketError(_ error: any Error, socket: URLSessionWebSocketTask) -> NearcordError {
    if let error = error as? NearcordError { return error }
    let status = socket.closeCode.rawValue
    if (4400...4499).contains(status) {
        let reason = socket.closeReason.flatMap { String(data: $0, encoding: .utf8) }
        return relayControlError(reason, status: status)
    }
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain,
        [
            NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate,
            NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid,
            NSURLErrorSecureConnectionFailed,
        ].contains(nsError.code)
    {
        return NearcordError("invalid_relay_certificate")
    }
    return NearcordError("bridge_offline")
}

func relayControlError(_ code: String?, status: Int? = nil) -> NearcordError {
    let names = [
        4400: "invalid_request", 4401: "app_unauthorized", 4402: "quota_exceeded",
        4403: "bridge_offline", 4404: "bridge_offline", 4410: "session_expired", 4429: "rate_limited",
    ]
    let codes = [
        "invalid_request": 4400, "origin_not_allowed": 4403, "app_unauthorized": 4401, "quota_exceeded": 4402,
        "handshake_failed": 4403, "bridge_offline": 4404,
        "session_expired": 4410, "rate_limited": 4429, "bridge_busy": 4429, "busy": 4429,
    ]
    let reason: String
    // Neither a relay text message nor a WebSocket close carries a Bridge signature.
    if code == "pairing_revoked" { return NearcordError("bridge_offline", wsCode: status ?? 4403) }
    if let code, let mapped = codes[code], status == nil || status == mapped {
        reason = code
    } else {
        reason = status.flatMap { names[$0] } ?? "relay_closed"
    }
    return NearcordError(reason, wsCode: status ?? codes[reason])
}

func relayControl(_ message: URLSessionWebSocketTask.Message) throws -> JSONObject {
    guard case .string(let text) = message, text.utf8.count <= 8192 else { throw relayProtocolError() }
    let object = try muxObject(Data(text.utf8))
    if object["type"]?.string == "error" { throw relayControlError(object["code"]?.string) }
    return object
}
