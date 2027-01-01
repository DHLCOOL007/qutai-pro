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
final class AgentProtectedTransport: NSObject, URLSessionDataDelegate {
  static let shared = AgentProtectedTransport()

  /// Fixed allowlisted provider endpoints. Custom endpoints are not
  /// protected-transport eligible in V1 (an arbitrary host cannot be
  /// allowlisted) and stay on the legacy path.
  static let allowlistedEndpoints: [String: [String]] = [
    "anthropic": ["https://api.anthropic.com/v1/messages"],
    "openai": ["https://api.openai.com/v1/chat/completions"],
    "gemini": ["https://generativelanguage.googleapis.com/v1beta/interactions"],
    "openrouter": ["https://openrouter.ai/api/v1/chat/completions"],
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

  private func credential(provider: String) -> String? {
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

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    queue.sync {
      guard var flight = inFlight[dataTask.taskIdentifier] else { return }
      flight.buffer.append(data)
      // Buffered+chunked delivery: flush at 16 KB.
      if flight.buffer.count >= 16_384 {
        chunkSink?([
          "requestId": flight.requestId, "seq": flight.seq,
          "base64": flight.buffer.base64EncodedString(), "done": false,
        ])
        flight.seq += 1
        flight.buffer = Data()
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
      "base64": done.buffer.base64EncodedString(), "done": true,
    ])
    done.completion(["requestId": done.requestId, "status": status], nil)
  }
}
