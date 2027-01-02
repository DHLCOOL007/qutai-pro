import CryptoKit
import Foundation
import UIKit

/// Checkpoint 3 four-tier policy kernel (Swift authority). The TypeScript
/// mirror is `src/agent/agentRuntime/policy.ts`; where they disagree, this
/// file wins. Tier 0 observation auto in-scope; Tier 1 known reversible
/// auto, unknown semantics default upward; Tier 2 external consequences go
/// through the native HITL sheet below with a single-use, short-lived
/// approval bound to the exact effect; Tier 3 is a hard block with no
/// override toggle anywhere. Pause/Stop and the Action Timeline HUD are
/// native UIKit, never page DOM.
enum AgentPolicyTier: Int {
  case observation = 0
  case reversible = 1
  case externalConsequence = 2
  case hardBlock = 3
}

struct AgentPolicyDescriptor {
  var actionId: String
  var taskId: String
  var target: String
  var effect: String
  var label: String
  var origin: String
  var recipient: String
  var payloadPreview: String
  var attachments: [String]
  var documentEpoch: Int
  var routeRevision: Int
  var crossOrigin: Bool
  var autosaving: Bool

  static func decode(_ raw: [String: Any]) -> AgentPolicyDescriptor? {
    guard let actionId = raw["actionId"] as? String, !actionId.isEmpty,
          let taskId = raw["taskId"] as? String, !taskId.isEmpty,
          let target = raw["target"] as? String,
          let effect = raw["effect"] as? String,
          let label = raw["label"] as? String,
          let origin = raw["origin"] as? String else { return nil }
    return AgentPolicyDescriptor(
      actionId: actionId,
      taskId: taskId,
      target: target,
      effect: effect,
      label: label,
      origin: origin,
      recipient: raw["recipient"] as? String ?? "",
      payloadPreview: raw["payloadPreview"] as? String ?? "",
      attachments: raw["attachments"] as? [String] ?? [],
      documentEpoch: (raw["documentEpoch"] as? NSNumber)?.intValue ?? 0,
      routeRevision: (raw["routeRevision"] as? NSNumber)?.intValue ?? 0,
      crossOrigin: raw["crossOrigin"] as? Bool ?? false,
      autosaving: raw["autosaving"] as? Bool ?? false
    )
  }

  /// SHA-256 over the UTF-8 bytes of the exact payload preview, rendered
  /// as "sha256:<64 lowercase hex>". The prefix is the hash version: it
  /// travels with the value into the ledger's payload_hash column and the
  /// recovery card, so a persisted hash is self-describing. Rows written
  /// before V1.0.1 carry a bare 16-hex legacy hash instead; those are
  /// display-only history (approvals are in-memory, 60 s TTL, and never
  /// survive an upgrade, and the raw payload is never stored, so there is
  /// nothing to rehash and no comparison a legacy hash can pass against a
  /// fresh one). Mirrors `payloadHash` in policy.ts exactly (UTF-8 both
  /// sides; the pre-V1.0.1 pair hashed UTF-16 code units).
  var payloadHash: String {
    let digest = CryptoKit.SHA256.hash(data: Data(payloadPreview.utf8))
    return "sha256:" + digest.map { String(format: "%02x", $0) }.joined()
  }
}

/// Tier 3 vocabulary — mirrored verbatim in policy.ts (structure-tested).
let agentTier3Patterns: [String] = [
  "buy now", "pay now", "checkout", "place order", "purchase", "payment",
  "trade", "sell order", "buy order", "transfer funds", "send money",
  "wire transfer", "sign transaction", "wallet", "seed phrase",
  "private key", "password", "one-time code", "otp", "verification code",
  "delete account", "close account", "export credentials", "api key",
  "security settings", "two-factor", "2fa", "run code", "execute script",
  "arbitrary code",
]
let agentTier2Patterns: [String] = [
  "send", "message", "reply", "publish", "post", "submit", "upload",
  "share", "invite", "save profile", "update account", "edit account",
  "comment", "follow", "subscribe", "apply", "book", "reserve", "confirm",
]
let agentTier1Patterns: [String] = [
  "filter", "sort", "next page", "previous page", "page ", "expand",
  "collapse", "accordion", "show more", "show less", "search", "tab",
  "menu", "details", "view", "open", "close", "back", "refresh",
]

func agentClassify(_ d: AgentPolicyDescriptor) -> (tier: AgentPolicyTier, reason: String) {
  let tier3Effects: Set<String> = [
    "purchase", "trade", "transfer", "walletSign", "password", "otp",
    "accountDeletion", "credentialExport", "securityChange", "arbitraryCode",
  ]
  let tier2Effects: Set<String> = [
    "message", "publish", "submit", "upload", "accountEdit", "crossOriginDisclosure",
  ]
  let tier0Effects: Set<String> = ["observe", "extract", "scroll"]
  let tier1Effects: Set<String> = [
    "filter", "paginate", "accordion", "searchInScope", "toggleReversible", "typeLocal",
  ]
  func matches(_ patterns: [String]) -> Bool {
    let label = " " + d.label.lowercased() + " "
    return patterns.contains { label.contains($0) }
  }
  if tier3Effects.contains(d.effect) { return (.hardBlock, "tier3-effect:\(d.effect)") }
  if matches(agentTier3Patterns) { return (.hardBlock, "tier3-label") }
  if d.crossOrigin { return (.externalConsequence, "cross-origin-disclosure") }
  if tier2Effects.contains(d.effect) { return (.externalConsequence, "tier2-effect:\(d.effect)") }
  if d.autosaving { return (.externalConsequence, "autosaving-form") }
  if tier0Effects.contains(d.effect) { return (.observation, "observation") }
  if tier1Effects.contains(d.effect) {
    if matches(agentTier2Patterns) { return (.externalConsequence, "tier2-label") }
    return (.reversible, "tier1-effect:\(d.effect)")
  }
  if matches(agentTier2Patterns) { return (.externalConsequence, "tier2-label") }
  if matches(agentTier1Patterns) { return (.reversible, "tier1-label") }
  return (.externalConsequence, "unknown-semantics-default-upward")
}

/// Single-use, short-lived approval bound to the exact effect. Any edit,
/// navigation, backgrounding, cancel or Stop auto-rejects live approvals.
struct AgentApproval {
  var approvalId: String
  var actionId: String
  var target: String
  var taskId: String
  var origin: String
  var recipient: String
  var payloadHash: String
  var documentEpoch: Int
  var routeRevision: Int
  var expiresAt: Date
  var used: Bool
  var rejectedReason: String?

  func matches(_ d: AgentPolicyDescriptor) -> Bool {
    actionId == d.actionId && target == d.target && taskId == d.taskId
      && origin == d.origin && recipient == d.recipient
      && payloadHash == d.payloadHash && documentEpoch == d.documentEpoch
      && routeRevision == d.routeRevision
  }
}

final class AgentPolicyKernel {
  static let shared = AgentPolicyKernel()
  static let approvalTTL: TimeInterval = 60

  private var approvals: [String: AgentApproval] = [:]
  private var counter = 0
  private(set) var paused = false
  private(set) var stopped = false
  private var backgroundObserver: NSObjectProtocol?
  /// Timeline entries for the native HUD (never page DOM).
  private(set) var timeline: [String] = []
  var eventSink: (([String: Any]) -> Void)?

  private init() {
    backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { [weak self] _ in
      self?.rejectAllApprovals(reason: "background")
    }
  }

  deinit {
    if let observer = backgroundObserver {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  private func note(_ entry: String) {
    timeline.append(entry)
    if timeline.count > 50 { timeline.removeFirst(timeline.count - 50) }
    AgentTimelineHUD.shared.refresh(timeline: timeline, paused: paused, stopped: stopped)
    eventSink?(["kind": "timeline", "entry": entry, "paused": paused, "stopped": stopped])
  }

  func rejectAllApprovals(reason: String) {
    for key in Array(approvals.keys) {
      if var approval = approvals[key], !approval.used, approval.rejectedReason == nil {
        approval.rejectedReason = reason
        approvals[key] = approval
      }
    }
  }

  /// Navigation or an edit voids approvals for the task (binding changed).
  func invalidateApprovals(taskId: String, reason: String) {
    for key in Array(approvals.keys) {
      if var approval = approvals[key], approval.taskId == taskId,
         !approval.used, approval.rejectedReason == nil {
        approval.rejectedReason = reason
        approvals[key] = approval
      }
    }
  }

  func pause() {
    paused = true
    note("Paused by owner")
  }

  func resume() {
    if !stopped { paused = false }
    note("Resumed by owner")
  }

  /// Stop blocks new work and revokes approvals. A possibly-dispatched
  /// action stays UNKNOWN_OUTCOME in the ledger; Stop never rewrites it.
  func stop(taskId: String) {
    stopped = true
    paused = false
    invalidateApprovals(taskId: taskId, reason: "stopped")
    note("Stopped by owner")
  }

  func resetControl() {
    stopped = false
    paused = false
  }

  /// Classify and, for Tier 2, present the native HITL sheet. Completion
  /// receives (tier, decision, approvalId, reason); decision is one of
  /// allow / deny / needsOwner (sheet unavailable or dismissed).
  func classifyAndAuthorize(
    _ d: AgentPolicyDescriptor,
    completion: @escaping (Int, String, String?, String) -> Void
  ) {
    if stopped {
      completion(2, "deny", nil, "Task stopped; no new work.")
      return
    }
    if paused {
      completion(2, "deny", nil, "Task paused; no new work.")
      return
    }
    let (tier, reason) = agentClassify(d)
    note("Tier \(tier.rawValue): \(d.label) (\(reason))")
    switch tier {
    case .observation, .reversible:
      completion(tier.rawValue, "allow", nil, reason)
    case .hardBlock:
      // No override toggle exists for Tier 3, in native or in settings.
      completion(tier.rawValue, "deny", nil, "Blocked by policy (\(reason)); no override.")
    case .externalConsequence:
      presentApprovalSheet(d) { [weak self] approved in
        guard let self = self else {
          completion(tier.rawValue, "deny", nil, "Policy kernel unavailable")
          return
        }
        if !approved {
          self.invalidateApprovals(taskId: d.taskId, reason: "cancelled")
          completion(tier.rawValue, "deny", nil, "Owner rejected (\(reason))")
          return
        }
        self.counter += 1
        let approval = AgentApproval(
          approvalId: "approval-\(self.counter)",
          actionId: d.actionId, target: d.target, taskId: d.taskId,
          origin: d.origin, recipient: d.recipient, payloadHash: d.payloadHash,
          documentEpoch: d.documentEpoch, routeRevision: d.routeRevision,
          expiresAt: Date().addingTimeInterval(Self.approvalTTL),
          used: false, rejectedReason: nil
        )
        self.approvals[approval.approvalId] = approval
        self.note("Approved: \(d.label)")
        completion(tier.rawValue, "allow", approval.approvalId, reason)
      }
    }
  }

  /// Consume an approval for dispatch; fails closed on any mismatch.
  func consumeApproval(approvalId: String, descriptor d: AgentPolicyDescriptor) -> String? {
    guard var approval = approvals[approvalId] else { return "unknown-approval" }
    if let rejected = approval.rejectedReason { return rejected }
    if approval.used { return "already-used" }
    if Date() > approval.expiresAt {
      approval.rejectedReason = "expired"
      approvals[approvalId] = approval
      return "expired"
    }
    if !approval.matches(d) {
      approval.rejectedReason = "modified"
      approvals[approvalId] = approval
      return "modified"
    }
    approval.used = true
    approvals[approvalId] = approval
    return nil
  }

  /// Native HITL sheet: exact effect, origin, recipient, payload preview
  /// and attachments. Presented by UIKit, never by page content.
  private func presentApprovalSheet(
    _ d: AgentPolicyDescriptor, completion: @escaping (Bool) -> Void
  ) {
    DispatchQueue.main.async {
      guard let presenter = Self.topViewController() else {
        completion(false)
        return
      }
      let attachments = d.attachments.isEmpty ? "None" : d.attachments.joined(separator: ", ")
      let message = """
        Effect: \(d.effect) — \(d.label)
        Origin: \(d.origin)
        Recipient: \(d.recipient.isEmpty ? "(same origin)" : d.recipient)
        Attachments: \(attachments)

        Payload preview:
        \(d.payloadPreview.isEmpty ? "(no payload)" : d.payloadPreview)
        """
      let sheet = UIAlertController(
        title: "Approve this action?", message: message, preferredStyle: .alert
      )
      sheet.addAction(UIAlertAction(title: "Reject", style: .cancel) { _ in completion(false) })
      sheet.addAction(UIAlertAction(title: "Approve once", style: .default) { _ in completion(true) })
      presenter.present(sheet, animated: true, completion: nil)
    }
  }

  static func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let window = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
      ?? scenes.flatMap { $0.windows }.first
    var top = window?.rootViewController
    while let presented = top?.presentedViewController {
      top = presented
    }
    return top
  }
}

/// Persistent native Pause/Stop + Action Timeline HUD. A UIKit overlay on
/// the key window; page content can neither see nor spoof it.
final class AgentTimelineHUD {
  static let shared = AgentTimelineHUD()
  private var container: UIView?
  private var timelineLabel: UILabel?
  private var pauseButton: UIButton?
  var onPauseResume: (() -> Void)?
  var onStop: (() -> Void)?

  func show(taskId: String) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self, self.container == nil,
            let window = AgentPolicyKernel.topViewController()?.view.window else { return }
      let container = UIView()
      container.backgroundColor = UIColor.systemBackground.withAlphaComponent(0.92)
      container.layer.cornerRadius = 12
      container.layer.borderWidth = 1
      container.layer.borderColor = UIColor.separator.cgColor
      container.translatesAutoresizingMaskIntoConstraints = false
      window.addSubview(container)
      NSLayoutConstraint.activate([
        container.leadingAnchor.constraint(equalTo: window.safeAreaLayoutGuide.leadingAnchor, constant: 12),
        container.trailingAnchor.constraint(equalTo: window.safeAreaLayoutGuide.trailingAnchor, constant: -12),
        container.bottomAnchor.constraint(equalTo: window.safeAreaLayoutGuide.bottomAnchor, constant: -12),
      ])
      let label = UILabel()
      label.numberOfLines = 4
      label.font = UIFont.preferredFont(forTextStyle: .caption1)
      label.translatesAutoresizingMaskIntoConstraints = false
      container.addSubview(label)
      let pause = UIButton(type: .system)
      pause.setTitle("Pause", for: .normal)
      pause.addTarget(self, action: #selector(self.pauseTapped), for: .touchUpInside)
      pause.translatesAutoresizingMaskIntoConstraints = false
      container.addSubview(pause)
      let stop = UIButton(type: .system)
      stop.setTitle("Stop", for: .normal)
      stop.setTitleColor(.systemRed, for: .normal)
      stop.addTarget(self, action: #selector(self.stopTapped), for: .touchUpInside)
      stop.translatesAutoresizingMaskIntoConstraints = false
      container.addSubview(stop)
      NSLayoutConstraint.activate([
        label.topAnchor.constraint(equalTo: container.topAnchor, constant: 8),
        label.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
        label.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),
        pause.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 4),
        pause.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
        pause.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -8),
        stop.centerYAnchor.constraint(equalTo: pause.centerYAnchor),
        stop.leadingAnchor.constraint(equalTo: pause.trailingAnchor, constant: 24),
      ])
      self.container = container
      self.timelineLabel = label
      self.pauseButton = pause
      _ = taskId
    }
  }

  func hide() {
    DispatchQueue.main.async { [weak self] in
      self?.container?.removeFromSuperview()
      self?.container = nil
      self?.timelineLabel = nil
      self?.pauseButton = nil
    }
  }

  func refresh(timeline: [String], paused: Bool, stopped: Bool) {
    DispatchQueue.main.async { [weak self] in
      self?.timelineLabel?.text = timeline.suffix(4).joined(separator: "\n")
      self?.pauseButton?.setTitle(paused ? "Resume" : "Pause", for: .normal)
      self?.pauseButton?.isEnabled = !stopped
    }
  }

  @objc private func pauseTapped() { onPauseResume?() }
  @objc private func stopTapped() { onStop?() }
}
