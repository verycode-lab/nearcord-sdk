import Darwin
import Foundation
import Network

internal func isLocalPeer(_ url: URL) -> Bool {
    guard let host = url.host?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), !host.isEmpty else {
        return false
    }
    let family = host.contains(":") ? AF_INET6 : AF_INET
    var wanted = [UInt8](repeating: 0, count: family == AF_INET ? 4 : 16)
    guard inet_pton(family, host, &wanted) == 1 else { return false }

    func bytes(_ addr: UnsafeMutablePointer<sockaddr>) -> [UInt8] {
        if family == AF_INET {
            var v = UnsafeRawPointer(addr).assumingMemoryBound(to: sockaddr_in.self).pointee.sin_addr
            return withUnsafeBytes(of: &v) { Array($0) }
        }
        var v = UnsafeRawPointer(addr).assumingMemoryBound(to: sockaddr_in6.self).pointee.sin6_addr
        return withUnsafeBytes(of: &v) { Array($0) }
    }
    var head: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&head) == 0 else { return false }
    defer { freeifaddrs(head) }
    var cursor = head
    while let pointer = cursor {
        let interface = pointer.pointee
        cursor = interface.ifa_next
        guard interface.ifa_flags & UInt32(IFF_UP | IFF_RUNNING) == UInt32(IFF_UP | IFF_RUNNING),
            String(cString: interface.ifa_name).hasPrefix("en"),
            let address = interface.ifa_addr, Int32(address.pointee.sa_family) == family,
            let mask = interface.ifa_netmask
        else { continue }
        let bits = bytes(mask)
        let mine = bytes(address)
        if bits.contains(where: { $0 != 0 }), bits.indices.allSatisfy({ (mine[$0] ^ wanted[$0]) & bits[$0] == 0 }) {
            return true
        }
    }
    return false
}

internal struct BonjourCandidate: Hashable, Sendable {
    let endpoint: String
    let bridgeId: String
}

/// All browser, resolution and completion callbacks run on one serial queue. Cancellation also
/// goes through that queue so a late DNS answer cannot resume the continuation a second time.
private final class BonjourLookup: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.nearcord.sdk.bonjour")
    private let browser: NWBrowser
    private var connections = [NWEndpoint: NWConnection]()
    private var answers = [BonjourCandidate]()
    private var continuation: CheckedContinuation<[BonjourCandidate], Never>?
    private var ended = false

    init() {
        let params = NWParameters.tcp
        params.prohibitedInterfaceTypes = [.cellular, .loopback, .other]
        browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_nearcord._tcp", domain: "local."), using: params)
    }

    private func finish() {
        ended = true
        browser.cancel()
        browser.browseResultsChangedHandler = nil
        for connection in connections.values {
            connection.stateUpdateHandler = nil
            connection.cancel()
        }
        connections.removeAll()
        continuation?.resume(returning: answers)
        continuation = nil
    }

    private func consider(_ result: NWBrowser.Result) {
        guard !ended, connections.count < 8, connections[result.endpoint] == nil,
            case .bonjour(let txt) = result.metadata,
            txt.getEntry(for: "v")?.data == Data("3".utf8),
            let data = txt.getEntry(for: "bid")?.data, let id = String(data: data, encoding: .utf8),
            pairingKey(id) != nil
        else { return }
        let params = NWParameters.tcp
        params.prohibitedInterfaceTypes = [.cellular, .loopback, .other]
        let connection = NWConnection(to: result.endpoint, using: params)
        connections[result.endpoint] = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self, let connection, case .ready = state,
                case .hostPort(let host, let port) = connection.currentPath?.remoteEndpoint
            else { return }
            let literal: String
            switch host {
            case .ipv4(let ip): literal = ip.debugDescription
            case .ipv6(let ip): literal = "[" + ip.debugDescription + "]"
            default: return
            }
            // Network may append an interface scope to a numeric address. Only accept the
            // canonical literal and re-check that a Wi-Fi/Ethernet interface covers its subnet.
            let endpoint = literal.split(separator: "%", maxSplits: 1).first.map(String.init) ?? literal
            let candidate =
                (literal.hasPrefix("[") && !endpoint.hasSuffix("]") ? endpoint + "]" : endpoint) + ":"
                + String(port.rawValue)
            if let url = lanEndpoint(candidate), isLocalPeer(url) {
                let item = BonjourCandidate(endpoint: candidate, bridgeId: id)
                if !answers.contains(item) { answers.append(item) }
            }
            connection.cancel()
            if answers.count >= 4 { finish() }
        }
        connection.start(queue: queue)
    }

    func run(timeout: TimeInterval) async -> [BonjourCandidate] {
        await withTaskCancellationHandler {
            await withCheckedContinuation { pending in
                queue.async { [self] in
                    guard !ended else {
                        pending.resume(returning: [])
                        return
                    }
                    continuation = pending
                    browser.browseResultsChangedHandler = { [weak self] results, _ in
                        for result in results { self?.consider(result) }
                    }
                    browser.start(queue: queue)
                    queue.asyncAfter(deadline: .now() + timeout) { [weak self] in self?.finish() }
                }
            }
        } onCancel: {
            self.queue.async { self.finish() }
        }
    }
}

internal func browseNearcord(timeout: TimeInterval) async -> [BonjourCandidate] {
    await BonjourLookup().run(timeout: timeout)
}
