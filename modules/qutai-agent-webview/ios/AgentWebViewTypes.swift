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

/// The closed command set. 2B adds observation/action cases here; each new
/// case must carry the identity it expects (session, epoch, generation) so
/// stale commands are rejected natively instead of acting on a new document.
enum AgentWebViewCommand {
  case createSession(taskId: String, tabId: String, dataStore: AgentWebViewDataStoreKind, initialUrl: String?)
  case destroySession(sessionId: String)
  case navigate(sessionId: String, url: String)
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
