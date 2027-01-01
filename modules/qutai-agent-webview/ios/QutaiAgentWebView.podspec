Pod::Spec.new do |s|
  s.name           = 'QutaiAgentWebView'
  s.version        = '1.0.0'
  s.summary        = 'Dedicated agent web view for Qutai'
  s.description    = 'A WKWebView reserved for agent sessions, separate from ordinary and private browsing, with a closed typed API and no script-string bridge (src/agent/agentWebViewContract.ts).'
  s.license        = 'Apache-2.0'
  s.author         = 'Qutai'
  s.homepage       = 'https://github.com/sonsuzdongu/qutai'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/sonsuzdongu/qutai.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'WebKit'
  s.libraries = 'sqlite3'

  s.source_files = "**/*.{h,m,swift}"
  # The bundled isolated-world runtime, evaluated by Swift only in the
  # agent content world; never exported to React Native.
  s.resource_bundles = {
    'QutaiAgentWebViewResources' => ['Resources/*.js', 'Resources/fixtures/*.html']
  }
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
