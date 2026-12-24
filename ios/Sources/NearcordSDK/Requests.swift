import Foundation

func sdkDecode<T: Decodable>(_ type: T.Type, _ body: JSONObject) throws -> T {
    do { return try JSONDecoder().decode(type, from: JSONEncoder().encode(body)) } catch {
        throw sdkMalformed(String(describing: type))
    }
}

func harnessBody(_ id: String?) throws -> JSONObject {
    guard let id else { return [:] }
    guard id.range(of: #"^[a-z][a-z0-9_-]{0,63}\z"#, options: .regularExpression) != nil else {
        throw sdkInvalid("harnessId")
    }
    return ["harnessId": .string(id)]
}

func pageBody(cursor: String?, harnessId: String? = nil) throws -> JSONObject {
    var body = try harnessBody(harnessId)
    if let cursor {
        guard !cursor.isEmpty, cursor.utf8.count <= 4096 else { throw sdkInvalid("cursor") }
        body["cursor"] = .string(cursor)
    }
    return body
}

func checkTitle(_ value: String) throws {
    guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        value.unicodeScalars.count <= 120, sdkText(value, max: 480)
    else { throw sdkInvalid("title") }
}

private func insert(_ value: String?, _ key: String, _ max: Int, in body: inout JSONObject, multiline: Bool = false)
    throws
{
    guard let value else { return }
    guard multiline || !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        sdkText(value, max: max, multiline: multiline)
    else { throw sdkInvalid(key) }
    body[key] = .string(value)
}

extension TextModelSelection {
    fileprivate func apply(to body: inout JSONObject) throws {
        try insert(model, "model", 256, in: &body)
        try insert(effort, "effort", 256, in: &body)
    }
}

extension ThreadOptions {
    func body() throws -> JSONObject {
        var body = try harnessBody(harnessId)
        try selection?.apply(to: &body)
        if let title {
            try checkTitle(title)
            body["title"] = .string(title)
        }
        if let mode {
            guard mode == "voice" else { throw sdkInvalid("mode") }
            body["mode"] = .string(mode)
        }
        if let liveFunctions {
            body["liveFunctions"] = .array(try liveFunctions.catalogValue())
        }
        try insert(instructions, "instructions", 16384, in: &body, multiline: true)
        try insert(cwd, "cwd", 1024, in: &body)
        try insert(personality, "personality", 64, in: &body)
        try insert(serviceTier, "serviceTier", 64, in: &body)
        body["access"] = access.map { .string($0.rawValue) }
        return body
    }
}

private func checkedSchema(_ object: JSONObject, limit: Int) throws -> JSONValue {
    var remaining = limit
    func visit(_ node: JSONValue, _ depth: Int) throws {
        remaining -= 1
        guard remaining >= 0, depth <= 13 else { throw sdkInvalid("JSON size or depth") }
        switch node {
        case .array(let a): for item in a { try visit(item, depth + 1) }
        case .object(let o):
            for (key, value) in o {
                remaining -= key.utf8.count
                try visit(value, depth + 1)
            }
        case .string(let s): remaining -= s.utf8.count
        case .number(let n): guard n.isFinite else { throw sdkInvalid("JSON number") }
        default: break
        }
    }
    try visit(.object(object), 1)
    guard !object.isEmpty, remaining >= 0, try JSONEncoder().encode(object).count <= limit else {
        throw sdkInvalid("JSON size")
    }
    return .object(object)
}

extension SendOptions {
    func body(text: String?, events: Bool) throws -> JSONObject {
        let text = text ?? ""
        guard sdkText(text, max: 16384, multiline: true),
            !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty || !inputItems.isEmpty
        else { throw sdkInvalid("text") }
        var body: JSONObject = ["text": .string(text)]
        try selection?.apply(to: &body)
        if !attachments.isEmpty { body["attachments"] = .array(try Attachment.upload(attachments)) }
        guard inputItems.count <= 32 else { throw sdkInvalid("inputItems") }
        if !inputItems.isEmpty {
            body["inputItems"] = .array(
                try inputItems.map { item in
                    var row: JSONObject = ["type": .string(item.type.rawValue)]
                    try insert(item.name, "name", 256, in: &row)
                    try insert(item.path, "path", 4096, in: &row)
                    return .object(row)
                })
        }
        if let outputSchema { body["outputSchema"] = try checkedSchema(outputSchema, limit: 16384) }
        if let collaborationMode { body["collaborationMode"] = try checkedSchema(collaborationMode, limit: 8192) }
        try insert(personality, "personality", 64, in: &body)
        try insert(summary, "summary", 64, in: &body)
        try insert(serviceTier, "serviceTier", 64, in: &body)
        if events { body["events"] = true }
        return body
    }
}

extension LiveStartOptions {
    func body() throws -> JSONObject {
        guard functionSpeech == nil || (liveFunctions != nil && clientManagedHandoffs != false) else {
            throw sdkInvalid("functionSpeech requires liveFunctions and clientManagedHandoffs")
        }
        var body: JSONObject = [:]
        for (k, v) in [("prompt", prompt), ("instructions", instructions), ("endInstructions", endInstructions)] {
            try insert(v, k, 16384, in: &body, multiline: true)
        }
        if let model {
            guard model.utf8.count <= 256,
                model.range(of: #"^[A-Za-z0-9][A-Za-z0-9._:/-]*\z"#, options: .regularExpression) != nil
            else {
                throw sdkInvalid("model")
            }
            body["model"] = .string(model)
        }
        if !includeStartupContext { body["includeStartupContext"] = false }
        if let liveFunctions {
            body["liveFunctions"] = .array(try liveFunctions.catalogValue())
        }
        if functionSpeech != nil {
            body["clientManagedHandoffs"] = .bool(true)
            body["delegationAckFiller"] = .bool(delegationAckFiller ?? false)
        } else {
            body["clientManagedHandoffs"] = clientManagedHandoffs.map(JSONValue.bool)
            body["delegationAckFiller"] = delegationAckFiller.map(JSONValue.bool)
        }
        if !initialItems.isEmpty {
            guard initialItems.count <= 32, initialItems.reduce(0, { $0 + $1.text.utf8.count }) <= 32768 else {
                throw sdkInvalid("initialItems")
            }
            body["initialItems"] = .array(
                try initialItems.map {
                    guard ["user", "assistant", "developer"].contains($0.role),
                        !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        sdkText($0.text, max: 32768, multiline: true)
                    else { throw sdkInvalid("initialItems") }
                    return .object(["role": .string($0.role), "text": .string($0.text)])
                })
        }
        return body
    }
}
