import AVFoundation
@preconcurrency import CallKit
import Intents
import UIKit

/// The call as the phone knows it (CallKit): a real call, with the system's own call screen on the Lock Screen and in
/// the Dynamic Island, its mute and hang-up, a place in Recents, a car's and a headset's buttons, and a proper turn
/// with other calls (an incoming phone call holds this one or ends it, as the caller chooses).
///
/// The phone decides and the app follows: mute and hold are asked of the system, which then tells the call to do
/// them, whether the app asked or the caller used the system's own controls. A hang-up in the app is the exception:
/// the call ends at once and the phone is told.
@MainActor final class LiveCallSystem: NSObject {
  /// Whether calls go through the phone here.
  static let available: Bool = {
    #if targetEnvironment(simulator)
      // The simulator has no call screen, so its phone hangs up every call at once. Tests turn it on.
      return ProcessInfo.processInfo.environment["OPENTEAM_LIVE_CALLKIT"] == "1"
    #else
      // CallKit isn't allowed in apps offered in mainland China.
      let region = Locale.current.region?.identifier ?? ""
      return region != "CN" && region != "CHN"
    #endif
  }()

  /// How a call's start went with the phone.
  enum Start: Equatable {
    /// The phone has the call, as this one of its calls.
    case started(UUID)
    /// The phone can't take calls from the app right now; the call goes ahead without it.
    case unavailable
  }

  /// The phone says: mute or unmute, hold or resume, hang up.
  var mute: ((Bool) -> Void)?
  var hold: ((Bool) -> Void)?
  var hangUp: (() -> Void)?
  /// The phone is about to start the call: set its sound up now, before the audio session is handed over.
  var prepare: (() -> Void)?
  /// The audio session became the call's, or stopped being.
  var audio: ((AVAudioSession, Bool) -> Void)?

  private let provider: CXProvider
  private let controller = CXCallController(queue: .main)
  /// The call the phone has, and who it's with.
  private(set) var call: UUID?
  private var botID = ""
  private var name = ""
  private var connected = false
  /// Calls hung up in the app that the phone hasn't finished ending.
  private var leaving: Set<UUID> = []
  /// Whether the phone has the call muted.
  private(set) var muted = false

  override init() {
    let configuration = CXProviderConfiguration()
    configuration.supportsVideo = false
    configuration.maximumCallGroups = 1
    configuration.maximumCallsPerCallGroup = 1
    // A Bot isn't a phone number or an address: its ID, with its name given as the caller's name.
    configuration.supportedHandleTypes = [.generic]
    configuration.includesCallsInRecents = true
    configuration.iconTemplateImageData = Self.icon
    provider = CXProvider(configuration: configuration)
    super.init()
    provider.setDelegate(self, queue: .main)
  }

  /// The activities the phone opens the app with when one of its calls is picked from Recents: the current one, and
  /// the one it replaced, which some versions still send.
  static let redials = ["INStartCallIntent", "INStartAudioCallIntent"]

  /// The Bot to call, from such an activity.
  static func botID(from activity: NSUserActivity) -> String? {
    guard let intent = activity.interaction?.intent else { return nil }
    if let intent = intent as? INStartCallIntent { return intent.contacts?.first?.personHandle?.value }
    // The older intent, read without naming its (deprecated) class.
    guard intent.responds(to: NSSelectorFromString("contacts")) else { return nil }
    return (intent.value(forKey: "contacts") as? [INPerson])?.first?.personHandle?.value
  }

  /// The app's mark on the system's call screen: the same glyph its call button has.
  private static var icon: Data? {
    let side: CGFloat = 40
    let symbol = UIImage(
      systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 26, weight: .semibold))
    guard let symbol else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 3
    format.opaque = false
    return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).pngData { _ in
      let size = symbol.size
      symbol.withTintColor(.black, renderingMode: .alwaysOriginal)
        .draw(at: CGPoint(x: (side - size.width) / 2, y: (side - size.height) / 2))
    }
  }

  private func update() -> CXCallUpdate {
    let update = CXCallUpdate()
    update.remoteHandle = CXHandle(type: .generic, value: botID)
    update.localizedCallerName = name
    update.hasVideo = false
    update.supportsHolding = true
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsDTMF = false
    return update
  }

  // MARK: The app tells the phone

  /// Asks the phone to start a call with a Bot.
  func begin(botID: String, name: String) async -> Start {
    // A call the phone still holds from before (one that ended while this was being asked) is over.
    finished(failed: false)
    // The app has one call at a time, so the phone refusing for having one already means the last call, hung up a
    // moment ago, is still on its way out: wait for that, and ask again.
    for attempt in 0..<3 {
      let waited = ContinuousClock.now
      while !leaving.isEmpty, ContinuousClock.now - waited < .seconds(2) { try? await Task.sleep(for: .milliseconds(30)) }
      let id = UUID()
      let action = CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: botID))
      action.isVideo = false
      self.botID = botID
      self.name = name
      call = id
      connected = false
      muted = false
      let error: Error? = await withCheckedContinuation { done in
        controller.request(CXTransaction(action: action)) { error in done.resume(returning: error) }
      }
      guard let error else { return .started(id) }
      if call == id { call = nil }
      #if DEBUG
        print("[live] the phone didn't take the call:", error)
      #endif
      guard (error as? CXErrorCodeRequestTransactionError)?.code == .maximumCallGroupsReached, attempt < 2 else { break }
      try? await Task.sleep(for: .milliseconds(300))
    }
    return .unavailable
  }

  /// The voice answered.
  func answered() {
    guard let call, !connected else { return }
    connected = true
    provider.reportOutgoingCall(with: call, connectedAt: nil)
  }

  /// The call is with another Bot now (it was put through, or the caller rang another): the same call, as the phone
  /// sees it, with someone else. True when that was news to the phone.
  @discardableResult func renamed(botID: String, name: String) -> Bool {
    guard let call, botID != self.botID || name != self.name else { return false }
    self.botID = botID
    self.name = name
    provider.reportCall(with: call, updated: update())
    return true
  }

  /// The call ended some other way than the phone hanging it up: the voice said goodbye, or it dropped. With `id`,
  /// only if that is still the call the phone has (a start that was overtaken by another must not end the other's).
  func finished(_ id: UUID? = nil, failed: Bool) {
    guard let call, id == nil || id == call else { return }
    self.call = nil
    provider.reportCall(with: call, endedAt: nil, reason: failed ? .failed : .remoteEnded)
  }

  /// Asks the phone to mute or unmute; `mute` follows when it does. False when the phone has no call to ask about.
  func requestMute(_ muted: Bool) -> Bool {
    guard let call else { return false }
    controller.request(CXTransaction(action: CXSetMutedCallAction(call: call, muted: muted))) { [weak self] error in
      // The phone wouldn't: the call still does what the caller asked.
      if error != nil { MainActor.assumeIsolated { self?.mute?(muted) } }
    }
    return true
  }

  /// The call was hung up in the app: the phone ends its side. It has nothing more to say about this call
  /// (`hangUp` doesn't follow), so one begun right after isn't taken for it.
  func hungUp() {
    guard let call else { return }
    self.call = nil
    leaving.insert(call)
    controller.request(CXTransaction(action: CXEndCallAction(call: call))) { [weak self] error in
      guard error != nil else { return }
      MainActor.assumeIsolated {
        // The phone wouldn't take the hang-up as one: it's told the call is over the other way.
        guard let self, self.leaving.remove(call) != nil else { return }
        self.provider.reportCall(with: call, endedAt: nil, reason: .remoteEnded)
      }
    }
  }
}

extension LiveCallSystem: @preconcurrency CXProviderDelegate {
  /// The phone dropped every call it had (its call service restarted).
  func providerDidReset(_ provider: CXProvider) {
    leaving = []
    guard call != nil else { return }
    call = nil
    hangUp?()
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    guard action.callUUID == call else { return action.fail() }
    prepare?()
    action.fulfill()
    provider.reportCall(with: action.callUUID, updated: update())
    provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: nil)
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    if action.callUUID == call {
      call = nil
      hangUp?()
    }
    action.fulfill()
    leaving.remove(action.callUUID)
  }

  func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    if action.callUUID == call {
      muted = action.isMuted
      mute?(action.isMuted)
    }
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    if action.callUUID == call { hold?(action.isOnHold) }
    action.fulfill()
  }

  func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    audio?(audioSession, true)
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    audio?(audioSession, false)
  }

  func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
    action.fulfill()
  }
}
