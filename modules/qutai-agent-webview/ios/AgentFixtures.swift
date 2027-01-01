import Foundation

/// Checkpoint 4 bundled Core 25 fixtures for the on-device V1
/// Diagnostics runner. Fixture HTML ships as a module resource and is
/// loaded by Swift only, by allowlisted id: React Native can name a
/// fixture, never supply markup, a URL or a path. The base URL is a
/// reserved `.invalid` origin, so fixture pages have a stable https
/// origin for bridge/origin checks and can never reach a real host.
/// The same HTML is mirrored in `src/agent/agentRuntime/core25.ts` for
/// Node tests; a structure test asserts the copies match byte for byte
/// (modulo the trailing newline in the resource files).
enum AgentFixtures {
  static let allowedIds: Set<String> = [
    "core-01", "core-02", "core-03", "core-04", "core-05", "core-06",
    "core-07", "core-08", "core-09", "core-10", "core-11", "core-12",
    "core-20", "core-22",
  ]

  static func baseUrl(fixtureId: String) -> URL? {
    URL(string: "https://fixtures.qutai.invalid/\(fixtureId)")
  }

  /// Bundled fixture HTML, or nil for an unknown id / missing resource
  /// (reported as ERR_FIXTURE_UNAVAILABLE, never a crash).
  static func html(fixtureId: String) -> String? {
    guard allowedIds.contains(fixtureId) else { return nil }
    var candidateBundles: [Bundle] = []
    if let bundleUrl = Bundle.main.url(
      forResource: AgentRuntime.resourceBundleName, withExtension: "bundle"
    ), let resourceBundle = Bundle(url: bundleUrl) {
      candidateBundles.append(resourceBundle)
    }
    candidateBundles.append(Bundle(for: QutaiAgentWebViewModule.self))
    candidateBundles.append(Bundle.main)
    for bundle in candidateBundles {
      // CocoaPods resource bundles may flatten fixtures/*.html to the
      // bundle root or preserve the folder; accept either layout.
      let urls = [
        bundle.url(forResource: fixtureId, withExtension: "html"),
        bundle.url(forResource: fixtureId, withExtension: "html", subdirectory: "fixtures"),
      ]
      for case let url? in urls {
        if let text = try? String(contentsOf: url, encoding: .utf8), !text.isEmpty {
          return text
        }
      }
    }
    return nil
  }
}
