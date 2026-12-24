import Foundation
import XCTest

@testable import NearcordSDK

private final class RedeemFixtureProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        do {
            let hash = try NearcordProto.pairCodeHash("001002003")
            let url = try XCTUnwrap(request.url)
            let host = try XCTUnwrap(url.host)
            XCTAssertEqual(url.scheme, "https")
            XCTAssertEqual(url.path, "/v2/pair-codes/redeem")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Nearcord-App"), "test.nearcord")
            XCTAssertNotNil(request.value(forHTTPHeaderField: "X-Nearcord-Bundle"))
            XCTAssertEqual(
                request.value(forHTTPHeaderField: "Authorization"),
                host == "relay.nearcord.test" ? "Bearer app-test" : nil)
            var body = request.httpBody ?? Data()
            if let input = request.httpBodyStream {
                input.open()
                defer { input.close() }
                var bytes = [UInt8](repeating: 0, count: 512)
                var n = input.read(&bytes, maxLength: bytes.count)
                while n > 0 {
                    body.append(contentsOf: bytes.prefix(n))
                    n = input.read(&bytes, maxLength: bytes.count)
                }
            }
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body), ["codeHash": hash])
            let keys = try NearcordProto.generateIdentity()
            let reply = [
                "bridgeId": try NearcordProto.bridgeID(publicKey: keys.publicKey),
                "bridgePublicKey": pairingBase64(keys.publicKey),
                "relayUrl": host == "swapped.example" ? "wss://unrelated.example" : "wss://eu." + host,
                "pairTicket": pairingBase64(Data(repeating: 8, count: 32)),
            ]
            client?.urlProtocol(
                self,
                didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!,
                cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: try JSONEncoder().encode(reply))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
}

final class PairingRedeemTests: XCTestCase, @unchecked Sendable {
    func testRedeemSendsHashAndAppCredentialOnlyToTrustedOrigin() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RedeemFixtureProtocol.self]
        let hash = try NearcordProto.pairCodeHash("001002003")
        let credentials = try RelayAppCredentials(trustedRelayUrl: "wss://relay.nearcord.test", bearerToken: "app-test")
        for host in ["relay.nearcord.test", "custom.example", "swapped.example"] {
            let session = URLSession(configuration: config)
            do {
                let (binding, ticket) = try await DiscoveryHTTP.redeem(
                    relay: URL(string: "wss://" + host)!,
                    hash: hash, appId: "test.nearcord", credentials: credentials, session: session)
                XCTAssertNotEqual(host, "swapped.example")
                XCTAssertEqual(binding.relayUrl, "wss://eu." + host)
                XCTAssertNotNil(pairingKey(ticket))
            } catch let error as NearcordError {
                XCTAssertEqual(host, "swapped.example")
                XCTAssertEqual(error.code, "invalid_invitation")
            }
        }
    }
}
