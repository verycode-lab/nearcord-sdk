import CryptoKit
import Foundation

func sdkText(_ value: String, max: Int, multiline: Bool = false) -> Bool {
    value.utf8.count <= max
        && !value.unicodeScalars.contains {
            $0.properties.generalCategory == .control && !(multiline && [9, 10, 13].contains($0.value))
        }
}

func fileBase64(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

func fileBytes(_ encoded: String, max: Int) throws -> Data {
    guard encoded.utf8.count <= (max * 4 + 2) / 3 else { throw sdkMalformed("data") }
    var s = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    s += String(repeating: "=", count: (4 - s.utf8.count % 4) % 4)
    guard let bytes = Data(base64Encoded: s), bytes.count <= max, fileBase64(bytes) == encoded else {
        throw sdkMalformed("data")
    }
    return bytes
}

// Check JSON as bytes. Foundation decodes strings and discards duplicate keys,
// but attachments preserve every escape and every number in the original file.
// UTF-8 and the 256 KiB limit are checked before entering this parser.
private struct AttachmentJSON {
    private let bytes: [UInt8]
    private var offset = 0

    static func valid(_ data: Data) -> Bool {
        var parser = AttachmentJSON(bytes: Array(data))
        guard parser.value(depth: 0) else { return false }
        parser.skipWhitespace()
        return parser.offset == parser.bytes.count
    }

    private mutating func take(_ scalar: Unicode.Scalar) -> Bool {
        guard offset < bytes.count, bytes[offset] == UInt8(ascii: scalar) else { return false }
        offset += 1
        return true
    }

    private mutating func skipWhitespace() {
        while offset < bytes.count {
            switch bytes[offset] {
            case 32, 9, 10, 13: offset += 1
            default: return
            }
        }
    }

    private mutating func value(depth: Int) -> Bool {
        skipWhitespace()
        let object = take("{")
        if object || take("[") {
            guard depth < 12 else { return false }
            let end: Unicode.Scalar = object ? "}" : "]"
            skipWhitespace()
            if take(end) { return true }
            repeat {
                if object {
                    skipWhitespace()
                    guard string() else { return false }
                    skipWhitespace()
                    guard take(":") else { return false }
                }
                guard value(depth: depth + 1) else { return false }
                skipWhitespace()
            } while take(",")
            return take(end)
        }
        if offset < bytes.count, bytes[offset] == UInt8(ascii: "\"") { return string() }
        for word in ["true", "false", "null"] where bytes[offset...].starts(with: word.utf8) {
            offset += word.utf8.count
            return true
        }
        return number()
    }

    private mutating func string() -> Bool {
        guard take("\"") else { return false }
        while offset < bytes.count {
            if take("\"") { return true }
            if take("\\") {
                if take("u") {
                    for _ in 0..<4 {
                        guard offset < bytes.count else { return false }
                        switch bytes[offset] {
                        case 48...57, 65...70, 97...102: offset += 1
                        default: return false
                        }
                    }
                } else {
                    guard offset < bytes.count, "\"\\/bfnrt".utf8.contains(bytes[offset]) else { return false }
                    offset += 1
                }
            } else {
                guard bytes[offset] >= 32 else { return false }
                offset += 1
            }
        }
        return false
    }

    private mutating func digits() -> Bool {
        let start = offset
        while offset < bytes.count, (48...57).contains(bytes[offset]) { offset += 1 }
        return offset > start
    }

    private mutating func number() -> Bool {
        let start = offset
        _ = take("-")
        guard take("0") || digits() else { return false }
        if take(".") && !digits() { return false }
        if take("e") || take("E") {
            if !take("+") { _ = take("-") }
            guard digits() else { return false }
        }
        return Double(String(decoding: bytes[start..<offset], as: UTF8.self))?.isFinite == true
    }
}

public struct Attachment: Sendable, Equatable {
    static let maxTotal = 8 << 20
    static func uploadLimit(_ type: String) -> Int {
        switch type {
        case "application/pdf": maxTotal
        case "text/plain", "text/csv", "application/json": 256 << 10
        default: 4 << 20
        }
    }

    public let mediaType: String
    public let bytes: Data
    public let filename: String?
    public let detail: String?

    public init(mediaType: String, bytes: Data, filename: String? = nil, detail: String? = nil) throws {
        try self.init(mediaType: mediaType, bytes: bytes, filename: filename, detail: detail, downloaded: false)
    }

    init(mediaType: String, bytes: Data, filename: String? = nil, detail: String? = nil, downloaded: Bool) throws {
        let isImage = ["image/jpeg", "image/png", "image/webp"].contains(mediaType)
        let limit = downloaded && isImage ? 8 << 20 : Self.uploadLimit(mediaType)
        guard !bytes.isEmpty, bytes.count <= limit, !isImage || bytes.count >= 16,
            !downloaded || isImage
        else { throw sdkInvalid("attachment size or type") }
        if let filename {
            guard !filename.isEmpty, filename == filename.trimmingCharacters(in: .whitespacesAndNewlines),
                !filename.unicodeScalars.contains(where: {
                    [.format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory)
                }),
                filename != ".", !filename.contains(".."), !filename.contains("/"), !filename.contains("\\"),
                filename.unicodeScalars.count <= 128, sdkText(filename, max: 512)
            else { throw sdkInvalid("filename") }
        }
        if let detail {
            guard isImage, ["auto", "low", "high", "original"].contains(detail) else { throw sdkInvalid("detail") }
        }
        let header = Array(bytes.prefix(16))
        func tag(_ s: String, at offset: Int = 0) -> Bool { header.dropFirst(offset).starts(with: s.utf8) }
        let valid: Bool
        switch mediaType {
        case "image/jpeg": valid = header.starts(with: [255, 216, 255])
        case "image/png": valid = header.starts(with: [137, 80, 78, 71, 13, 10, 26, 10])
        case "image/webp": valid = tag("RIFF") && tag("WEBP", at: 8)
        case "audio/wav": valid = tag("RIFF") && tag("WAVE", at: 8)
        case "audio/ogg": valid = header.count >= 12 && tag("OggS")
        case "audio/mp4", "audio/m4a": valid = header.count >= 12 && tag("ftyp", at: 4)
        case "audio/mpeg":
            valid =
                header.count >= 4
                && (tag("ID3")
                    || header[0] == 255 && header[1] & 224 == 224 && header[1] & 24 != 8 && header[1] & 6 != 0
                        && header[2] & 240 != 240 && header[2] & 12 != 12)
        case "application/pdf": valid = header.count >= 8 && tag("%PDF-")
        case "text/plain", "text/csv", "application/json":
            valid =
                String(data: bytes, encoding: .utf8).map { sdkText($0, max: limit, multiline: true) } == true
                && (mediaType != "application/json" || AttachmentJSON.valid(bytes))
        default: throw NearcordError("unsupported_media_type", mediaType: mediaType)
        }
        guard valid else { throw sdkInvalid("attachment content") }
        self.mediaType = mediaType
        self.bytes = bytes.withUnsafeBytes { Data($0) }
        self.filename = filename
        self.detail = detail
    }

    public static func jpeg(_ bytes: Data, filename: String? = nil, detail: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "image/jpeg", bytes: bytes, filename: filename, detail: detail)
    }

    public static func png(_ bytes: Data, filename: String? = nil, detail: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "image/png", bytes: bytes, filename: filename, detail: detail)
    }

    public static func webp(_ bytes: Data, filename: String? = nil, detail: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "image/webp", bytes: bytes, filename: filename, detail: detail)
    }

    public static func audio(_ mediaType: String, bytes: Data, filename: String? = nil) throws -> Attachment {
        guard mediaType.hasPrefix("audio/") else { throw sdkInvalid("audio media type") }
        return try Attachment(mediaType: mediaType, bytes: bytes, filename: filename)
    }

    public static func pdf(_ bytes: Data, filename: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "application/pdf", bytes: bytes, filename: filename)
    }

    public static func json(_ bytes: Data, filename: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "application/json", bytes: bytes, filename: filename)
    }

    public static func text(_ bytes: Data, filename: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "text/plain", bytes: bytes, filename: filename)
    }

    public static func csv(_ bytes: Data, filename: String? = nil) throws -> Attachment {
        try Attachment(mediaType: "text/csv", bytes: bytes, filename: filename)
    }

    static func upload(_ attachments: [Attachment]) throws -> [JSONValue] {
        guard attachments.count <= 4, attachments.allSatisfy({ $0.bytes.count <= uploadLimit($0.mediaType) }),
            attachments.reduce(0, { $0 + $1.bytes.count }) <= maxTotal
        else { throw sdkInvalid("attachments") }
        return attachments.map {
            var row: JSONObject = ["mediaType": .string($0.mediaType), "data": .string(fileBase64($0.bytes))]
            row["filename"] = $0.filename.map(JSONValue.string)
            row["detail"] = $0.detail.map(JSONValue.string)
            return .object(row)
        }
    }
}

func workspacePath(_ path: String, root: Bool = false) throws -> String {
    if path.isEmpty && root { return path }
    guard !path.isEmpty, sdkText(path, max: 512), !path.contains(":"), !path.contains("\\"),
        path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
            !$0.isEmpty && $0 != "." && $0 != ".."
        })
    else { throw sdkInvalid("workspace path") }
    return path
}

func validDigest(_ s: String) -> Bool {
    s.utf8.count == 64 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

public struct WorkspaceFileEntry: Sendable, Equatable {
    public let path: String
    public let size: Int
    public let mtimeMs: Int
    public let mediaType: String

    init(_ body: JSONObject) throws {
        path = try workspacePath(body.requiredString("path"))
        mediaType = try body.requiredString("mediaType")
        guard let size = body["size"]?.int, size >= 0, let mtime = body["mtimeMs"]?.int,
            !mediaType.isEmpty
        else { throw sdkMalformed("workspace file") }
        self.size = size
        mtimeMs = mtime
    }
}

public struct WorkspaceFileList: Sendable, Equatable {
    public let files: [WorkspaceFileEntry]
    public let truncated: Bool
}

public struct WorkspaceFile: Sendable, Equatable {
    public let path: String
    public let size: Int
    public let mtimeMs: Int
    public let mediaType: String
    public let sha256: String
    public let bytes: Data

    static func parse(_ body: JSONObject, path: String, digest: String?) throws -> WorkspaceFile? {
        let entry = try WorkspaceFileEntry(body)
        let sha = try body.requiredString("sha256")
        guard entry.path.utf8.elementsEqual(path.utf8), entry.size <= 8 << 20, validDigest(sha) else {
            throw sdkMalformed("workspace file")
        }
        if let flag = body["notModified"] {
            guard flag.bool == true, body["data"] == nil, sha == digest else { throw sdkMalformed("notModified") }
            return nil
        }
        let bytes = try fileBytes(body.requiredString("data"), max: entry.size)
        let computed = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        guard bytes.count == entry.size, computed == sha else { throw sdkMalformed("workspace file digest or size") }
        return WorkspaceFile(
            path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs,
            mediaType: entry.mediaType, sha256: sha, bytes: bytes)
    }
}
