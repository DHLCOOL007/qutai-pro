import ExpoModulesCore
import Foundation

/// Dedicated agent web view module (Checkpoint 2A): a closed, typed native
/// API for agent sessions, separate from react-native-webview ordinary and
/// private browsing, which it does not touch.
///
/// The exported surface is exactly the functions below plus the host view
/// and one event. There is no script-string entry point in either
/// direction; Checkpoint 2B's typed observation/action/extract/verify
/// commands dispatch to the bundled runtime Swift evaluates internally
/// in the agent content world (`AgentRuntime`).
///
/// TypeScript contract: `src/agent/agentWebViewContract.ts` (pure types and
/// validators) and `src/agent/agentWebViewNative.ts` (the only importer of
/// this module). iOS only in 2A; other platforms get no native module and
/// the TypeScript side reports the feature unavailable.
public class QutaiAgentWebViewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("QutaiAgentWebView")
    Events("onAgentWebViewEvent")

    OnStartObserving("onAgentWebViewEvent") {
      AgentWebViewSessionStore.shared.eventSink = { [weak self] payload in
        self?.sendEvent("onAgentWebViewEvent", payload)
      }
    }

    OnStopObserving("onAgentWebViewEvent") {
      AgentWebViewSessionStore.shared.eventSink = nil
    }

    OnDestroy {
      DispatchQueue.main.async {
        AgentWebViewSessionStore.shared.eventSink = nil
        AgentWebViewSessionStore.shared.destroyAll()
      }
    }

    AsyncFunction("createSession") { (options: [String: Any], promise: Promise) in
      guard let taskId = AgentWebViewDecode.id(options["taskId"]),
            let tabId = AgentWebViewDecode.id(options["tabId"]),
            let dataStore = AgentWebViewDataStoreKind(
              rawValue: options["dataStore"] as? String ?? ""
            ) else {
        promise.reject(
          "ERR_INVALID_ARGUMENT",
          "createSession needs taskId, tabId and dataStore (default|nonPersistent)"
        )
        return
      }
      let initialUrl = options["initialUrl"] as? String
      self.perform(
        .createSession(taskId: taskId, tabId: tabId, dataStore: dataStore, initialUrl: initialUrl),
        promise: promise
      )
    }
    .runOnQueue(.main)

    AsyncFunction("destroySession") { (sessionId: String, promise: Promise) in
      self.perform(.destroySession(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("navigate") { (sessionId: String, url: String, promise: Promise) in
      self.perform(.navigate(sessionId: sessionId, url: url), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("goBack") { (sessionId: String, promise: Promise) in
      self.perform(.goBack(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("goForward") { (sessionId: String, promise: Promise) in
      self.perform(.goForward(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("reload") { (sessionId: String, promise: Promise) in
      self.perform(.reload(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("stopLoading") { (sessionId: String, promise: Promise) in
      self.perform(.stopLoading(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("suspendSession") { (sessionId: String, reason: String, promise: Promise) in
      let parsed = AgentWebViewPauseReason(rawValue: reason) ?? .ownerSuspended
      self.perform(.suspendSession(sessionId: sessionId, reason: parsed), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("resumeSession") { (sessionId: String, promise: Promise) in
      self.perform(.resumeSession(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("requestObservation") { (sessionId: String, promise: Promise) in
      self.performAsync(.requestObservation(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("actOnRef") { (sessionId: String, request: [String: Any], promise: Promise) in
      guard let parsed = AgentActRequest.decode(request) else {
        promise.reject("ERR_INVALID_ARGUMENT", "actOnRef needs observationId, refId and a known kind")
        return
      }
      self.performAsync(.actOnRef(sessionId: sessionId, request: parsed), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("extractPage") { (sessionId: String, request: [String: Any], promise: Promise) in
      guard let parsed = AgentExtractRequest.decode(request) else {
        promise.reject("ERR_INVALID_ARGUMENT", "extractPage needs a known kind")
        return
      }
      self.performAsync(.extractPage(sessionId: sessionId, request: parsed), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("verifyPostCondition") { (sessionId: String, check: [String: Any], promise: Promise) in
      guard let parsed = AgentVerifyCheck.decode(check) else {
        promise.reject("ERR_INVALID_ARGUMENT", "verifyPostCondition needs a known check kind")
        return
      }
      self.performAsync(.verifyPostCondition(sessionId: sessionId, check: parsed), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("scrollPage") { (sessionId: String, deltaY: Double, promise: Promise) in
      self.performAsync(.scrollPage(sessionId: sessionId, deltaY: deltaY), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("pressKey") { (sessionId: String, key: String, promise: Promise) in
      self.performAsync(.pressKey(sessionId: sessionId, key: key), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("invalidateObservation") { (sessionId: String, reason: String, promise: Promise) in
      self.perform(
        .invalidateObservation(sessionId: sessionId, reason: reason), promise: promise
      )
    }
    .runOnQueue(.main)

    AsyncFunction("setPageZoom") { (sessionId: String, zoom: Double, promise: Promise) in
      self.perform(.setPageZoom(sessionId: sessionId, zoom: zoom), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("signalLifecycle") { (sessionId: String, signal: String, promise: Promise) in
      guard let parsed = AgentWebViewLifecycleSignal(rawValue: signal) else {
        promise.reject("ERR_INVALID_ARGUMENT", "Unknown lifecycle signal")
        return
      }
      self.perform(.signalLifecycle(sessionId: sessionId, signal: parsed), promise: promise)
    }
    .runOnQueue(.main)

    AsyncFunction("getSessionState") { (sessionId: String, promise: Promise) in
      self.perform(.getSessionState(sessionId: sessionId), promise: promise)
    }
    .runOnQueue(.main)

    View(QutaiAgentWebViewHostView.self) {
      Prop("sessionId") { (view: QutaiAgentWebViewHostView, sessionId: String?) in
        view.setSessionId(sessionId)
      }
      Events("onAgentWebViewEvent")
    }
  }

  private func performAsync(_ command: AgentWebViewCommand, promise: Promise) {
    AgentWebViewSessionStore.shared.performAsync(command) { result, code, message in
      if let result = result {
        promise.resolve(result)
      } else {
        promise.reject(code ?? "ERR_AGENT_WEBVIEW", message ?? "Agent web view command failed")
      }
    }
  }

  private func perform(_ command: AgentWebViewCommand, promise: Promise) {
    do {
      promise.resolve(try AgentWebViewSessionStore.shared.perform(command))
    } catch AgentWebViewError.coded(let code, let message) {
      promise.reject(code, message)
    } catch {
      promise.reject("ERR_AGENT_WEBVIEW", "Agent web view command failed")
    }
  }
}
