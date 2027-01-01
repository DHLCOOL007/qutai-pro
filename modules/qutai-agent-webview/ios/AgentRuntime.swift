import Foundation
import WebKit

/// The bundled isolated-world runtime (Checkpoint 2B): one JavaScript file
/// shipped inside the module's resource bundle, installed by Swift as a
/// `WKUserScript` in the named agent content world only, and reached
/// through one fixed dispatch expression with a typed payload dictionary.
///
/// This file is the only place in the module that evaluates JavaScript,
/// and what it evaluates is never caller-supplied: either the bundled
/// runtime source (to install it) or the fixed dispatch body below with
/// arguments. React Native has no script-string API; the runtime source
/// is never exported to it.
enum AgentRuntime {
  static let resourceName = "qutai-agent-runtime"
  static let resourceBundleName = "QutaiAgentWebViewResources"

  /// Fixed dispatch body. `payload` is the typed command dictionary Swift
  /// built from a decoded `AgentWebViewCommand`; the runtime returns a
  /// plain JSON-shaped dictionary.
  private static let dispatchBody = "return globalThis.__qutaiAgentRuntime.dispatch(payload);"

  private static var cachedSource: String??

  /// The bundled runtime source, or nil if the resource is missing from
  /// the build (reported as ERR_RUNTIME_UNAVAILABLE, never a crash).
  static var source: String? {
    if let cached = cachedSource { return cached }
    let loaded = loadSource()
    cachedSource = loaded
    return loaded
  }

  private static func loadSource() -> String? {
    var candidateBundles: [Bundle] = []
    if let bundleUrl = Bundle.main.url(forResource: resourceBundleName, withExtension: "bundle"),
       let resourceBundle = Bundle(url: bundleUrl) {
      candidateBundles.append(resourceBundle)
    }
    candidateBundles.append(Bundle(for: QutaiAgentWebViewModule.self))
    candidateBundles.append(Bundle.main)
    for bundle in candidateBundles {
      if let url = bundle.url(forResource: resourceName, withExtension: "js"),
         let text = try? String(contentsOf: url, encoding: .utf8), !text.isEmpty {
        return text
      }
    }
    return nil
  }

  /// Installs the runtime into every future main-frame document of this
  /// web view, in the agent world only. Returns false when the bundled
  /// resource is missing.
  static func install(into controller: WKUserContentController, world: WKContentWorld) -> Bool {
    guard let source = source else { return false }
    let script = WKUserScript(
      source: source,
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true,
      in: world
    )
    controller.addUserScript(script)
    return true
  }

  /// Runs one typed payload in the agent world. If the runtime is not
  /// present in the current document (for example the initial blank
  /// document committed before the user script applied), it is installed
  /// from the bundled source once and the dispatch retried.
  static func dispatch(
    payload: [String: Any],
    in webView: WKWebView,
    world: WKContentWorld,
    completion: @escaping ([String: Any]?, String?) -> Void
  ) {
    call(payload: payload, in: webView, world: world) { result, errorCode in
      if let result = result {
        completion(result, nil)
        return
      }
      guard let source = source else {
        completion(nil, AgentWebViewErrorCode.runtimeUnavailable)
        return
      }
      webView.evaluateJavaScript(source, in: nil, in: world) { installResult in
        if case .failure = installResult {
          completion(nil, AgentWebViewErrorCode.runtimeUnavailable)
          return
        }
        call(payload: payload, in: webView, world: world) { retryResult, _ in
          if let retryResult = retryResult {
            completion(retryResult, nil)
          } else {
            completion(nil, errorCode ?? AgentWebViewErrorCode.runtimeUnavailable)
          }
        }
      }
    }
  }

  private static func call(
    payload: [String: Any],
    in webView: WKWebView,
    world: WKContentWorld,
    completion: @escaping ([String: Any]?, String?) -> Void
  ) {
    webView.callAsyncJavaScript(
      dispatchBody,
      arguments: ["payload": payload],
      in: nil,
      in: world
    ) { result in
      switch result {
      case .success(let value):
        if let dictionary = value as? [String: Any] {
          completion(dictionary, nil)
        } else {
          completion(nil, AgentWebViewErrorCode.runtimeUnavailable)
        }
      case .failure:
        completion(nil, AgentWebViewErrorCode.runtimeUnavailable)
      }
    }
  }
}
