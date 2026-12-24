import Foundation
import JavaScriptCore

/// Runs the Live call engine (`LiveCall.js`: the desktop's call controller, bundled) inside the app, in JavaScriptCore.
/// It is in the app's own process, so it keeps running for as long as the app does: through a locked screen and other
/// apps, like the call's sound. The engine has no network, no storage and no sound of its own. Everything it needs it
/// asks for in a message, and all it is given beyond that is a clock (see live-call-runtime.ts).
@MainActor final class LiveCallRuntime {
  private let context: JSContext
  /// A message from the engine. Handed over after the engine's own turn has finished, in the order sent.
  var received: (([String: Any]) -> Void)?

  /// Nil when the engine isn't in the bundle or doesn't load.
  init?(source: String? = nil) {
    guard let context = JSContext(),
      let source = source ?? Bundle.main.url(forResource: "LiveCall", withExtension: "js")
        .flatMap({ try? String(contentsOf: $0, encoding: .utf8) })
    else { return nil }
    self.context = context
    context.name = "OpenTeam Live call"
    #if DEBUG
      context.isInspectable = true
    #endif
    context.exceptionHandler = { _, error in
      #if DEBUG
        print("[live] engine error:", error?.toString() ?? "")
      #endif
    }
    let post: @convention(block) (String) -> Void = { [weak self] json in
      DispatchQueue.main.async { MainActor.assumeIsolated { self?.deliver(json) } }
    }
    let timer: @convention(block) (Int, Double) -> Void = { [weak self] id, milliseconds in
      DispatchQueue.main.asyncAfter(deadline: .now() + max(0, milliseconds) / 1000) {
        MainActor.assumeIsolated { self?.fire(id) }
      }
    }
    context.setObject(unsafeBitCast(post, to: AnyObject.self), forKeyedSubscript: "__openteamPost" as NSString)
    context.setObject(unsafeBitCast(timer, to: AnyObject.self), forKeyedSubscript: "__openteamTimer" as NSString)
    context.evaluateScript(source, withSourceURL: URL(string: "openteam://live/LiveCall.js"))
    guard let engine = context.objectForKeyedSubscript("openteamLive"), engine.isObject else { return nil }
  }

  /// `openteamLive.<method>(…arguments)`.
  func call(_ method: String, _ arguments: [Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.fragmentsAllowed]),
      let json = String(data: data, encoding: .utf8)
    else { return }
    context.evaluateScript("openteamLive.\(method)(...\(json))")
  }

  private func deliver(_ json: String) {
    guard let body = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { return }
    received?(body)
  }

  private func fire(_ id: Int) {
    context.objectForKeyedSubscript("__openteamFire")?.call(withArguments: [id])
  }
}
