import Foundation
import Security

/// Data Protection Keychain storage, isolated by app identifier and installation.
public actor KeychainPairingStore: PairingStore {
    public static let shared = KeychainPairingStore()
    public init() {}

    private func query(_ appId: String, _ kind: PairingRecordKind, expected: UUID? = nil) -> [CFString: Any] {
        var query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "com.nearcord.sdk.hybrid.v2." + kind.rawValue,
            kSecAttrAccount: appId,
            kSecUseDataProtectionKeychain: true,
            kSecAttrSynchronizable: false,
        ]
        if let expected { query[kSecAttrGeneric] = Data(expected.uuidString.utf8) }
        return query
    }

    private func check(_ status: OSStatus) throws {
        guard status == errSecSuccess else {
            throw NearcordError("keychain_unavailable", "Keychain returned OSStatus \(status).")
        }
    }

    public func load(appId: String, kind: PairingRecordKind) throws -> Data? {
        var q = query(appId, kind)
        q[kSecReturnData] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        if status == errSecDecode { throw NearcordError("corrupt_pairing") }
        try check(status)
        guard let data = item as? Data else { throw NearcordError("corrupt_pairing") }
        return data
    }

    public func insertIdentity(appId: String, data: Data) throws -> Bool {
        var q = query(appId, .identity)
        q[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        q[kSecValueData] = data
        let status = SecItemAdd(q as CFDictionary, nil)
        if status == errSecDuplicateItem { return false }
        try check(status)
        return true
    }

    public func saveBinding(appId: String, data: Data, grantId: UUID, expecting: UUID?) throws -> Bool {
        let q = query(appId, .binding, expected: expecting)
        let values: [CFString: Any] = [
            kSecValueData: data, kSecAttrGeneric: Data(grantId.uuidString.utf8),
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        if expecting != nil {
            let status = SecItemUpdate(q as CFDictionary, values as CFDictionary)
            if status == errSecItemNotFound { return false }
            try check(status)
            return true
        }
        let add = SecItemAdd(q.merging(values) { _, rhs in rhs } as CFDictionary, nil)
        if add == errSecDuplicateItem { return false }
        try check(add)
        return true
    }

    public func removeBinding(appId: String, expecting: UUID?) throws {
        let status = SecItemDelete(query(appId, .binding, expected: expecting) as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }
}
