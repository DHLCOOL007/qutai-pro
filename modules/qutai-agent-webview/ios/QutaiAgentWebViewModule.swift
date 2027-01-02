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
    Events("onAgentWebViewEvent", "onAgentPolicyEvent", "onProtectedChunk")

    OnStartObserving("onAgentWebViewEvent") {
      AgentWebViewSessionStore.shared.eventSink = { [weak self] payload in
        self?.sendEvent("onAgentWebViewEvent", payload)
      }
      AgentPolicyKernel.shared.eventSink = { [weak self] payload in
        self?.sendEvent("onAgentPolicyEvent", payload)
      }
      AgentProtectedTransport.shared.chunkSink = { [weak self] payload in
        self?.sendEvent("onProtectedChunk", payload)
      }
      AgentTimelineHUD.shared.onPauseResume = {
        if AgentPolicyKernel.shared.paused {
          AgentPolicyKernel.shared.resume()
        } else {
          AgentPolicyKernel.shared.pause()
        }
      }
      // Startup reconciliation before new work (ordinary tasks only;
      // private tasks never open the ledger).
      _ = AgentLedger.shared.openIfNeeded()
    }

    OnStartObserving("onAgentPolicyEvent") {
      AgentPolicyKernel.shared.eventSink = { [weak self] payload in
        self?.sendEvent("onAgentPolicyEvent", payload)
      }
    }

    OnStartObserving("onProtectedChunk") {
      AgentProtectedTransport.shared.chunkSink = { [weak self] payload in
        self?.sendEvent("onProtectedChunk", payload)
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

    AsyncFunction("loadFixture") { (sessionId: String, fixtureId: String, promise: Promise) in
      self.perform(.loadFixture(sessionId: sessionId, fixtureId: fixtureId), promise: promise)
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

    // Checkpoint 3: policy kernel, ledger, privacy, protected transport.
    // Swift is the authority for all four; TS mirrors for tests/UX.

    AsyncFunction("policyClassifyAndAuthorize") { (descriptor: [String: Any], promise: Promise) in
      guard let parsed = AgentPolicyDescriptor.decode(descriptor) else {
        promise.reject("ERR_INVALID_ARGUMENT", "policyClassifyAndAuthorize needs a descriptor")
        return
      }
      AgentTimelineHUD.shared.onStop = { AgentPolicyKernel.shared.stop(taskId: parsed.taskId) }
      AgentTimelineHUD.shared.show(taskId: parsed.taskId)
      // Ledger: propose + policy check before any authorization.
      _ = AgentLedger.shared.propose(
        actionId: parsed.actionId, taskId: parsed.taskId,
        tier: agentClassify(parsed).tier.rawValue, summary: parsed.label,
        origin: parsed.origin, recipient: parsed.recipient,
        payloadHash: parsed.payloadHash
      )
      AgentPolicyKernel.shared.classifyAndAuthorize(parsed) { tier, decision, approvalId, reason in
        _ = AgentLedger.shared.audit(
          actionId: parsed.actionId, kind: "policy_checked", detail: "tier \(tier): \(reason)"
        )
        if decision == "allow" {
          _ = AgentLedger.shared.audit(
            actionId: parsed.actionId, kind: "authorized", detail: approvalId ?? "tier-auto"
          )
        } else {
          _ = AgentLedger.shared.transition(actionId: parsed.actionId, to: .cancelled)
        }
        var result: [String: Any] = ["tier": tier, "decision": decision, "reason": reason]
        if let approvalId = approvalId { result["approvalId"] = approvalId }
        promise.resolve(result)
      }
    }
    .runOnQueue(.main)

    AsyncFunction("policyConsumeApproval") { (approvalId: String, descriptor: [String: Any], promise: Promise) in
      guard let parsed = AgentPolicyDescriptor.decode(descriptor) else {
        promise.reject("ERR_INVALID_ARGUMENT", "policyConsumeApproval needs a descriptor")
        return
      }
      if let failure = AgentPolicyKernel.shared.consumeApproval(
        approvalId: approvalId, descriptor: parsed
      ) {
        promise.resolve(["ok": false, "reason": failure])
      } else {
        promise.resolve(["ok": true])
      }
    }
    .runOnQueue(.main)

    AsyncFunction("policyPause") { (promise: Promise) in
      AgentPolicyKernel.shared.pause()
      promise.resolve(["paused": true])
    }
    .runOnQueue(.main)

    AsyncFunction("policyResume") { (promise: Promise) in
      AgentPolicyKernel.shared.resume()
      promise.resolve(["paused": false])
    }
    .runOnQueue(.main)

    AsyncFunction("policyStop") { (taskId: String, promise: Promise) in
      AgentPolicyKernel.shared.stop(taskId: taskId)
      promise.resolve(["stopped": true])
    }
    .runOnQueue(.main)

    AsyncFunction("policyInvalidateApprovals") { (taskId: String, reason: String, promise: Promise) in
      AgentPolicyKernel.shared.invalidateApprovals(taskId: taskId, reason: reason)
      promise.resolve(["ok": true])
    }
    .runOnQueue(.main)

    AsyncFunction("ledgerBeginDispatch") { (actionId: String, promise: Promise) in
      // Write-ahead: false means the DISPATCHING commit failed; abort.
      promise.resolve(["ok": AgentLedger.shared.beginDispatch(actionId: actionId)])
    }
    .runOnQueue(.main)

    AsyncFunction("ledgerTransition") { (actionId: String, state: String, confirmation: String?, promise: Promise) in
      guard let parsed = AgentLedgerState(rawValue: state) else {
        promise.reject("ERR_INVALID_ARGUMENT", "Unknown ledger state")
        return
      }
      promise.resolve([
        "ok": AgentLedger.shared.transition(
          actionId: actionId, to: parsed, confirmation: confirmation
        )
      ])
    }
    .runOnQueue(.main)

    AsyncFunction("ledgerState") { (actionId: String, promise: Promise) in
      promise.resolve(["state": AgentLedger.shared.state(actionId: actionId) ?? ""])
    }
    .runOnQueue(.main)

    AsyncFunction("ledgerRecoveryCard") { (actionId: String, promise: Promise) in
      promise.resolve(AgentLedger.shared.recoveryCard(actionId: actionId) ?? [:])
    }
    .runOnQueue(.main)

    AsyncFunction("ledgerResolveUnknown") { (options: [String: Any], promise: Promise) in
      guard let actionId = options["actionId"] as? String,
            let outcomeRaw = options["outcome"] as? String,
            let outcome = AgentLedgerState(rawValue: outcomeRaw),
            let confirmation = options["confirmation"] as? String else {
        promise.reject("ERR_INVALID_ARGUMENT", "ledgerResolveUnknown needs actionId/outcome/confirmation")
        return
      }
      let warned = options["duplicateWarningShown"] as? Bool ?? false
      promise.resolve([
        "ok": AgentLedger.shared.resolveUnknown(
          actionId: actionId, outcome: outcome, confirmation: confirmation,
          duplicateWarningShown: warned
        )
      ])
    }
    .runOnQueue(.main)

    AsyncFunction("protectedStoreCredential") { (provider: String, key: String, promise: Promise) in
      // One-way into the Keychain; the value is never returned or logged.
      promise.resolve(["ok": AgentProtectedTransport.shared.storeCredential(provider: provider, key: key)])
    }
    .runOnQueue(.main)

    AsyncFunction("protectedHasCredential") { (provider: String, promise: Promise) in
      promise.resolve(["ok": AgentProtectedTransport.shared.hasCredential(provider: provider)])
    }
    .runOnQueue(.main)

    AsyncFunction("protectedDispatch") { (request: [String: Any], promise: Promise) in
      guard let requestId = request["requestId"] as? String,
            let taskId = request["taskId"] as? String,
            let projectId = request["projectId"] as? String,
            let provider = request["provider"] as? String,
            let endpoint = request["endpoint"] as? String,
            let body = request["body"] as? String,
            let privacyRaw = request["privacy"] as? [String: Any] else {
        promise.reject("ERR_INVALID_ARGUMENT", "protectedDispatch needs a full request")
        return
      }
      AgentProtectedTransport.shared.dispatch(
        requestId: requestId, taskId: taskId, projectId: projectId,
        provider: provider, endpoint: endpoint, body: body,
        privacy: AgentPrivacyConfig.decode(privacyRaw)
      ) { result, error in
        if let result = result {
          promise.resolve(result)
        } else {
          promise.reject("ERR_PROTECTED_TRANSPORT", error ?? "Protected dispatch failed")
        }
      }
    }
    .runOnQueue(.main)

    AsyncFunction("protectedRecordCost") { (nanos: Double, promise: Promise) in
      AgentProtectedTransport.shared.recordCost(nanos: Int64(nanos))
      promise.resolve(["ok": true])
    }
    .runOnQueue(.main)

    // AI-39: credential vault + legacy-assistant gateway dispatch. Keys go
    // into the Keychain one way; presence/hash info comes back; the only
    // raw-key return is the explicit backup opt-in (vaultKeysForBackup).
    AsyncFunction("vaultStoreKeys") { (slot: String, keys: [String], promise: Promise) in
      promise.resolve(["ok": AgentProtectedTransport.shared.storeKeys(slot: slot, keys: keys)])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultKeyInfo") { (slot: String, promise: Promise) in
      promise.resolve(AgentProtectedTransport.shared.keyInfo(slot: slot))
    }
    .runOnQueue(.main)

    AsyncFunction("vaultClearKeys") { (slot: String, promise: Promise) in
      promise.resolve(["ok": AgentProtectedTransport.shared.clearKeys(slot: slot)])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultCopyKeys") { (fromSlot: String, toSlot: String, promise: Promise) in
      promise.resolve(["ok": AgentProtectedTransport.shared.copyKeys(fromSlot: fromSlot, toSlot: toSlot)])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultKeysForBackup") { (slot: String, promise: Promise) in
      promise.resolve(["keys": AgentProtectedTransport.shared.keysForBackup(slot: slot)])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultStoreCustomHeaders") { (slot: String, headers: [[String: Any]], promise: Promise) in
      promise.resolve([
        "ok": AgentProtectedTransport.shared.storeCustomHeaders(slot: slot, headers: headers)
      ])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultCustomHeaderInfo") { (slot: String, promise: Promise) in
      promise.resolve(AgentProtectedTransport.shared.customHeaderInfo(slot: slot))
    }
    .runOnQueue(.main)

    AsyncFunction("vaultCustomHeadersForBackup") { (promise: Promise) in
      promise.resolve(["headers": AgentProtectedTransport.shared.customHeadersForBackup()])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultBindCustomEndpoint") { (slot: String, baseUrl: String, promise: Promise) in
      promise.resolve([
        "ok": AgentProtectedTransport.shared.bindCustomEndpoint(slot: slot, baseUrl: baseUrl)
      ])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultBindCreditsEndpoint") { (baseUrl: String, promise: Promise) in
      promise.resolve(["ok": AgentProtectedTransport.shared.bindCreditsEndpoint(baseUrl: baseUrl)])
    }
    .runOnQueue(.main)

    AsyncFunction("vaultDispatch") { (request: [String: Any], promise: Promise) in
      guard let requestId = request["requestId"] as? String,
            let provider = request["provider"] as? String,
            let slot = request["slot"] as? String,
            let method = request["method"] as? String,
            let url = request["url"] as? String else {
        promise.reject("ERR_INVALID_ARGUMENT", "vaultDispatch needs a full request")
        return
      }
      var headers: [String: String] = [:]
      if let raw = request["headers"] as? [String: Any] {
        for (name, value) in raw {
          if let value = value as? String { headers[name] = value }
        }
      }
      AgentProtectedTransport.shared.dispatchLegacy(
        requestId: requestId, provider: provider, slot: slot,
        keyIndex: request["keyIndex"] as? Int,
        method: method, url: url, headers: headers,
        body: request["body"] as? String,
        includeCustomHeaders: request["includeCustomHeaders"] as? Bool ?? false,
        customHeadersSlot: request["customHeadersSlot"] as? String ?? "saved"
      ) { result, error in
        if let result = result {
          promise.resolve(result)
        } else {
          promise.reject("ERR_PROTECTED_TRANSPORT", error ?? "Vault dispatch failed")
        }
      }
    }
    .runOnQueue(.main)

    AsyncFunction("vaultCancelDispatch") { (requestId: String, promise: Promise) in
      AgentProtectedTransport.shared.cancelDispatch(requestId: requestId)
      promise.resolve(["ok": true])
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
