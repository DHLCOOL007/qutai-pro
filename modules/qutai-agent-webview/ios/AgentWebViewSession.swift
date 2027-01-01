import Foundation
import UIKit
import WebKit

/// One agent session: a dedicated `QutaiAgentWebView`, its identity, and
/// every delegate/observer that keeps that identity honest.
///
/// Confinement: all session state is touched only on the main queue. Module
/// functions run on `.main`, WebKit delegate callbacks arrive on main, and
/// notification/KVO observers are registered for main. No locks, by design.
///
/// Checkpoint 2B installs the bundled runtime (`AgentRuntime`) as a user
/// script in the agent world only and dispatches typed payloads to it.
/// React Native still has no way to ask for code evaluation (see
/// `AgentWebViewCommand`); the runtime source never leaves Swift.
final class AgentWebViewSession: NSObject {
  /// The one script-message name, registered exclusively in the named
  /// agent content world — never in the page world, so page scripts cannot
  /// see or call it.
  static let bridgeName = "qutaiAgentBridge"
  static let agentWorldName = "com.dhl.qutai.agent"

  private(set) var identity: AgentWebViewIdentity
  let dataStoreKind: AgentWebViewDataStoreKind
  private(set) var pauseReason: AgentWebViewPauseReason?
  private(set) var isDestroyed = false

  /// Set by the store; receives every event payload for this session.
  var eventSink: (([String: Any]) -> Void)?
  /// Set by the hosting view; same payloads as `eventSink`. RN subscribes
  /// to exactly one of the two channels.
  var hostEventSink: (([String: Any]) -> Void)?
  /// Set by the hosting view so `destroySession` can detach deterministically.
  var onDestroy: (() -> Void)?

  private var webView: QutaiAgentWebView?
  private var dataStore: WKWebsiteDataStore?
  private var agentWorld: WKContentWorld?
  private var committedOrigin: AgentWebViewOrigin?
  private var lastCommittedUrl: String?
  private var lastRouteUrl: String?
  /// Bundled fixture currently loaded (Checkpoint 4 QA), if any. Owner
  /// resume after process death reloads the fixture, never the network.
  private var lastFixtureId: String?
  private var droppedBridgeMessages = 0
  private var processTerminated = false
  private(set) var runtimeInstalled = false
  private var programmaticZoom = false
  private var lastHostSize: CGSize = .zero
  private var hasLaidOut = false

  /// In-flight native work stamped with the generation that started it
  /// (2B's runtime calls register here). Any invalidation cancels the
  /// whole registry, so a late callback finds its id gone and is dropped.
  private var inFlight: [String: Int] = [:]

  private var observations: [NSKeyValueObservation] = []
  private var notificationTokens: [NSObjectProtocol] = []

  init(taskId: String, tabId: String, dataStoreKind: AgentWebViewDataStoreKind) {
    self.identity = AgentWebViewIdentity(
      taskId: taskId,
      tabId: tabId,
      webViewInstanceId: UUID().uuidString,
      sessionId: UUID().uuidString
    )
    self.dataStoreKind = dataStoreKind
    super.init()
  }

  // MARK: - Lifecycle

  func start(initialUrl: URL?) {
    let store: WKWebsiteDataStore = dataStoreKind == .default ? .default() : .nonPersistent()
    dataStore = store

    let world = WKContentWorld.world(name: Self.agentWorldName)
    agentWorld = world

    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = store
    configuration.userContentController = WKUserContentController()
    configuration.allowsInlineMediaPlayback = true
    configuration.mediaTypesRequiringUserActionForPlayback = .all
    configuration.defaultWebpagePreferences.allowsContentJavaScript = true
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    configuration.upgradeKnownHostsToHTTPS = true

    // The single bridge registration, in the agent world only. The content
    // controller retains this handler; `destroy()` removes it, which is
    // what breaks the retain cycle and releases the web view.
    configuration.userContentController.addScriptMessageHandler(
      self, contentWorld: world, name: Self.bridgeName
    )
    // The bundled runtime, main frame, agent world only. If the resource
    // is missing from the build, observation/action commands report
    // ERR_RUNTIME_UNAVAILABLE instead of failing silently.
    runtimeInstalled = AgentRuntime.install(
      into: configuration.userContentController, world: world
    )

    let view = QutaiAgentWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = self
    view.uiDelegate = self
    view.allowsBackForwardNavigationGestures = false
    view.allowsLinkPreview = false
    webView = view

    observe(view)
    observeAppLifecycle()

    emit(.sessionCreated)
    if let initialUrl = initialUrl {
      view.load(URLRequest(url: initialUrl))
    }
  }

  /// Deterministic teardown: bridge handler removed, loading stopped,
  /// delegates/KVO/observers detached, in-flight work cancelled, private
  /// references cleared, web view and (non-persistent) store released.
  /// The default store is the shared system store: releasing our reference
  /// must not wipe it, or ordinary browsing would lose its cookies.
  func destroy() {
    guard !isDestroyed else { return }
    isDestroyed = true
    identity.observationId = nil
    identity.activeGeneration += 1
    inFlight.removeAll()
    emit(.sessionDestroyed)
    onDestroy?()
    onDestroy = nil
    eventSink = nil
    hostEventSink = nil

    if let view = webView {
      view.stopLoading()
      view.navigationDelegate = nil
      view.uiDelegate = nil
      if let world = agentWorld {
        view.configuration.userContentController.removeScriptMessageHandler(
          forName: Self.bridgeName, contentWorld: world
        )
      }
      view.configuration.userContentController.removeAllUserScripts()
      view.removeFromSuperview()
    }
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    notificationTokens.forEach { NotificationCenter.default.removeObserver($0) }
    notificationTokens.removeAll()
    UIDevice.current.endGeneratingDeviceOrientationNotifications()

    committedOrigin = nil
    lastCommittedUrl = nil
    lastRouteUrl = nil
    lastFixtureId = nil
    agentWorld = nil
    webView = nil
    dataStore = nil
  }

  // MARK: - Hosting

  func attach(to host: UIView) {
    guard let view = webView, !isDestroyed else { return }
    if view.superview !== host {
      view.removeFromSuperview()
      view.frame = host.bounds
      view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      host.addSubview(view)
    }
  }

  func detach(from host: UIView) {
    if webView?.superview === host {
      webView?.removeFromSuperview()
    }
  }

  /// Host bounds changed (split-screen, rotation, window resize). The
  /// first layout only records the size; later real changes stale every
  /// capture, so the session pauses until the owner resumes it and a
  /// fresh observation is minted.
  func noteHostLayout(size: CGSize) {
    guard !isDestroyed, size.width > 0, size.height > 0 else { return }
    defer { lastHostSize = size }
    guard hasLaidOut else {
      hasLaidOut = true
      return
    }
    if abs(size.width - lastHostSize.width) > 1 || abs(size.height - lastHostSize.height) > 1 {
      identity.layoutRevision += 1
      pause(.layoutChanged)
    }
  }

  // MARK: - State

  var needsObservation: Bool {
    !isDestroyed && pauseReason == nil && !identity.isSuspendedForNavigation
      && identity.observationId == nil && committedOrigin != nil
  }

  func stateDictionary() -> [String: Any] {
    var state = identity.dictionary
    state["dataStore"] = dataStoreKind.rawValue
    state["lifecycle"] = isDestroyed ? "destroyed" : (pauseReason != nil ? "paused" : "active")
    state["pauseReason"] = pauseReason?.rawValue as Any
    state["needsObservation"] = needsObservation
    state["url"] = webView?.url?.absoluteString as Any
    state["title"] = webView?.title as Any
    state["isLoading"] = webView?.isLoading ?? false
    state["canGoBack"] = webView?.canGoBack ?? false
    state["canGoForward"] = webView?.canGoForward ?? false
    state["origin"] = committedOrigin?.dictionary as Any
    state["droppedBridgeMessages"] = droppedBridgeMessages
    return state
  }

  private func emit(_ kind: AgentWebViewEventKind, extra: [String: Any] = [:]) {
    var payload = stateDictionary()
    payload["kind"] = kind.rawValue
    for (key, value) in extra { payload[key] = value }
    eventSink?(payload)
    hostEventSink?(payload)
  }

  // MARK: - Invalidation, pause, resume

  /// Every stale-making transition funnels through here: generation moves,
  /// the live observation dies, in-flight work is cancelled.
  private func invalidate() {
    let hadObservation = identity.observationId != nil
    identity.activeGeneration += 1
    identity.observationId = nil
    inFlight.removeAll()
    if hadObservation {
      emit(.observationInvalidated)
    }
  }

  func pause(_ reason: AgentWebViewPauseReason) {
    guard !isDestroyed else { return }
    if pauseReason == nil {
      invalidate()
    }
    // Process death outranks softer reasons; otherwise the first reason
    // stands so a layout+orientation pair reports one stable cause.
    if pauseReason == nil || reason == .processTerminated {
      pauseReason = reason
    }
    emit(.paused, extra: ["pauseReason": pauseReason?.rawValue as Any])
  }

  /// Owner resume. Clears the pause and nothing else: no observation is
  /// carried over, so 2B must mint a fresh one before acting. After
  /// process termination this reloads the last committed URL — that is
  /// the owner's explicit action, never an automatic resubmission.
  func resume() {
    guard !isDestroyed else { return }
    let wasTerminated = processTerminated
    processTerminated = false
    pauseReason = nil
    identity.observationId = nil
    emit(.resumed)
    if wasTerminated {
      if let fixtureId = lastFixtureId {
        loadFixture(fixtureId: fixtureId)
      } else if let last = lastCommittedUrl, let url = URL(string: last) {
        webView?.load(URLRequest(url: url))
      }
    }
  }

  func signalLifecycle(_ signal: AgentWebViewLifecycleSignal) {
    switch signal {
    case .tabHidden:
      pause(.tabHidden)
    case .tabVisible:
      // Visibility alone never resumes; report state so RN can ask the owner.
      emit(.stateChanged)
    case .splitScreenResize:
      identity.layoutRevision += 1
      pause(.layoutChanged)
    case .rotation:
      identity.layoutRevision += 1
      pause(.orientationChanged)
    }
  }

  // MARK: - Commands (called by the store after decoding)

  var isPaused: Bool { pauseReason != nil }

  func navigate(to url: URL) {
    lastFixtureId = nil
    webView?.load(URLRequest(url: url))
  }

  /// Load a bundled Core 25 fixture by allowlisted id (Checkpoint 4).
  /// Returns false for an unknown id or missing resource; the caller
  /// reports ERR_FIXTURE_UNAVAILABLE. No markup or URL comes from JS.
  @discardableResult
  func loadFixture(fixtureId: String) -> Bool {
    guard let html = AgentFixtures.html(fixtureId: fixtureId),
          let baseUrl = AgentFixtures.baseUrl(fixtureId: fixtureId) else {
      return false
    }
    lastFixtureId = fixtureId
    webView?.loadHTMLString(html, baseURL: baseUrl)
    return true
  }

  func goBack() { webView?.goBack() }
  func goForward() { webView?.goForward() }
  func reload() { webView?.reload() }
  func stopLoading() { webView?.stopLoading() }

  func setPageZoom(_ zoom: Double) {
    guard let view = webView else { return }
    programmaticZoom = true
    identity.layoutRevision += 1
    invalidate()
    view.pageZoom = CGFloat(min(max(zoom, 0.25), 5.0))
    emit(.stateChanged)
  }

  /// Identity stamp sent with every runtime payload, so the runtime can
  /// expire refs on epoch/route change and reject stale commands itself.
  private var runtimeIdentity: [String: Any] {
    [
      "sessionId": identity.sessionId,
      "documentEpoch": identity.documentEpoch,
      "routeRevision": identity.routeRevision,
      "activeGeneration": identity.activeGeneration,
    ]
  }

  /// Level A observation from the bundled runtime: mints a fresh
  /// observation id (prior refs expire), dispatches `observe`, and merges
  /// the runtime snapshot with native state. If the generation moved
  /// while the dispatch was in flight, the snapshot is stale and the
  /// caller gets ERR_STALE_OBSERVATION instead of a tree for a document
  /// that no longer exists.
  func requestObservation(completion: @escaping ([String: Any]?, String?) -> Void) {
    guard needsObservation || identity.observationId != nil else {
      completion(nil, "ERR_NOT_OBSERVABLE")
      return
    }
    guard let view = webView, let world = agentWorld else {
      completion(nil, AgentWebViewErrorCode.runtimeUnavailable)
      return
    }
    let observationId = UUID().uuidString
    identity.observationId = observationId
    let generation = beginInFlight(id: observationId)
    let epoch = identity.documentEpoch
    var payload: [String: Any] = [
      "op": "observe",
      "observationId": observationId,
      "maxRefs": 250,
    ]
    payload["identity"] = runtimeIdentity
    AgentRuntime.dispatch(payload: payload, in: view, world: world) { [weak self] result, errorCode in
      guard let self = self else {
        completion(nil, AgentWebViewErrorCode.staleObservation)
        return
      }
      self.endInFlight(id: observationId)
      guard generation == self.identity.activeGeneration && epoch == self.identity.documentEpoch,
            self.identity.observationId == observationId else {
        completion(nil, AgentWebViewErrorCode.staleObservation)
        return
      }
      guard let result = result, result["ok"] as? Bool == true else {
        self.identity.observationId = nil
        completion(nil, errorCode ?? AgentWebViewErrorCode.runtimeUnavailable)
        return
      }
      var observation = self.stateDictionary()
      for (key, value) in result { observation[key] = value }
      observation["kind"] = "levelA"
      observation["capturedAt"] = result["capturedAt"] as? String
        ?? ISO8601DateFormatter().string(from: Date())
      completion(observation, nil)
    }
  }

  /// One atomic act on one observed ref. Native checks (paused handled by
  /// the store, observation currency, navigation suspension) run first;
  /// the runtime then revalidates the exact node synchronously before
  /// acting. The structured result resolves either way — failure codes
  /// are data for the executor/recovery roles, not exceptions.
  func actOnRef(
    _ request: AgentActRequest,
    completion: @escaping ([String: Any]) -> Void
  ) {
    func fail(_ code: String, _ detail: String) {
      var result = stateDictionary()
      result["ok"] = false
      result["code"] = code
      result["detail"] = detail
      completion(result)
    }
    guard identity.observationId == request.observationId else {
      fail(AgentWebViewErrorCode.staleObservation, "observation is no longer current")
      return
    }
    guard !identity.isSuspendedForNavigation else {
      fail(AgentWebViewErrorCode.staleEpoch, "navigation in progress")
      return
    }
    guard let view = webView, let world = agentWorld else {
      fail(AgentWebViewErrorCode.runtimeUnavailable, "no web view")
      return
    }
    let flightId = UUID().uuidString
    let generation = beginInFlight(id: flightId)
    var payload = request.payload
    payload["identity"] = runtimeIdentity
    AgentRuntime.dispatch(payload: payload, in: view, world: world) { [weak self] result, errorCode in
      guard let self = self else { return }
      self.endInFlight(id: flightId)
      var merged = self.stateDictionary()
      if generation != self.identity.activeGeneration, result?["ok"] as? Bool == true {
        // The step ran but the world moved under it (e.g. it navigated):
        // report the act plus the new identity; post-condition
        // verification decides what it proved.
        merged["generationChanged"] = true
      }
      if let result = result {
        for (key, value) in result { merged[key] = value }
      } else {
        merged["ok"] = false
        merged["code"] = errorCode ?? AgentWebViewErrorCode.runtimeUnavailable
        merged["detail"] = "runtime dispatch failed"
      }
      completion(merged)
    }
  }

  /// LOCAL_ONLY extraction and post-condition checks share the dispatch
  /// shape: typed payload in, structured result merged with state out.
  func runtimeCommand(
    payload: [String: Any],
    completion: @escaping ([String: Any]) -> Void
  ) {
    guard committedOrigin != nil, let view = webView, let world = agentWorld else {
      var result = stateDictionary()
      result["ok"] = false
      result["code"] = AgentWebViewErrorCode.runtimeUnavailable
      result["detail"] = "no committed document"
      completion(result)
      return
    }
    let flightId = UUID().uuidString
    _ = beginInFlight(id: flightId)
    var stamped = payload
    stamped["identity"] = runtimeIdentity
    AgentRuntime.dispatch(payload: stamped, in: view, world: world) { [weak self] result, errorCode in
      guard let self = self else { return }
      self.endInFlight(id: flightId)
      var merged = self.stateDictionary()
      if let result = result {
        for (key, value) in result { merged[key] = value }
      } else {
        merged["ok"] = false
        merged["code"] = errorCode ?? AgentWebViewErrorCode.runtimeUnavailable
        merged["detail"] = "runtime dispatch failed"
      }
      completion(merged)
    }
  }

  func invalidateObservation() {
    invalidate()
    emit(.stateChanged)
  }

  // MARK: - In-flight registry (2B runtime calls)

  func beginInFlight(id: String) -> Int {
    inFlight[id] = identity.activeGeneration
    return identity.activeGeneration
  }

  func isInFlightCurrent(id: String, generation: Int) -> Bool {
    !isDestroyed && inFlight[id] == generation && generation == identity.activeGeneration
  }

  func endInFlight(id: String) {
    inFlight.removeValue(forKey: id)
  }

  // MARK: - Observers

  private func observe(_ view: QutaiAgentWebView) {
    observations.append(view.observe(\.url, options: [.new]) { [weak self] view, _ in
      guard let self = self, !self.isDestroyed, !self.identity.isSuspendedForNavigation,
            let url = view.url, url.absoluteString != self.lastRouteUrl,
            self.committedOrigin != nil else { return }
      // Route changed without a new document (SPA history): prior
      // observation and refs describe a route that no longer exists.
      self.identity.routeRevision += 1
      self.lastRouteUrl = url.absoluteString
      self.lastCommittedUrl = url.absoluteString
      self.committedOrigin = AgentWebViewOrigin(url: url)
      self.invalidate()
      self.emit(.stateChanged)
    })
    observations.append(view.observe(\.title, options: [.new]) { [weak self] _, _ in
      guard let self = self, !self.isDestroyed else { return }
      self.emit(.stateChanged)
    })
    observations.append(view.observe(\.pageZoom, options: [.new]) { [weak self] _, _ in
      guard let self = self, !self.isDestroyed else { return }
      if self.programmaticZoom {
        self.programmaticZoom = false
        return
      }
      self.identity.layoutRevision += 1
      self.pause(.pageZoomChanged)
    })
  }

  private func observeAppLifecycle() {
    let center = NotificationCenter.default
    func on(_ name: Notification.Name, _ body: @escaping (AgentWebViewSession) -> Void) {
      let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        if let self = self, !self.isDestroyed { body(self) }
      }
      notificationTokens.append(token)
    }
    // Losing active (control centre, permission prompt, app switcher):
    // captures go stale, but only a real background/lock pauses.
    on(UIApplication.willResignActiveNotification) { $0.invalidate() }
    on(UIApplication.didEnterBackgroundNotification) { $0.pause(.appBackgrounded) }
    on(UIApplication.protectedDataWillBecomeUnavailableNotification) { $0.pause(.deviceLocked) }
    on(UIScene.willDeactivateNotification) { $0.pause(.sceneDeactivated) }
    UIDevice.current.beginGeneratingDeviceOrientationNotifications()
    on(UIDevice.orientationDidChangeNotification) { session in
      let orientation = UIDevice.current.orientation
      guard orientation == .portrait || orientation == .landscapeLeft
        || orientation == .landscapeRight || orientation == .portraitUpsideDown else { return }
      session.identity.layoutRevision += 1
      session.pause(.orientationChanged)
    }
  }
}

// MARK: - Bridge (agent world only)

extension AgentWebViewSession: WKScriptMessageHandlerWithReply {
  /// Every reply is validated before it is believed: the message must come
  /// from this session's active web view, from the named agent world, from
  /// the main frame, and from the committed security origin, and its body
  /// must name this session at the current epoch and generation.
  /// `WKFrameInfo` identity is never stored as a persistent id.
  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage,
    replyHandler: @escaping (Any?, String?) -> Void
  ) {
    func reject(_ code: String) {
      droppedBridgeMessages += 1
      replyHandler(["ok": false, "code": code], nil)
    }
    guard !isDestroyed, let view = webView, message.webView === view else {
      reject("ERR_BRIDGE_WEBVIEW")
      return
    }
    guard let world = agentWorld, message.world === world else {
      reject("ERR_BRIDGE_WORLD")
      return
    }
    guard message.frameInfo.isMainFrame else {
      reject("ERR_BRIDGE_FRAME")
      return
    }
    guard let committed = committedOrigin,
          AgentWebViewOrigin(securityOrigin: message.frameInfo.securityOrigin) == committed else {
      reject("ERR_BRIDGE_ORIGIN")
      return
    }
    guard let body = message.body as? [String: Any],
          body["sessionId"] as? String == identity.sessionId,
          body["documentEpoch"] as? Int == identity.documentEpoch,
          body["activeGeneration"] as? Int == identity.activeGeneration,
          body["kind"] as? String != nil else {
      reject("ERR_BRIDGE_IDENTITY")
      return
    }
    // The runtime speaks first only to report relevant mutations. The
    // notice is informational (it never invalidates by itself; the
    // verifier re-observes), and unknown kinds are dropped.
    switch body["kind"] as? String {
    case "mutationNotice", "runtimeReady":
      emit(.runtimeNotice, extra: ["notice": body["kind"] as? String ?? "mutationNotice"])
      replyHandler(["ok": true], nil)
    default:
      reject("ERR_BRIDGE_KIND")
    }
  }
}

// MARK: - Navigation

extension AgentWebViewSession: WKNavigationDelegate {
  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    preferences: WKWebpagePreferences,
    decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel, preferences)
      return
    }
    let scheme = url.scheme?.lowercased() ?? ""
    if scheme == "about" && url.absoluteString == "about:blank" {
      decisionHandler(.allow, preferences)
      return
    }
    guard scheme == "http" || scheme == "https" else {
      // Custom schemes and deep links: proposed to the owner, never
      // opened or authorized by this module.
      decisionHandler(.cancel, preferences)
      emit(.externalLinkProposed, extra: [
        "proposalUrl": String(url.absoluteString.prefix(AgentWebViewDecode.maxUrlLength)),
        "scheme": scheme,
        "isMainFrame": navigationAction.targetFrame?.isMainFrame ?? false,
      ])
      return
    }
    if navigationAction.targetFrame == nil {
      // target=_blank / window.open: no second web view is created here.
      decisionHandler(.cancel, preferences)
      emit(.newWindowProposed, extra: ["proposalUrl": url.absoluteString])
      return
    }
    if navigationAction.shouldPerformDownload {
      decisionHandler(.cancel, preferences)
      emit(.downloadProposed, extra: ["proposalUrl": url.absoluteString])
      return
    }
    decisionHandler(.allow, preferences)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationResponse: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
  ) {
    let disposition = (navigationResponse.response as? HTTPURLResponse)?
      .value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
    if !navigationResponse.canShowMIMEType || disposition.contains("attachment") {
      decisionHandler(.cancel)
      emit(.downloadProposed, extra: [
        "proposalUrl": navigationResponse.response.url?.absoluteString as Any,
        "mimeType": navigationResponse.response.mimeType as Any,
      ])
      return
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    identity.isSuspendedForNavigation = true
    invalidate()
    emit(.navigationSuspended)
  }

  func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
    identity.routeRevision += 1
    emit(.stateChanged)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    // New document (including back/forward history restoration): every
    // ref from the previous document is dead.
    identity.documentEpoch += 1
    identity.routeRevision += 1
    identity.observationId = nil
    inFlight.removeAll()
    committedOrigin = AgentWebViewOrigin(url: webView.url)
    lastRouteUrl = webView.url?.absoluteString
    lastCommittedUrl = webView.url?.absoluteString
    emit(.documentCommitted)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    identity.isSuspendedForNavigation = false
    committedOrigin = AgentWebViewOrigin(url: webView.url)
    lastRouteUrl = webView.url?.absoluteString
    lastCommittedUrl = webView.url?.absoluteString
    emit(.navigationFinished)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    navigationFailed(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    navigationFailed(error)
  }

  /// A failed navigation leaves the previous document (or none) on
  /// screen: invalidate and require a fresh observation of what is
  /// actually there, never the page that failed to load.
  private func navigationFailed(_ error: Error) {
    identity.isSuspendedForNavigation = false
    invalidate()
    let nsError = error as NSError
    emit(.navigationFailed, extra: [
      "errorCode": nsError.code,
      "errorDomain": nsError.domain,
      "needsObservation": needsObservation,
    ])
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    identity.documentEpoch += 1
    identity.isSuspendedForNavigation = false
    identity.observationId = nil
    inFlight.removeAll()
    committedOrigin = nil
    processTerminated = true
    pause(.processTerminated)
    emit(.processTerminated)
    // Never auto-reload or resubmit: only the owner's resume reloads.
  }

  func webView(
    _ webView: WKWebView,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    // No credential is ever injected by this module.
    emit(.permissionRequested, extra: [
      "permission": "authChallenge",
      "host": challenge.protectionSpace.host,
    ])
    completionHandler(.performDefaultHandling, nil)
  }
}

// MARK: - UI delegate (proposals and safe defaults only)

extension AgentWebViewSession: WKUIDelegate {
  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url {
      let scheme = url.scheme?.lowercased() ?? ""
      if scheme == "http" || scheme == "https" {
        emit(.newWindowProposed, extra: ["proposalUrl": url.absoluteString])
      } else {
        emit(.externalLinkProposed, extra: [
          "proposalUrl": String(url.absoluteString.prefix(AgentWebViewDecode.maxUrlLength)),
          "scheme": scheme,
          "isMainFrame": true,
        ])
      }
    }
    return nil
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping () -> Void
  ) {
    emit(.permissionRequested, extra: ["permission": "jsAlert"])
    completionHandler()
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (Bool) -> Void
  ) {
    // Never auto-confirm a page dialog.
    emit(.permissionRequested, extra: ["permission": "jsConfirm"])
    completionHandler(false)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (String?) -> Void
  ) {
    emit(.permissionRequested, extra: ["permission": "jsPrompt"])
    completionHandler(nil)
  }

  func webView(
    _ webView: WKWebView,
    requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    // Denied until an owner decision exists in 2B; the request is reported.
    emit(.permissionRequested, extra: [
      "permission": "mediaCapture",
      "host": origin.host,
    ])
    decisionHandler(.deny)
  }

  func webView(
    _ webView: WKWebView,
    requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    emit(.permissionRequested, extra: [
      "permission": "deviceOrientationAndMotion",
      "host": origin.host,
    ])
    decisionHandler(.deny)
  }
}

// MARK: - Store

enum AgentWebViewError: Error {
  case coded(String, String)
}

/// All live sessions, keyed by session id, one per tab. Main-queue only,
/// like the sessions themselves.
final class AgentWebViewSessionStore {
  static let shared = AgentWebViewSessionStore()

  private var sessions: [String: AgentWebViewSession] = [:]
  private var sessionIdByTabId: [String: String] = [:]
  var eventSink: (([String: Any]) -> Void)?
  /// Set by the hosting view; same payloads as `eventSink`. RN subscribes
  /// to exactly one of the two channels.
  var hostEventSink: (([String: Any]) -> Void)?

  private init() {}

  func session(id: String) -> AgentWebViewSession? {
    sessions[id]
  }

  func perform(_ command: AgentWebViewCommand) throws -> [String: Any] {
    switch command {
    case let .createSession(taskId, tabId, dataStore, initialUrl):
      if sessionIdByTabId[tabId] != nil {
        throw AgentWebViewError.coded(
          "ERR_SESSION_EXISTS", "Tab already has an agent session; destroy it first"
        )
      }
      var url: URL?
      if let initialUrl = initialUrl {
        guard let parsed = AgentWebViewDecode.webUrl(initialUrl) else {
          throw AgentWebViewError.coded("ERR_INVALID_URL", "Only http(s) URLs may load")
        }
        url = parsed
      }
      let session = AgentWebViewSession(taskId: taskId, tabId: tabId, dataStoreKind: dataStore)
      session.eventSink = { [weak self] payload in self?.eventSink?(payload) }
      sessions[session.identity.sessionId] = session
      sessionIdByTabId[tabId] = session.identity.sessionId
      session.start(initialUrl: url)
      return session.stateDictionary()

    case let .destroySession(sessionId):
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      let state = session.stateDictionary()
      sessions.removeValue(forKey: sessionId)
      sessionIdByTabId.removeValue(forKey: session.identity.tabId)
      session.destroy()
      return state

    case let .getSessionState(sessionId):
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      return session.stateDictionary()

    case let .navigate(sessionId, urlString):
      let session = try activeSession(sessionId)
      guard let url = AgentWebViewDecode.webUrl(urlString) else {
        throw AgentWebViewError.coded("ERR_INVALID_URL", "Only http(s) URLs may load")
      }
      session.navigate(to: url)
      return session.stateDictionary()

    case let .loadFixture(sessionId, fixtureId):
      let session = try activeSession(sessionId)
      guard session.loadFixture(fixtureId: fixtureId) else {
        throw AgentWebViewError.coded(
          "ERR_FIXTURE_UNAVAILABLE", "Unknown or missing bundled fixture"
        )
      }
      return session.stateDictionary()

    case let .goBack(sessionId):
      let session = try activeSession(sessionId)
      session.goBack()
      return session.stateDictionary()

    case let .goForward(sessionId):
      let session = try activeSession(sessionId)
      session.goForward()
      return session.stateDictionary()

    case let .reload(sessionId):
      let session = try activeSession(sessionId)
      session.reload()
      return session.stateDictionary()

    case let .stopLoading(sessionId):
      // Always allowed, paused or not: stopping is a safety action.
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      session.stopLoading()
      return session.stateDictionary()

    case let .suspendSession(sessionId, reason):
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      session.pause(reason)
      return session.stateDictionary()

    case let .resumeSession(sessionId):
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      session.resume()
      return session.stateDictionary()

    case .requestObservation, .actOnRef, .extractPage, .verifyPostCondition,
         .scrollPage, .pressKey:
      // Runtime commands are asynchronous; the module routes them through
      // performAsync. Reaching here is a programming error, reported as
      // a typed rejection rather than a half-applied command.
      throw AgentWebViewError.coded(
        "ERR_ASYNC_COMMAND", "Runtime commands run through the async path"
      )

    case let .invalidateObservation(sessionId, _):
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      session.invalidateObservation()
      return session.stateDictionary()

    case let .setPageZoom(sessionId, zoom):
      let session = try activeSession(sessionId)
      session.setPageZoom(zoom)
      return session.stateDictionary()

    case let .signalLifecycle(sessionId, signal):
      guard let session = sessions[sessionId] else {
        throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
      }
      session.signalLifecycle(signal)
      return session.stateDictionary()
    }
  }

  /// A session that may act: exists, not destroyed, not paused. Paused
  /// sessions accept only resume/destroy/stop/state (handled above).
  private func activeSession(_ sessionId: String) throws -> AgentWebViewSession {
    guard let session = sessions[sessionId] else {
      throw AgentWebViewError.coded("ERR_NO_SESSION", "No such agent session")
    }
    if session.isPaused {
      throw AgentWebViewError.coded(
        "ERR_SESSION_PAUSED", "Session is paused; the owner must resume it first"
      )
    }
    return session
  }

  /// Asynchronous runtime commands (observe/act/extract/verify/scroll/
  /// pressKey). Paused sessions reject here exactly as in `perform`:
  /// only resume/destroy/stop/state are accepted while paused.
  func performAsync(
    _ command: AgentWebViewCommand,
    completion: @escaping ([String: Any]?, String?, String?) -> Void
  ) {
    func reject(_ code: String, _ message: String) { completion(nil, code, message) }
    do {
      switch command {
      case let .requestObservation(sessionId):
        let session = try activeSession(sessionId)
        session.requestObservation { observation, errorCode in
          if let observation = observation {
            completion(observation, nil, nil)
          } else {
            reject(errorCode ?? "ERR_NOT_OBSERVABLE", "No committed document to observe yet")
          }
        }
      case let .actOnRef(sessionId, request):
        let session = try activeSession(sessionId)
        session.actOnRef(request) { completion($0, nil, nil) }
      case let .extractPage(sessionId, request):
        let session = try activeSession(sessionId)
        session.runtimeCommand(payload: request.payload) { completion($0, nil, nil) }
      case let .verifyPostCondition(sessionId, check):
        let session = try activeSession(sessionId)
        session.runtimeCommand(payload: check.payload) { completion($0, nil, nil) }
      case let .scrollPage(sessionId, deltaY):
        let session = try activeSession(sessionId)
        let clamped = min(5000, max(-5000, deltaY))
        session.runtimeCommand(payload: ["op": "scroll", "deltaY": clamped]) {
          completion($0, nil, nil)
        }
      case let .pressKey(sessionId, key):
        let session = try activeSession(sessionId)
        guard key == "Enter" || key == "Escape" || key == "Tab" else {
          reject("ERR_INVALID_ARGUMENT", "Unknown key")
          return
        }
        session.runtimeCommand(payload: ["op": "pressKey", "key": key]) {
          completion($0, nil, nil)
        }
      default:
        reject("ERR_ASYNC_COMMAND", "Not a runtime command")
      }
    } catch AgentWebViewError.coded(let code, let message) {
      reject(code, message)
    } catch {
      reject("ERR_AGENT_WEBVIEW", "Agent web view command failed")
    }
  }

  func destroyAll() {
    let all = Array(sessions.values)
    sessions.removeAll()
    sessionIdByTabId.removeAll()
    all.forEach { $0.destroy() }
  }
}
