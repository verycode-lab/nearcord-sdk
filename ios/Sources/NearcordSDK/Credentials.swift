import Darwin
import Foundation

/// Credentials issued to an embedding app. Configure the trusted origin independently of pairing input.
public struct RelayAppCredentials: Sendable {
    public let trustedRelayUrl: String
    private let bearerToken: String

    public init(trustedRelayUrl: String, bearerToken: String) throws {
        guard let origin = relayEndpoint(trustedRelayUrl), sameRelayOrigin(origin, origin),
            (1...512).contains(bearerToken.utf8.count),
            bearerToken.utf8.allSatisfy({ (33...126).contains($0) })
        else {
            throw NearcordError("invalid_credentials")
        }
        self.trustedRelayUrl = trustedRelayUrl
        self.bearerToken = bearerToken
    }

    public func matchesOrigin(_ relayUrl: String) -> Bool {
        guard let endpoint = relayEndpoint(relayUrl), let trusted = relayEndpoint(trustedRelayUrl) else { return false }
        return sameRelayOrigin(trusted, endpoint)
    }

    internal func authorization(for endpoint: URL) -> String? {
        matchesOrigin(endpoint.absoluteString) ? "Bearer " + bearerToken : nil
    }
}

internal func sameRelayOrigin(_ trusted: URL, _ candidate: URL) -> Bool {
    guard let base = relayEndpoint(trusted.absoluteString)?.host?.lowercased(),
        let host = relayEndpoint(candidate.absoluteString)?.host?.lowercased(),
        (trusted.port ?? 443) == (candidate.port ?? 443),
        validRelayDNS(base), validRelayDNS(host)
    else { return false }
    if base == host { return true }
    let suffix = "." + base
    guard base.contains("."), host.hasSuffix(suffix) else { return false }
    let shard = String(host.dropLast(suffix.count))
    return shard.wholeMatch(of: /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/) != nil
}

private func validRelayDNS(_ host: String) -> Bool {
    // inet_aton also recognizes non-canonical IPv4 spellings accepted by URL loaders.
    var address = in_addr()
    guard inet_aton(host, &address) == 0, host.utf8.count <= 253 else { return false }
    return host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy {
        $0.wholeMatch(of: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/) != nil
    }
}

internal func relayEndpoint(_ value: String) -> URL? {
    guard value.hasPrefix("wss://"), value.utf8.count <= 1024,
        value.utf8.allSatisfy({ (33...126).contains($0) }),
        !value.contains(where: { "@\\?#%".contains($0) }),
        let parts = URLComponents(string: value), let host = parts.host, !host.isEmpty,
        let authority = value.dropFirst(6).split(separator: "/", maxSplits: 1).first,
        authority.last != ":", (1...65535).contains(parts.port ?? 443),
        ["", "/", "/v2/client"].contains(parts.path)
    else { return nil }
    var endpoint = parts
    endpoint.path = "/v2/client"
    return endpoint.url
}

internal func lanEndpoint(_ value: String) -> URL? {
    guard value.utf8.count <= 128,
        let match = value.wholeMatch(of: /^(\[[a-fA-F0-9:]+\]|[0-9.]+):([1-9][0-9]{0,4})$/),
        let port = UInt16(match.2), port > 0
    else { return nil }
    let host = String(match.1)
    if host.hasPrefix("[") {
        var address = in6_addr()
        guard inet_pton(AF_INET6, String(host.dropFirst().dropLast()), &address) == 1 else { return nil }
        let bytes = withUnsafeBytes(of: address) { Array($0) }
        guard
            bytes == Array(repeating: 0, count: 15) + [1] || bytes[0] & 0xfe == 0xfc
                || bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80
        else { return nil }
    } else {
        var address = in_addr()
        guard inet_pton(AF_INET, host, &address) == 1 else { return nil }
        let bytes = withUnsafeBytes(of: address) { Array($0) }
        guard
            bytes == [127, 0, 0, 1] || bytes[0] == 10 || bytes[0] == 192 && bytes[1] == 168
                || bytes[0] == 172 && (16...31).contains(bytes[1])
        else { return nil }
    }
    return URL(string: "wss://\(value)/v2/client")
}

internal func pairingBase64(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

internal func pairingKey(_ encoded: String) -> Data? {
    guard encoded.utf8.count == 43 else { return nil }
    let padded = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="
    guard let bytes = Data(base64Encoded: padded), bytes.count == 32, pairingBase64(bytes) == encoded else {
        return nil
    }
    return bytes
}
