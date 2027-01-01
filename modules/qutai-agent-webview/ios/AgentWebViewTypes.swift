import Foundation
import WebKit

/// Closed, typed vocabulary of the dedicated agent web view (Checkpoint 2A).
///
/// React Native reaches this module only through the named functions in
/// `QutaiAgentWebViewModule`; there is deliberately no script-string API on
/// either side of the bridge. Every request JavaScript makes is decoded into
/// `AgentWebViewCommand` (or rejected), so Checkpoint 2B extends the agent by
/// adding a case here plus its handler — never by passing code across.
///
/// Swift is the authority for identity and validation. The TypeScript mirror
/// in `src/agent/agentWebViewContract.ts` exists so the same rules are unit
/// testable off-device; where the two disagree, this file wins.

/// Which `WKWebsiteDataStore` a session is born with. Chosen once at
/// `createSession`, immutable for the session's life: switching stores means
/// destroying the session and creating a new one, so cookies and site data
/// can never silently move between the ordinary and private worlds.
enum AgentWebViewDataStoreKind: String {
  /// `WKWebsiteDataStore.default()` — shares cookies/site data with the
  /// ordinary browsing tabs (the owner is signed in where they signed in).
  case `default`
  /// `WKWebsiteDataStore.nonPersistent()` — in-memory only, released with
  /// the session on `destroySession`.
  case nonPersistent
}

/// Why a session is paused. A paused session accepts no observation and no
/// navigation command except `resumeSession` (owner action) and
/// `destroySession`; late callbacks stamped with an older generation are
/// discarded.
enum AgentWebViewPauseReason: String {
  case ownerSuspended
  case appBackgrounded
  case deviceLocked
  case sceneDeactivated
  case tabHidden
  case layoutChanged
  case pageZoomChanged
  case orientationChanged
  case processTerminated
  case permissionRequested
}

/// Lifecycle signals React Native may report about the hosting tab. These
/// only ever pause/invalidate; visibility returning never resumes on its
/// own — resuming is an explicit owner action (`resumeSession`) followed by
/// a fresh observation.
enum AgentWebViewLifecycleSignal: String {
  case tabHidden
  case tabVisible
  case splitScreenResize
  case rotation
}

/// One typed action on one observed ref (Checkpoint 2B). The expected
/// role/name/form destination travel with the request so the runtime can
/// revalidate the exact node synchronously before acting; a mismatch is a
/// structured failure, never a substitution. There is no coordinate form.
struct AgentActRequest {
  enum Kind: String {
    case click
    case toggle
    case setValue
    case selectOption
    case submit
    case reveal
  }

  let observationId: String
  let refId: String
  let kind: Kind
  let text: String?
  let value: String?
  let expectedRole: String?
  let expectedName: String?
  let expectedFormDestination: String?
  /// Autosaving forms are gated before typing; only an owner/policy
  /// decision upstream may set this (Checkpoint 3 tier checks insert in
  /// the TypeScript executor before this command is ever built).
  let allowAutosave: Bool

  var payload: [String: Any] {
    var action: [String: Any] = ["kind": kind.rawValue]
    if let text = text { action["text"] = text }
    if let value = value { action["value"] = value }
    var expected: [String: Any] = [:]
    if let expectedRole = expectedRole { expected["role"] = expectedRole }
    if let expectedName = expectedName { expected["name"] = expectedName }
    if let expectedFormDestination = expectedFormDestination {
      expected["formDestination"] = expectedFormDestination
    }
    return [
      "op": "act",
      "observationId": observationId,
      "refId": refId,
      "action": action,
      "expected": expected,
      "allowAutosave": allowAutosave,
    ]
  }

  static func decode(_ value: Any?) -> AgentActRequest? {
    guard let dict = value as? [String: Any],
          let observationId = AgentWebViewDecode.id(dict["observationId"]),
          let refId = AgentWebViewDecode.id(dict["refId"]),
          let kind = Kind(rawValue: dict["kind"] as? String ?? "") else {
      return nil
    }
    let text = dict["text"] as? String
    let optionValue = dict["value"] as? String
    if let text = text, text.count > 10000 { return nil }
    if let optionValue = optionValue, optionValue.count > 1000 { return nil }
    if kind == .setValue && text == nil { return nil }
    if kind == .selectOption && optionValue == nil { return nil }
    return AgentActRequest(
      observationId: observationId,
      refId: refId,
      kind: kind,
      text: text,
      value: optionValue,
      expectedRole: dict["expectedRole"] as? String,
      expectedName: dict["expectedName"] as? String,
      expectedFormDestination: dict["expectedFormDestination"] as? String,
      allowAutosave: dict["allowAutosave"] as? Bool ?? false
    )
  }
}

/// LOCAL_ONLY extraction request: public table/list/article, read by the
/// bundled runtime on-device. No AI call is involved at any point.
struct AgentExtractRequest {
  enum Kind: String {
    case auto
    case table
    case list
    case article
  }

  let kind: Kind
  let sourceIndex: Int?
  let maxRows: Int

  var payload: [String: Any] {
    var payload: [String: Any] = ["op": "extract", "kind": kind.rawValue, "maxRows": maxRows]
    if let sourceIndex = sourceIndex { payload["sourceIndex"] = sourceIndex }
    return payload
  }

  static func decode(_ value: Any?) -> AgentExtractRequest? {
    guard let dict = value as? [String: Any],
          let kind = Kind(rawValue: dict["kind"] as? String ?? "auto") else {
      return nil
    }
    let maxRows = min(500, max(1, dict["maxRows"] as? Int ?? 500))
    return AgentExtractRequest(kind: kind, sourceIndex: dict["sourceIndex"] as? Int, maxRows: maxRows)
  }
}

/// A post-condition the verifier polls with a deadline. Generic mutation
/// or URL change alone is never proof for a consequential step; the check
/// names the evidence that counts.
struct AgentVerifyCheck {
  enum Kind: String {
    case hrefChangedFrom
    case hrefEquals
    case textPresent
    case emptyStatePresent
    case resultsPresent
    case refValueEquals
    case refVisible
    case refExpanded
    case refChecked
    case anyVisible
  }

  let kind: Kind
  let refId: String?
  let value: String?
  let text: String?
  let href: String?
  let role: String?
  let nameIncludes: String?
  let expanded: Bool
  let minCount: Int

  var payload: [String: Any] {
    var check: [String: Any] = ["kind": kind.rawValue, "expanded": expanded, "minCount": minCount]
    if let refId = refId { check["refId"] = refId }
    if let value = value { check["value"] = value }
    if let text = text { check["text"] = text }
    if let href = href { check["href"] = href }
    if let role = role { check["role"] = role }
    if let nameIncludes = nameIncludes { check["nameIncludes"] = nameIncludes }
    return ["op": "verify", "check": check]
  }

  static func decode(_ value: Any?) -> AgentVerifyCheck? {
    guard let dict = value as? [String: Any],
          let kind = Kind(rawValue: dict["kind"] as? String ?? "") else {
      return nil
    }
    return AgentVerifyCheck(
      kind: kind,
      refId: dict["refId"] as? String,
      value: dict["value"] as? String,
      text: dict["text"] as? String,
      href: dict["href"] as? String,
      role: dict["role"] as? String,
      nameIncludes: dict["nameIncludes"] as? String,
      expanded: dict["expanded"] as? Bool ?? false,
      minCount: min(1000, max(1, dict["minCount"] as? Int ?? 1))
    )
  }
}

/// Structured failure codes shared by Swift, the runtime and TypeScript.
/// Acting never substitutes a target and never falls back to coordinates;
/// these codes are how it says so.
enum AgentWebViewErrorCode {
  static let staleEpoch = "ERR_STALE_EPOCH"
  static let staleObservation = "ERR_STALE_OBSERVATION"
  static let nodeDetached = "ERR_NODE_DETACHED"
  static let occluded = "ERR_OCCLUDED"
  static let disabled = "ERR_DISABLED"
  static let opaqueSurface = "ERR_OPAQUE_SURFACE"
  static let unresolvedTarget = "ERR_UNRESOLVED_TARGET"
  static let autosaveGate = "ERR_AUTOSAVE_GATE"
  static let runtimeUnavailable = "ERR_RUNTIME_UNAVAILABLE"
}

/// The closed command set. Each case carries the identity it expects
/// (session, and for actions the observation) so stale commands are
/// rejected natively instead of acting on a new document.
enum AgentWebViewCommand {
  case createSession(taskId: String, tabId: String, dataStore: AgentWebViewDataStoreKind, initialUrl: String?)
  case destroySession(sessionId: String)
  case navigate(sessionId: String, url: String)
  case loadFixture(sessionId: String, fixtureId: String)
  case goBack(sessionId: String)
  case goForward(sessionId: String)
  case reload(sessionId: String)
  case stopLoading(sessionId: String)
  case suspendSession(sessionId: String, reason: AgentWebViewPauseReason)
  case resumeSession(sessionId: String)
  case requestObservation(sessionId: String)
  case invalidateObservation(sessionId: String, reason: String)
  case setPageZoom(sessionId: String, zoom: Double)
  case signalLifecycle(sessionId: String, signal: AgentWebViewLifecycleSignal)
  case getSessionState(sessionId: String)
  case actOnRef(sessionId: String, request: AgentActRequest)
  case extractPage(sessionId: String, request: AgentExtractRequest)
  case verifyPostCondition(sessionId: String, check: AgentVerifyCheck)
  case scrollPage(sessionId: String, deltaY: Double)
  case pressKey(sessionId: String, key: String)
}

/// A security origin as plain values. `WKFrameInfo` identity is never kept
/// as a persistent id — frames are replaced across navigations, so only the
/// origin triple is compared, at message time, against the committed page.
struct AgentWebViewOrigin: Equatable {
  let scheme: String
  let host: String
  let port: Int

  init?(url: URL?) {
    guard let url = url, let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          let host = url.host?.lowercased(), !host.isEmpty else {
      return nil
    }
    self.scheme = scheme
    self.host = host
    self.port = url.port ?? (scheme == "https" ? 443 : 80)
  }

  init(securityOrigin: WKSecurityOrigin) {
    self.scheme = securityOrigin.protocol.lowercased()
    self.host = securityOrigin.host.lowercased()
    if securityOrigin.port != 0 {
      self.port = securityOrigin.port
    } else {
      self.port = self.scheme == "https" ? 443 : 80
    }
  }

  var dictionary: [String: Any] {
    ["scheme": scheme, "host": host, "port": port]
  }
}

/// Everything that identifies one agent session and the exact document,
/// route, layout and generation an observation or reply belongs to. Any
/// mismatch makes the observation/reply stale and it is dropped.
struct AgentWebViewIdentity {
  let taskId: String
  let tabId: String
  let webViewInstanceId: String
  let sessionId: String
  /// Increments on every committed document (including history
  /// restoration and web-content process replacement).
  var documentEpoch: Int = 0
  /// Increments when the route changes without a new document (SPA
  /// history, redirects) as well as on commit.
  var routeRevision: Int = 0
  /// The live observation, if one has been minted for the current
  /// epoch/generation and not since invalidated.
  var observationId: String?
  /// Increments when the host bounds or page zoom change.
  var layoutRevision: Int = 0
  /// Increments on every invalidation (navigation, pause, layout, zoom,
  /// process death). Callbacks stamped with an older generation are late
  /// and discarded.
  var activeGeneration: Int = 0
  /// True between provisional navigation start and finish/failure.
  var isSuspendedForNavigation: Bool = false

  var dictionary: [String: Any] {
    [
      "taskId": taskId,
      "tabId": tabId,
      "webViewInstanceId": webViewInstanceId,
      "sessionId": sessionId,
      "documentEpoch": documentEpoch,
      "routeRevision": routeRevision,
      "observationId": observationId as Any,
      "layoutRevision": layoutRevision,
      "activeGeneration": activeGeneration,
      "isSuspendedForNavigation": isSuspendedForNavigation,
    ]
  }
}

/// Event kinds emitted to React Native as `onAgentWebViewEvent`. Every
/// payload carries the full identity dictionary plus `kind`; proposals
/// (`newWindowProposed`, `externalLinkProposed`, `downloadProposed`,
/// `permissionRequested`) are exactly that — the page asked, native did
/// not act, and only an owner decision in 2B may follow up. Deep links are
/// proposed, never authorized or opened by this module.
enum AgentWebViewEventKind: String {
  case sessionCreated
  case sessionDestroyed
  case stateChanged
  case navigationSuspended
  case documentCommitted
  case navigationFinished
  case navigationFailed
  case processTerminated = "PROCESS_TERMINATED"
  case newWindowProposed
  case externalLinkProposed
  case downloadProposed
  case permissionRequested
  case paused
  case resumed
  case observationInvalidated
  /// The runtime saw a relevant mutation (interactive nodes, expanded/
  /// hidden flips). Informational: it never invalidates by itself, and
  /// text-only churn (clocks) never produces it.
  case runtimeNotice
}

/// Bounded, defensive decoding helpers for bridge dictionaries. JavaScript
/// is trusted app code, but a malformed call must fail as a typed rejection,
/// never as a crash or a half-applied command.
enum AgentWebViewDecode {
  static let maxIdLength = 128
  static let maxUrlLength = 8192

  static func id(_ value: Any?) -> String? {
    guard let string = value as? String, !string.isEmpty, string.count <= maxIdLength else {
      return nil
    }
    return string
  }

  /// Only http(s) may ever load in the agent web view. Custom schemes,
  /// `file:`, `data:` and cleartext-to-app schemes are proposals for the
  /// owner, not navigations.
  static func webUrl(_ value: Any?) -> URL? {
    guard let string = value as? String, !string.isEmpty, string.count <= maxUrlLength,
          let url = URL(string: string),
          let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
          let host = url.host, !host.isEmpty else {
      return nil
    }
    return url
  }
}
