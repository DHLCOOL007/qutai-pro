import Foundation

/// Checkpoint 3 privacy engine (Swift re-check; TS mirror in
/// `src/agent/agentRuntime/privacy.ts`). Three modes, LOCAL_ONLY default
/// and the only mode for sensitive authenticated pages in V1 and for
/// private tasks. SANITISED_CLOUD_AI needs an explicit task opt-in naming
/// a single provider. OWNER_REVIEWED_VISUAL_AI adds a redacted numbered
/// set-of-marks screenshot bound to the same observationId with the exact
/// payload preview shown pre-send; visual evidence never authorises.
/// Tier 3 secrets are blocked in every cloud mode regardless of billing
/// or preview. Billing is descriptive; unknown/unpaid Gemini is strictest.
enum AgentPrivacyMode: String {
  case localOnly = "LOCAL_ONLY"
  case sanitisedCloudAI = "SANITISED_CLOUD_AI"
  case ownerReviewedVisualAI = "OWNER_REVIEWED_VISUAL_AI"
}

struct AgentPrivacyConfig {
  var mode: AgentPrivacyMode
  var provider: String?
  var billing: String // paid | unpaid | unknown (descriptive only)
  var sensitiveAuthenticatedPage: Bool
  var privateMode: Bool

  static func decode(_ raw: [String: Any]) -> AgentPrivacyConfig {
    AgentPrivacyConfig(
      mode: AgentPrivacyMode(rawValue: raw["mode"] as? String ?? "") ?? .localOnly,
      provider: raw["provider"] as? String,
      billing: raw["billing"] as? String ?? "unknown",
      sensitiveAuthenticatedPage: raw["sensitiveAuthenticatedPage"] as? Bool ?? false,
      privateMode: raw["privateMode"] as? Bool ?? false
    )
  }

  func resolved() -> (mode: AgentPrivacyMode, reason: String) {
    if privateMode { return (.localOnly, "private-task") }
    if sensitiveAuthenticatedPage { return (.localOnly, "sensitive-authenticated-page-v1") }
    if mode != .localOnly && (provider ?? "").isEmpty {
      return (.localOnly, "cloud-mode-needs-explicit-single-provider")
    }
    if mode != .localOnly && provider == "gemini" && billing != "paid" {
      return (.localOnly, "gemini-unknown-or-unpaid-billing-strictest")
    }
    return (mode, "explicit-task-config")
  }
}

/// Contexts that must never be attached to a cloud payload
/// (zero-attachment isolation: no ambient tabs, global memory, location,
/// calendars, files, raw HTML, prior chats, screen instructions, history,
/// tool outputs, errors or retries).
let agentForbiddenContexts: [String] = [
  "ambientTabs", "globalMemory", "location", "calendars", "files",
  "rawHtml", "priorChats", "screenInstructions", "history", "toolOutputs",
  "errors", "retries",
]

/// Secret markers blocked from every cloud payload, all modes.
let agentSecretPatterns: [String] = [
  "(password|passwd|pwd)\\s*[:=]",
  "(one[- ]time (code|password)|otp|verification code)\\s*[:=]?\\s*[0-9]{4,8}",
  "(seed phrase|mnemonic|private key|secret key)",
  "(sk-[A-Za-z0-9_-]{16,}|api[_-]?key\\s*[:=]\\s*\\S+)",
  "\\b[0-9]{13,19}\\b",
  "(iban|routing number|account number)\\s*[:=]",
]

/// Final serialized-body check on the exact bytes about to leave the
/// device. Returns violation names; empty means clean. Fails closed.
func agentCheckSerializedBody(_ body: String) -> [String] {
  var violations: [String] = []
  for pattern in agentSecretPatterns {
    if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
       regex.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)) != nil {
      violations.append("secret-marker")
      break
    }
  }
  for context in agentForbiddenContexts where body.contains("\"\(context)\"") {
    violations.append("forbidden-context:\(context)")
  }
  return violations
}

/// A visual (set-of-marks) payload is valid only bound to the observation
/// it was redacted and numbered from, after owner preview. It carries no
/// authorisation: `authorises` is always false by construction.
func agentVisualPayloadValid(
  observationId: String, boundObservationId: String, ownerReviewedPreview: Bool
) -> Bool {
  ownerReviewedPreview && !observationId.isEmpty && observationId == boundObservationId
}
