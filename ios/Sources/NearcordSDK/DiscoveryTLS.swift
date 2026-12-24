import CryptoKit
import Foundation
import Security

/// The provisional policy is only used for the public identity document. The WebSocket always pins
/// the resulting TLS leaf, then proves the Bridge Ed25519 key before sending any pairing secret.
internal final class DiscoveryTLS: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    enum Policy {
        case system
        case local(host: String, pin: String?)
    }
    private let policy: Policy
    private let lock = NSLock()
    private var observed: String?
    var fingerprint: String? { lock.withLock { observed } }

    init(_ policy: Policy) { self.policy = policy }

    func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        if case .local = policy {
            config.allowsCellularAccess = false
            config.connectionProxyDictionary = [:]
        }
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard case .local(let host, let expected) = policy else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
            challenge.protectionSpace.host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")) == host,
            let trust = challenge.protectionSpace.serverTrust,
            let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
            chain.count == 1, let leaf = chain.first
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        let fingerprint = SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map { String(format: "%02x", $0) }
            .joined()
        // Evaluate the bridge certificate with a numeric-host TLS policy and the sole presented
        // certificate as the explicit anchor. This checks the IP SAN and validity interval.
        guard expected == nil || expected == fingerprint,
            SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess,
            SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
            SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
            SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
            SecTrustEvaluateWithError(trust, nil)
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        lock.withLock { observed = fingerprint }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

internal enum DiscoveryHTTP {
    static func lookup(_ request: URLRequest, session: URLSession) async throws -> JSONObject {
        defer { session.invalidateAndCancel() }
        do {
            let (stream, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else { throw NearcordError("invalid_response") }
            guard http.statusCode == 200 else {
                let code: String
                switch http.statusCode {
                case 401, 403: code = "app_unauthorized"
                case 404, 410: code = "invalid_invitation"
                case 429: code = "rate_limited"
                default: code = "bridge_offline"
                }
                throw NearcordError(code, httpStatus: http.statusCode)
            }
            var body = Data()
            for try await byte in stream {
                guard body.count < 4096 else { throw NearcordError("invalid_response") }
                body.append(byte)
            }
            guard let reply = try? JSONDecoder().decode(JSONObject.self, from: body) else {
                throw NearcordError("invalid_response")
            }
            return reply
        } catch let error as NearcordError { throw error } catch {
            try Task.checkCancellation()
            throw NearcordError("bridge_offline")
        }
    }

    static func descriptor(endpoint: String, expectedId: String) async throws -> (BridgeBinding, String) {
        guard let ws = lanEndpoint(endpoint), let host = ws.host,
            let url = URL(string: "https://\(endpoint)/v2/identity"), isLocalPeer(ws)
        else { throw NearcordError("bridge_offline") }
        let delegate = DiscoveryTLS(
            .local(host: host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), pin: nil))
        let reply = try await lookup(URLRequest(url: url, timeoutInterval: 1.5), session: delegate.makeSession())
        guard reply["bridgeId"]?.string == expectedId, let key = reply["bridgePublicKey"]?.string.flatMap(pairingKey),
            let pin = delegate.fingerprint
        else { throw NearcordError("invalid_invitation") }
        return (
            try BridgeBinding(
                bridgeId: expectedId, bridgePublicKey: key, relayUrl: reply["relayUrl"]?.string,
                lastLanEndpoint: endpoint), pin
        )
    }

    static func redeem(
        relay: URL, hash: String, appId: String, credentials: RelayAppCredentials?,
        session: URLSession? = nil
    ) async throws -> (BridgeBinding, String) {
        guard var parts = URLComponents(url: relay, resolvingAgainstBaseURL: false) else {
            throw NearcordError("invalid_invitation")
        }
        parts.scheme = "https"
        parts.path = "/v2/pair-codes/redeem"
        guard let url = parts.url else { throw NearcordError("invalid_invitation") }
        var request = URLRequest(url: url, timeoutInterval: 4)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(appId, forHTTPHeaderField: "X-Nearcord-App")
        request.setValue(Bundle.main.bundleIdentifier ?? appId, forHTTPHeaderField: "X-Nearcord-Bundle")
        request.setValue(credentials?.authorization(for: relay), forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONEncoder().encode(["codeHash": hash])
        let reply = try await lookup(request, session: session ?? DiscoveryTLS(.system).makeSession())
        guard let id = reply["bridgeId"]?.string, let pub = reply["bridgePublicKey"]?.string.flatMap(pairingKey),
            let origin = reply["relayUrl"]?.string, let destination = relayEndpoint(origin),
            sameRelayOrigin(relay, destination), let ticket = reply["pairTicket"]?.string,
            pairingKey(ticket) != nil
        else { throw NearcordError("invalid_invitation") }
        return (
            try BridgeBinding(
                bridgeId: id, bridgePublicKey: pub, relayUrl: origin,
                lastLanEndpoint: reply["lanEndpoint"]?.string), ticket
        )
    }
}
