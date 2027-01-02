import CommonCrypto
import Foundation
import Security

/// Checkpoint 3 protected transport gateway (Swift authority). Credential
/// storage/retrieval lives in the iOS Keychain; endpoints are a fixed
/// allowlist; redirects and ambient cookies are refused; the final
/// serialized body gets a privacy check on the exact bytes; the Keychain
/// credential is injected as a header here and never crosses into the RN
/// JS heap for protected tasks. TS keeps request formatting, the streaming
/// parsers and cost pricing (src/ai/*); response bytes return as chunk
/// events (buffered+chunked: flush at 16 KB or completion — see
/// protectedTransport.ts for the honest streaming note).
///
/// Zero cross-provider failover: one pinned provider per protected task.
/// Budgets: 25 attempts/task plus per-project and daily call/cost caps,
/// enforced here as well as in TS.
///
/// AI-39: the same gateway also carries every legacy-assistant cloud
/// request. Keys are stored as a list per provider (rotation selects by
/// index from JS; the key itself never crosses into JS), the custom
/// endpoint's origin is bound natively at save time (a pending binding
/// covers test-before-save), the Qutai Credits origin is bound from build
/// configuration, and response bytes are scrubbed of the injected secrets.
/// Legacy dispatch is not subject to protected-task budgets or the
/// serialized-body privacy check (those are protected-task rules); the
/// per-task attempt budget stays in TS rotation. Redirects and ambient
/// cookies are refused exactly as for protected tasks.
final class AgentProtectedTransport: NSObject, URLSessionDataDelegate {
  static let shared = AgentProtectedTransport()

  /// Fixed allowlisted provider endpoints for protected tasks. The legacy
  /// assistant's custom endpoint is eligible through its natively bound
  /// origin instead (AI-39, dispatchLegacy).
  static let allowlistedEndpoints: [String: [String]] = [
    "anthropic": ["https://api.anthropic.com/v1/messages"],
    "openai": ["https://api.openai.com/v1/chat/completions"],
    "gemini": ["https://generativelanguage.googleapis.com/v1beta/interactions"],
    "openrouter": ["https://openrouter.ai/api/v1/chat/completions"],
  ]

  /// Legacy-assistant endpoints (AI-39): the adapters' real URLs. OpenAI's
  /// adapter speaks the Responses API; OpenRouter's catalogue is a GET.
  static let legacyEndpoints: [String: [String]] = [
    "anthropic": ["https://api.anthropic.com/v1/messages"],
    "openai": ["https://api.openai.com/v1/responses"],
    "gemini": ["https://generativelanguage.googleapis.com/v1beta/interactions"],
    "openrouter": [
      "https://openrouter.ai/api/v1/chat/completions",
      "https://openrouter.ai/api/v1/models",
    ],
  ]

  static let vaultProviders: Set<String> = [
    "anthropic", "openai", "gemini", "openrouter", "custom", "credits",
  ]

  private static let keychainService = "com.dhl.qutai.protected-credentials"
  private let queue = DispatchQueue(label: "com.dhl.qutai.agent.transport")
  private var taskAttempts: [String: Int] = [:]
  private var projectCalls: [String: Int] = [:]
  private var dailyCalls = 0
  private var dailyCostNanos: Int64 = 0
  private var dayKey = ""
  var perProjectCallLimit = 200
  var dailyCallLimit = 500
  var dailyCostLimitNanos: Int64 = 5_000_000_000

  private struct InFlight {
    var requestId: String
    var seq: Int
    var buffer: Data
    var completion: ([String: Any]?, String?) -> Void
    var task: URLSessionDataTask? = nil
    var emitHeaders: Bool = false
    var status: Int = 0
    var headers: [String: String] = [:]
    var scrub: [String] = []
    var flushScheduled: Bool = false
  }
  private var inFlight: [Int: InFlight] = [:]
  var chunkSink: (([String: Any]) -> Void)?

  private lazy var session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    // No ambient cookies, no shared cache, no credential storage.
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.urlCredentialStorage = nil
    // Long streamed answers: no short request timeout (JS stall/abort rules apply).
    config.timeoutIntervalForRequest = 3600
    config.timeoutIntervalForResource = 86400
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  // MARK: - Keychain

  /// Store a credential in the Keychain (this device only, after first
  /// unlock). The value is never logged and never returned to JS.
  func storeCredential(provider: String, key: String) -> Bool {
    guard !provider.isEmpty, !key.isEmpty, let data = key.data(using: .utf8) else {
      return false
    }
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: provider,
    ]
    SecItemDelete(query as CFDictionary)
    var add = query
    add[kSecValueData as String] = data
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
  }

  func hasCredential(provider: String) -> Bool {
    credential(provider: provider) != nil
  }

  private func singleCredential(provider: String) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: provider,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
          let data = item as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// The first key of the provider's vault list (AI-39), falling back to
  /// the protected-task era single credential.
  private func credential(provider: String) -> String? {
    keyList(slot: provider).first
  }

  private func authHeaders(provider: String, key: String) -> [String: String] {
    switch provider {
    case "anthropic":
      return ["x-api-key": key, "anthropic-version": "2023-06-01"]
    case "gemini":
      return ["x-goog-api-key": key]
    default:
      return ["Authorization": "Bearer \(key)"]
    }
  }


  // MARK: - Vault (AI-39): key lists, custom headers, origin bindings

  private func validSlot(_ slot: String) -> Bool {
    if Self.vaultProviders.contains(slot) { return true }
    if slot.hasPrefix("pending:") {
      return Self.vaultProviders.contains(String(slot.dropFirst("pending:".count)))
    }
    return false
  }

  private func keychainRead(account: String) -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
    return item as? Data
  }

  private func keychainWrite(account: String, data: Data) -> Bool {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: account,
    ]
    SecItemDelete(query as CFDictionary)
    var add = query
    add[kSecValueData as String] = data
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
  }

  private func keychainDelete(account: String) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: account,
    ]
    SecItemDelete(query as CFDictionary)
  }

  /// The key list for a slot. Falls back to the protected-task era single
  /// credential (account == provider) so an earlier copy keeps working.
  func keyList(slot: String) -> [String] {
    guard validSlot(slot) else { return [] }
    if let data = keychainRead(account: "keys:\(slot)"),
       let list = try? JSONDecoder().decode([String].self, from: data) {
      return list.filter { !$0.isEmpty }
    }
    if Self.vaultProviders.contains(slot), let single = singleCredential(provider: slot), !single.isEmpty {
      return [single]
    }
    return []
  }

  func storeKeys(slot: String, keys: [String]) -> Bool {
    guard validSlot(slot) else { return false }
    let clean = keys.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if clean.isEmpty { return clearKeys(slot: slot) }
    guard let data = try? JSONEncoder().encode(clean) else { return false }
    guard keychainWrite(account: "keys:\(slot)", data: data) else { return false }
    // The list supersedes the single-credential copy.
    if Self.vaultProviders.contains(slot) { keychainDelete(account: slot) }
    return true
  }

  func clearKeys(slot: String) -> Bool {
    guard validSlot(slot) else { return false }
    keychainDelete(account: "keys:\(slot)")
    if Self.vaultProviders.contains(slot) { keychainDelete(account: slot) }
    return true
  }

  func copyKeys(fromSlot: String, toSlot: String) -> Bool {
    guard validSlot(fromSlot), validSlot(toSlot) else { return false }
    return storeKeys(slot: toSlot, keys: keyList(slot: fromSlot))
  }

  static func sha256Hex(_ text: String) -> String {
    let bytes = Array(text.utf8)
    var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
    bytes.withUnsafeBufferPointer { buffer in
      _ = CC_SHA256(buffer.baseAddress, CC_LONG(bytes.count), &digest)
    }
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  /// Presence + hashes only; the keys themselves never return to JS here.
  func keyInfo(slot: String) -> [String: Any] {
    let keys = keyList(slot: slot)
    return ["count": keys.count, "hashes": keys.map { Self.sha256Hex($0) }]
  }

  /// Explicit backup opt-in only: the one raw-key return path.
  func keysForBackup(slot: String) -> [String] {
    keyList(slot: slot)
  }

  private struct StoredHeader: Codable {
    var name: String
    var value: String
  }

  private func storedHeaders(slot: String) -> [StoredHeader] {
    guard slot == "saved" || slot == "pending",
          let data = keychainRead(account: "custom-headers:\(slot)"),
          let rows = try? JSONDecoder().decode([StoredHeader].self, from: data) else {
      return []
    }
    return rows
  }

  /// Replace a header list. A row with an empty value keeps the saved value
  /// for that name (settings UI shows names + masked placeholders only).
  func storeCustomHeaders(slot: String, headers: [[String: Any]]) -> Bool {
    guard slot == "saved" || slot == "pending" else { return false }
    var pool: [String: String] = [:]
    for row in storedHeaders(slot: "saved") { pool[row.name.lowercased()] = row.value }
    for row in storedHeaders(slot: slot) { pool[row.name.lowercased()] = row.value }
    var rows: [StoredHeader] = []
    for header in headers.prefix(5) {
      guard let name = (header["name"] as? String)?.trimmingCharacters(in: .whitespaces),
            !name.isEmpty else { continue }
      let typed = (header["value"] as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
      let value = typed.isEmpty ? (pool[name.lowercased()] ?? "") : typed
      if value.isEmpty { continue }
      rows.append(StoredHeader(name: name, value: value))
    }
    if rows.isEmpty {
      keychainDelete(account: "custom-headers:\(slot)")
      return true
    }
    guard let data = try? JSONEncoder().encode(rows) else { return false }
    return keychainWrite(account: "custom-headers:\(slot)", data: data)
  }

  func customHeaderInfo(slot: String) -> [String: Any] {
    let rows = storedHeaders(slot: slot)
    return [
      "names": rows.map { $0.name },
      "hashes": rows.map { Self.sha256Hex($0.value) },
    ]
  }

  func customHeadersForBackup() -> [[String: String]] {
    storedHeaders(slot: "saved").map { ["name": $0.name, "value": $0.value] }
  }

  // MARK: - Origin bindings

  static func isPrivateHost(_ host: String) -> Bool {
    let h = host.lowercased()
    if h == "localhost" || h.hasSuffix(".localhost") || h.hasSuffix(".local") { return true }
    let parts = h.split(separator: ".").map { Int($0) }
    if parts.count == 4, parts.allSatisfy({ $0 != nil && $0! >= 0 && $0! <= 255 }) {
      let a = parts[0]!, b = parts[1]!
      return a == 127 || a == 10 || (a == 172 && b >= 16 && b <= 31)
        || (a == 192 && b == 168) || (a == 169 && b == 254)
    }
    if h == "::1" { return true }
    if h.hasPrefix("::ffff:") { return isPrivateHost(String(h.dropFirst("::ffff:".count))) }
    if let first = h.split(separator: ":").first, let value = Int(first, radix: 16) {
      return (value & 0xffc0) == 0xfe80 || (value & 0xfe00) == 0xfc00
    }
    return false
  }

  /// A bindable base URL: https anywhere, http only to a private/loopback
  /// host (the cleartext guard, mirroring src/ai/http.ts assertSecureUrl).
  static func validBaseUrl(_ text: String) -> String? {
    var base = text.trimmingCharacters(in: .whitespacesAndNewlines)
    while base.hasSuffix("/") { base.removeLast() }
    guard let url = URL(string: base), let scheme = url.scheme?.lowercased(),
          let host = url.host, !host.isEmpty,
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else {
      return nil
    }
    if scheme == "https" { return base }
    if scheme == "http", isPrivateHost(host) { return base }
    return nil
  }

  func bindCustomEndpoint(slot: String, baseUrl: String) -> Bool {
    guard slot == "saved" || slot == "pending" else { return false }
    if baseUrl.trimmingCharacters(in: .whitespaces).isEmpty {
      keychainDelete(account: "binding:custom:\(slot)")
      return true
    }
    guard let base = Self.validBaseUrl(baseUrl), let data = base.data(using: .utf8) else {
      return false
    }
    return keychainWrite(account: "binding:custom:\(slot)", data: data)
  }

  func bindCreditsEndpoint(baseUrl: String) -> Bool {
    guard let base = Self.validBaseUrl(baseUrl), let data = base.data(using: .utf8) else {
      return false
    }
    return keychainWrite(account: "binding:credits", data: data)
  }

  private func binding(account: String) -> String? {
    guard let data = keychainRead(account: account) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  // MARK: - Legacy dispatch (AI-39)

  private func legacyUrlAllowed(provider: String, slot: String, method: String, url: String) -> Bool {
    if let endpoints = Self.legacyEndpoints[provider] {
      if endpoints.contains(url) { return method == "POST" || url.hasSuffix("/models") }
      // OpenRouter catalogue carries a query string.
      if provider == "openrouter", method == "GET",
         url.hasPrefix("https://openrouter.ai/api/v1/models?") { return true }
      return false
    }
    if provider == "custom" {
      let bindingSlot = slot == "pending:custom" ? "pending" : "saved"
      guard let base = binding(account: "binding:custom:\(bindingSlot)") else { return false }
      if method == "POST" { return url == "\(base)/chat/completions" }
      if method == "GET" { return url == "\(base)/models" }
      return false
    }
    if provider == "credits" {
      guard let base = binding(account: "binding:credits"), url.hasPrefix("\(base)/") else {
        return false
      }
      let path = String(url.dropFirst(base.count)).split(separator: "?").first.map(String.init) ?? ""
      switch (method, path) {
      case ("GET", "/config"), ("GET", "/credits"),
           ("POST", "/relay"), ("POST", "/relay/intro"),
           ("POST", "/relay/organise-memory"), ("POST", "/purchases/verify"):
        return true
      default:
        return false
      }
    }
    return false
  }

  /// Dispatch one legacy-assistant request through the gateway. JS built the
  /// body and non-secret headers; the credential for `keyIndex` (and the
  /// custom endpoint's stored extra headers) are injected here.
  func dispatchLegacy(
    requestId: String, provider: String, slot: String, keyIndex: Int?,
    method: String, url: String, headers: [String: String], body: String?,
    includeCustomHeaders: Bool, customHeadersSlot: String,
    completion: @escaping ([String: Any]?, String?) -> Void
  ) {
    guard Self.vaultProviders.contains(provider), validSlot(slot),
          slot == provider || slot == "pending:\(provider)",
          method == "GET" || method == "POST",
          legacyUrlAllowed(provider: provider, slot: slot, method: method, url: url),
          let target = URL(string: url) else {
      completion(nil, "ERR_ENDPOINT_NOT_ALLOWLISTED")
      return
    }
    var key: String? = nil
    if let keyIndex = keyIndex {
      let keys = keyList(slot: slot)
      guard keyIndex >= 0, keyIndex < keys.count else {
        completion(nil, "ERR_NO_PROTECTED_CREDENTIAL")
        return
      }
      key = keys[keyIndex]
    }
    var request = URLRequest(url: target)
    request.httpMethod = method
    request.timeoutInterval = 3600
    if let body = body { request.httpBody = body.data(using: .utf8) }
    let stripped: Set<String> = [
      "authorization", "x-api-key", "x-goog-api-key", "cookie",
      "host", "content-length", "connection",
    ]
    for (name, value) in headers where !stripped.contains(name.lowercased()) {
      request.setValue(value, forHTTPHeaderField: name)
    }
    var scrub: [String] = []
    if let key = key {
      scrub.append(key)
      for (name, value) in authHeaders(provider: provider, key: key) {
        request.setValue(value, forHTTPHeaderField: name)
      }
    }
    if includeCustomHeaders {
      for row in storedHeaders(slot: customHeadersSlot) {
        scrub.append(row.value)
        // The key's Authorization wins over a stored row of the same name.
        if key != nil, row.name.lowercased() == "authorization" { continue }
        request.setValue(row.value, forHTTPHeaderField: row.name)
      }
    }
    let task = session.dataTask(with: request)
    queue.sync {
      inFlight[task.taskIdentifier] = InFlight(
        requestId: requestId, seq: 0, buffer: Data(), completion: completion,
        task: task, emitHeaders: true, scrub: scrub.filter { $0.count >= 4 }
      )
    }
    task.resume()
  }

  func cancelDispatch(requestId: String) {
    queue.sync {
      for flight in inFlight.values where flight.requestId == requestId {
        flight.task?.cancel()
      }
    }
  }

  /// Remove injected secrets from response bytes before they cross to JS
  /// (a server echoing the key back must not put it in the JS heap).
  private func scrubbed(_ data: Data, secrets: [String]) -> Data {
    var out = data
    for secret in secrets {
      guard let needle = secret.data(using: .utf8), !needle.isEmpty else { continue }
      let replacement = Data("[redacted]".utf8)
      while let range = out.range(of: needle) {
        out.replaceSubrange(range, with: replacement)
      }
    }
    return out
  }

  // MARK: - Budgets

  private func claimBudget(taskId: String, projectId: String) -> String? {
    let today = ISO8601DateFormatter().string(from: Date()).prefix(10)
    if String(today) != dayKey {
      dayKey = String(today)
      dailyCalls = 0
      dailyCostNanos = 0
    }
    let attempts = (taskAttempts[taskId] ?? 0) + 1
    if attempts > 25 { return "ERR_ATTEMPT_BUDGET" }
    if (projectCalls[projectId] ?? 0) + 1 > perProjectCallLimit { return "ERR_PROJECT_BUDGET" }
    if dailyCalls + 1 > dailyCallLimit { return "ERR_DAILY_BUDGET" }
    if dailyCostNanos > dailyCostLimitNanos { return "ERR_DAILY_COST_BUDGET" }
    taskAttempts[taskId] = attempts
    projectCalls[projectId] = (projectCalls[projectId] ?? 0) + 1
    dailyCalls += 1
    return nil
  }

  func recordCost(nanos: Int64) {
    queue.async { self.dailyCostNanos += max(0, nanos) }
  }

  // MARK: - Dispatch

  /// Validate and dispatch one protected request. Fails closed before any
  /// Keychain or network access on mode/provider/endpoint/privacy errors.
  func dispatch(
    requestId: String, taskId: String, projectId: String, provider: String,
    endpoint: String, body: String, privacy: AgentPrivacyConfig,
    completion: @escaping ([String: Any]?, String?) -> Void
  ) {
    let resolved = privacy.resolved()
    if resolved.mode == .localOnly {
      completion(nil, "ERR_PRIVACY_LOCAL_ONLY:\(resolved.reason)")
      return
    }
    if privacy.provider != provider {
      completion(nil, "ERR_PROVIDER_PIN")
      return
    }
    guard let allowed = Self.allowlistedEndpoints[provider], allowed.contains(endpoint),
          let url = URL(string: endpoint) else {
      completion(nil, "ERR_ENDPOINT_NOT_ALLOWLISTED")
      return
    }
    if body.range(of: "\"(apiKey|api_key|authorization|x-api-key)\"",
                  options: [.regularExpression, .caseInsensitive]) != nil {
      completion(nil, "ERR_CREDENTIAL_IN_BODY")
      return
    }
    let violations = agentCheckSerializedBody(body)
    if !violations.isEmpty {
      completion(nil, "ERR_PRIVACY_BODY:\(violations.joined(separator: ","))")
      return
    }
    if let budgetError = queue.sync(execute: { claimBudget(taskId: taskId, projectId: projectId) }) {
      completion(nil, budgetError)
      return
    }
    guard let key = credential(provider: provider) else {
      completion(nil, "ERR_NO_PROTECTED_CREDENTIAL")
      return
    }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.httpBody = body.data(using: .utf8)
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    for (name, value) in authHeaders(provider: provider, key: key) {
      request.setValue(value, forHTTPHeaderField: name)
    }
    let task = session.dataTask(with: request)
    queue.sync {
      inFlight[task.taskIdentifier] = InFlight(
        requestId: requestId, seq: 0, buffer: Data(), completion: completion
      )
    }
    task.resume()
  }

  // MARK: - URLSessionDataDelegate

  /// Redirects are never followed: an allowlisted endpoint that redirects
  /// (especially cross-origin) is a hard failure, not a hop.
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    if let http = response as? HTTPURLResponse {
      queue.sync {
        if var flight = inFlight[dataTask.taskIdentifier] {
          flight.status = http.statusCode
          var headers: [String: String] = [:]
          for (name, value) in http.allHeaderFields {
            if let name = name as? String, let value = value as? String {
              headers[name] = value
            }
          }
          flight.headers = headers
          inFlight[dataTask.taskIdentifier] = flight
          if flight.emitHeaders {
            chunkSink?([
              "requestId": flight.requestId, "seq": -1, "kind": "headers",
              "status": flight.status, "headers": headers,
              "base64": "", "done": false,
            ])
          }
        }
      }
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    queue.sync {
      guard var flight = inFlight[dataTask.taskIdentifier] else { return }
      flight.buffer.append(data)
      // Buffered+chunked delivery: flush at 16 KB or after 50 ms, so
      // streamed text is not held back waiting for a full buffer.
      if flight.buffer.count >= 16_384 {
        chunkSink?([
          "requestId": flight.requestId, "seq": flight.seq,
          "base64": scrubbed(flight.buffer, secrets: flight.scrub).base64EncodedString(),
          "done": false,
        ])
        flight.seq += 1
        flight.buffer = Data()
      } else if !flight.flushScheduled {
        flight.flushScheduled = true
        let identifier = dataTask.taskIdentifier
        queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in
          guard let self = self, var pending = self.inFlight[identifier] else { return }
          pending.flushScheduled = false
          if !pending.buffer.isEmpty {
            self.chunkSink?([
              "requestId": pending.requestId, "seq": pending.seq,
              "base64": self.scrubbed(pending.buffer, secrets: pending.scrub).base64EncodedString(),
              "done": false,
            ])
            pending.seq += 1
            pending.buffer = Data()
          }
          self.inFlight[identifier] = pending
        }
      }
      inFlight[dataTask.taskIdentifier] = flight
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    var flight: InFlight?
    queue.sync { flight = inFlight.removeValue(forKey: task.taskIdentifier) }
    guard let done = flight else { return }
    if let error = error {
      done.completion(nil, "ERR_TRANSPORT:\(error.localizedDescription)")
      return
    }
    let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
    if status >= 300 && status < 400 {
      done.completion(nil, "ERR_REDIRECT_REFUSED:\(status)")
      return
    }
    chunkSink?([
      "requestId": done.requestId, "seq": done.seq,
      "base64": scrubbed(done.buffer, secrets: done.scrub).base64EncodedString(), "done": true,
    ])
    done.completion(
      ["requestId": done.requestId, "status": status, "headers": done.headers], nil
    )
  }
}
