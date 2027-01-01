import ExpoModulesCore
import UIKit
import WebKit

/// The dedicated agent web view. A distinct `WKWebView` subclass, separate
/// from react-native-webview's ordinary/private browsing views, so agent
/// sessions can never share a view (or its content worlds, handlers and
/// delegates) with a browsing tab. All behaviour lives in
/// `AgentWebViewSession`; this type exists so the agent surface is
/// identifiable and cannot be confused with a browsing view.
final class QutaiAgentWebView: WKWebView {}

/// React Native host for an agent session's web view (the Agent Tab in
/// Checkpoint 2B renders this). The host only attaches/detaches the
/// session's web view and reports layout changes; unmounting the host does
/// not destroy the session, and destroying the session detaches the host.
public final class QutaiAgentWebViewHostView: ExpoView {
  /// Same payloads as the module event. React Native must subscribe to
  /// exactly one channel (module event or this view event), never both,
  /// or every event arrives twice.
  let onAgentWebViewEvent = EventDispatcher()

  private var attachedSessionId: String?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
  }

  /// Prop setter (`sessionId`): attach that session's web view, or detach
  /// when nil/unknown. Unknown ids attach nothing rather than guessing.
  func setSessionId(_ sessionId: String?) {
    if attachedSessionId == sessionId { return }
    detachCurrent()
    attachedSessionId = sessionId
    guard let sessionId = sessionId,
          let session = AgentWebViewSessionStore.shared.session(id: sessionId) else {
      return
    }
    session.onDestroy = { [weak self] in
      self?.attachedSessionId = nil
    }
    session.hostEventSink = { [weak self] payload in
      self?.onAgentWebViewEvent(payload)
    }
    session.attach(to: self)
    session.noteHostLayout(size: bounds.size)
  }

  private func detachCurrent() {
    guard let sessionId = attachedSessionId,
          let session = AgentWebViewSessionStore.shared.session(id: sessionId) else {
      return
    }
    session.onDestroy = nil
    session.hostEventSink = nil
    session.detach(from: self)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    guard let sessionId = attachedSessionId,
          let session = AgentWebViewSessionStore.shared.session(id: sessionId) else {
      return
    }
    session.attach(to: self)
    session.noteHostLayout(size: bounds.size)
  }

  public override func removeFromSuperview() {
    detachCurrent()
    attachedSessionId = nil
    super.removeFromSuperview()
  }
}
