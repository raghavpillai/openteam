import AVFoundation
import UIKit
@preconcurrency import WebRTC

/// The call's connection and sound, made natively: the WebRTC connection to the voice, the echo-cancelled microphone
/// and the voice's playback. The engine drives it through "media" messages (see live-call-media.ts) as it would a
/// browser's `RTCPeerConnection`. Being native is what lets the system treat the call as a phone call: the audio
/// session is the app's own, which CallKit can hand to the call and take back.
@MainActor final class LiveCallMedia {
  /// A message for the engine (`openteamLive.media`).
  var send: (([String: Any]) -> Void)?

  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory()
  }()
  private var peers: [Int: Peer] = [:]
  private var microphone: RTCAudioTrack?
  /// The caller's side is open (not muted), and the call isn't on hold.
  private var open = true
  private var held = false
  private var meter: Timer?
  private var ticks = 0
  /// A reading of the levels is out and not back yet.
  private var reading = false
  /// When a reading last had sound in it.
  private var soundAt = Date.distantPast
  /// This call has been put on the speaker (see `activated`).
  private var routed = false
  private var chime: Chime?
  /// Taking the audio session and starting a sound can each wait on the system: neither is done on the main thread.
  private static let audio = DispatchQueue(label: "live-call-audio", qos: .userInitiated)
  /// What each side's sound added up to at the last reading, to tell how loud it has been since.
  private var heard: [Int: Peer.Sound] = [:]

  /// A reading of the stats turned into the level the call's display expects (RMS, 0 to about 0.3). WebRTC reports
  /// each 10 ms by its peak, which runs about this much above its RMS for speech.
  private static let levelScale = 0.4

  // MARK: The audio session

  /// Sets the call's sound up. With `system`, the phone says when the audio session is the call's (`activated`);
  /// without, WebRTC takes the session as the connection starts and gives it back as it ends.
  func prepare(system: Bool) {
    let configuration = RTCAudioSessionConfiguration.webRTC()
    // A call: both directions at once, voice processing, the speaker unless headphones are in.
    configuration.category = AVAudioSession.Category.playAndRecord.rawValue
    configuration.mode = AVAudioSession.Mode.voiceChat.rawValue
    // A call the phone has is routed like one: the phone's own Speaker button has to be able to move it to the
    // earpiece, which "speaker by default" would undo. It starts on the speaker all the same (see `activated`).
    configuration.categoryOptions =
      system ? [.allowBluetooth, .allowBluetoothA2DP] : [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
    RTCAudioSessionConfiguration.setWebRTC(configuration)
    let session = RTCAudioSession.sharedInstance()
    session.useManualAudio = system
    session.isAudioEnabled = !system
    routed = false
    guard system else { return }
    session.lockForConfiguration()
    try? session.setConfiguration(configuration)
    session.unlockForConfiguration()
  }

  /// The phone gave the audio session to the call, or took it back.
  func activated(_ session: AVAudioSession, _ active: Bool) {
    let rtc = RTCAudioSession.sharedInstance()
    if active {
      rtc.audioSessionDidActivate(session)
      // The call is with the phone in hand, looking at the chat: it starts on the speaker unless something else is
      // connected. Once, so the caller's own choice of the earpiece stands.
      if !routed {
        routed = true
        if session.currentRoute.outputs.contains(where: { $0.portType == .builtInReceiver }) {
          try? session.overrideOutputAudioPort(.speaker)
        }
      }
    } else {
      rtc.audioSessionDidDeactivate(session)
      quiet()
    }
    rtc.isAudioEnabled = active
  }

  /// The phone never said the audio session was the call's: take it, rather than leave the call silent.
  func activate() {
    Self.audio.async {
      let rtc = RTCAudioSession.sharedInstance()
      // Enabling is enough: WebRTC then takes the session itself, and gives it back when the call's sound stops.
      guard rtc.useManualAudio, !rtc.isAudioEnabled else { return }
      rtc.isAudioEnabled = true
    }
  }

  /// On hold, neither side is heard.
  func setHeld(_ held: Bool) {
    self.held = held
    applySound()
    if held { quiet() }
  }

  /// Nothing is heard right now (on hold, or the phone took the sound away): the levels say so at once, rather than
  /// stand where they were until the next reading that has sound in it.
  private func quiet() {
    guard levels != (0, 0) else { return }
    levels = (0, 0)
    send?(["event": "levels", "mic": 0, "voice": 0])
  }

  private func applySound() {
    microphone?.isEnabled = open && !held
    for peer in peers.values { peer.setVoice(!held) }
  }

  // MARK: The engine's requests

  func handle(_ body: [String: Any]) {
    guard let op = body["op"] as? String else { return }
    let id = body["peer"] as? Int ?? 0
    let request = body["request"] as? Int
    switch op {
    case "open":
      connect(id, channel: body["channel"] as? String ?? "events")
    case "offer":
      guard let peer = peers[id] else { return reply(request, error: "The call couldn't connect.") }
      peer.offer { [weak self] result in
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            switch result {
            case .success(let sdp): self?.reply(request, value: sdp)
            case .failure(let error): self?.reply(request, error: error.localizedDescription)
            }
          }
        }
      }
    case "answer":
      guard let peer = peers[id], let sdp = body["sdp"] as? String else {
        return reply(request, error: "The call couldn't connect.")
      }
      peer.answer(sdp) { [weak self] error in
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            if let error { self?.reply(request, error: error) } else { self?.reply(request, value: NSNull()) }
          }
        }
      }
    case "send":
      if let text = body["data"] as? String { peers[id]?.send(text) }
    case "close":
      close(id)
    case "microphone":
      open = body["enabled"] as? Bool ?? true
      applySound()
    case "silence":
      for peer in peers.values { peer.setVoice(false) }
    case "chime":
      play(up: body["direction"] as? String == "up")
    default:
      break
    }
  }

  private func reply(_ request: Int?, value: Any) {
    guard let request else { return }
    send?(["reply": request, "ok": true, "value": value])
  }

  private func reply(_ request: Int?, error: String) {
    guard let request else { return }
    send?(["reply": request, "ok": false, "error": error])
  }

  private func connect(_ id: Int, channel: String) {
    let microphone = microphone ?? {
      let none = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
      let track = Self.factory.audioTrack(with: Self.factory.audioSource(with: none), trackId: "microphone")
      self.microphone = track
      return track
    }()
    microphone.isEnabled = open && !held
    let peer = Peer(factory: Self.factory, microphone: microphone, channel: channel) { [weak self] event in
      DispatchQueue.main.async { MainActor.assumeIsolated { self?.happened(id, event) } }
    }
    guard let peer else {
      send?(["peer": id, "event": "connection", "state": "failed"])
      return
    }
    // A connection made while the call is on hold (the call moved to another Bot meanwhile) is on hold too.
    peer.setVoice(!held)
    peers[id] = peer
    if meter == nil {
      let timer = Timer(timeInterval: 0.06, repeats: true) { [weak self] _ in
        MainActor.assumeIsolated { self?.measure() }
      }
      RunLoop.main.add(timer, forMode: .common)
      meter = timer
    }
  }

  private func close(_ id: Int) {
    // Closing a connection waits on its threads: not on the main one, where the call's bar is saying goodbye.
    if let peer = peers.removeValue(forKey: id) { DispatchQueue.global(qos: .userInitiated).async { peer.close() } }
    heard[id] = nil
    // A reading that was out on this connection may never come back.
    reading = false
    guard peers.isEmpty else { return }
    meter?.invalidate()
    meter = nil
    // The next connection gets a fresh microphone. Whether it's muted or on hold is the call's to say, and stays as
    // it is: a call that reconnects while muted comes back muted.
    microphone = nil
  }

  /// Closes everything: the engine is gone, or the phone dropped its calls.
  func reset() {
    for id in Array(peers.keys) { close(id) }
  }

  private func happened(_ id: Int, _ event: Peer.Event) {
    // A connection the engine has closed has nothing more to say.
    guard peers[id] != nil else { return }
    var message: [String: Any] = ["peer": id, "event": event.name]
    if let state = event.state { message["state"] = state }
    if let text = event.text { message[event.name == "local" ? "sdp" : "data"] = text }
    send?(message)
  }

  // MARK: Levels

  /// How loud each side has been since the last reading, from the newest connection.
  private func measure() {
    // With the app out of sight nothing draws the levels; the engine still listens to them, at a slower pace.
    ticks += 1
    guard UIApplication.shared.applicationState == .active || ticks % 3 == 0 else { return }
    guard !reading, let id = peers.keys.max(), let peer = peers[id] else { return }
    // Asking a connection for its statistics waits on its threads, and while it is being set up (the microphone and
    // speaker opening) they can be busy for a while: asked from here that wait would be the whole app's. So it is asked
    // elsewhere, one reading at a time.
    reading = true
    DispatchQueue.global(qos: .userInitiated).async {
      peer.sound { [weak self] sound in
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            self?.reading = false
            self?.measured(id, sound)
          }
        }
      }
    }
  }

  private func measured(_ id: Int, _ sound: Peer.Sound) {
    guard peers[id] != nil else { return }
    defer { heard[id] = sound }
    guard let last = heard[id] else { return }
    func level(_ energy: Double, _ seconds: Double) -> Double? {
      // Stats are cached for a moment: a reading with no new sound in it says nothing.
      seconds > 0.001 ? (max(0, energy) / seconds).squareRoot() * Self.levelScale : nil
    }
    var mic = level(sound.micEnergy - last.micEnergy, sound.micSeconds - last.micSeconds)
    var voice = level(sound.voiceEnergy - last.voiceEnergy, sound.voiceSeconds - last.voiceSeconds)
    guard mic != nil || voice != nil else {
      // No sound is coming through at all (the phone has it, for another call): that's silence, not the last level.
      if Date().timeIntervalSince(soundAt) > 0.3 { quiet() }
      return
    }
    soundAt = Date()
    // The readings are of what was captured and decoded. What isn't passed on isn't shown: a muted microphone, and
    // either side of a call on hold.
    if !open || held { mic = 0 }
    if held { voice = 0 }
    levels = (mic ?? levels.mic, voice ?? levels.voice)
    send?(["event": "levels", "mic": levels.mic, "voice": levels.voice])
  }

  private var levels: (mic: Double, voice: Double) = (0, 0)

  // MARK: Chimes

  /// An `AVAudioPlayer` on its way to the audio queue.
  private struct Chime: @unchecked Sendable {
    let player: AVAudioPlayer
  }

  /// Two soft notes: up as the call connects, down as it ends (the same two the desktop plays).
  private func play(up: Bool) {
    // A call the phone has plays nothing until the phone has handed it the audio session: a sound before that would
    // take the session for itself.
    // And nothing as it ends: the phone is taking the session back, and a sound then would take it again.
    let rtc = RTCAudioSession.sharedInstance()
    guard !rtc.useManualAudio || (up && rtc.isAudioEnabled) else { return }
    let rate = 44_100.0
    let notes = up ? [659.25, 987.77] : [987.77, 659.25]
    var samples = [Int16](repeating: 0, count: Int(rate * 0.36))
    for (index, frequency) in notes.enumerated() {
      let start = 0.02 + Double(index) * 0.12
      for offset in 0..<Int(rate * 0.2) {
        let t = Double(offset) / rate
        let frame = Int((start + t) * rate)
        guard frame < samples.count else { break }
        // A quick rise, then a long fall to nothing.
        let gain = t < 0.015 ? 0.12 * t / 0.015 : 0.12 * pow(0.0001 / 0.12, (t - 0.015) / 0.165)
        let value = Double(samples[frame]) + sin(2 * .pi * frequency * t) * gain * 32_767
        samples[frame] = Int16(max(-32_767, min(32_767, value)))
      }
    }
    var wave = Data()
    func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { wave.append(contentsOf: $0) } }
    let bytes = UInt32(samples.count * 2)
    wave.append(contentsOf: Array("RIFF".utf8))
    append(36 + bytes)
    wave.append(contentsOf: Array("WAVEfmt ".utf8))
    append(UInt32(16))
    append(UInt16(1))
    append(UInt16(1))
    append(UInt32(rate))
    append(UInt32(rate) * 2)
    append(UInt16(2))
    append(UInt16(16))
    wave.append(contentsOf: Array("data".utf8))
    append(bytes)
    for sample in samples { append(sample) }
    guard let player = try? AVAudioPlayer(data: wave, fileTypeHint: AVFileType.wav.rawValue) else { return }
    let chime = Chime(player: player)
    self.chime = chime
    Self.audio.async { chime.player.play() }
  }
}

/// One connection to the voice. WebRTC calls back on its own threads, so this stands outside the main actor and says
/// what happened through `emit`.
private final class Peer: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate, @unchecked Sendable {
  struct Event: Sendable {
    var name: String
    var state: String?
    var text: String?
  }
  /// What each side's sound has added up to so far (WebRTC's running totals).
  struct Sound: Sendable {
    var micEnergy = 0.0
    var micSeconds = 0.0
    var voiceEnergy = 0.0
    var voiceSeconds = 0.0
  }

  private let connection: RTCPeerConnection
  private let channel: RTCDataChannel
  private let emit: @Sendable (Event) -> Void
  private let lock = NSLock()
  private var voice: RTCMediaStreamTrack?
  private var voiceOn = true
  /// The offer's routes are all in: said once, when they stop coming (see `settle`).
  private var gathered = false
  private var settling: DispatchWorkItem?

  init?(
    factory: RTCPeerConnectionFactory, microphone: RTCAudioTrack, channel label: String,
    emit: @escaping @Sendable (Event) -> Void
  ) {
    let configuration = RTCConfiguration()
    configuration.sdpSemantics = .unifiedPlan
    // A phone changes networks mid-call (out of Wi-Fi range, onto another Wi-Fi). Routes gathered only at the start
    // can't include a network that turns up later; gathered throughout, the same call moves over to it by itself,
    // with no word to the far end needed. If it can't, the engine still redials as it does for any dead line.
    configuration.continualGatheringPolicy = .gatherContinually
    let none = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let connection = factory.peerConnection(with: configuration, constraints: none, delegate: nil) else {
      return nil
    }
    connection.add(microphone, streamIds: ["call"])
    // Events ride a data channel next to the audio; it must exist before the offer.
    guard let channel = connection.dataChannel(forLabel: label, configuration: RTCDataChannelConfiguration()) else {
      connection.close()
      return nil
    }
    self.connection = connection
    self.channel = channel
    self.emit = emit
    super.init()
    connection.delegate = self
    channel.delegate = self
  }

  /// Makes the offer and adopts it; the candidates follow as `local` events.
  func offer(_ done: @escaping @Sendable (Result<String, Error>) -> Void) {
    let none = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    connection.offer(for: none) { [connection] description, error in
      guard let description else { return done(.failure(error ?? CocoaError(.featureUnsupported))) }
      connection.setLocalDescription(description) { error in
        if let error { done(.failure(error)) } else { done(.success(description.sdp)) }
      }
    }
  }

  func answer(_ sdp: String, _ done: @escaping @Sendable (String?) -> Void) {
    connection.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { error in
      done(error?.localizedDescription)
    }
  }

  func send(_ text: String) {
    channel.sendData(RTCDataBuffer(data: Data(text.utf8), isBinary: false))
  }

  /// Whether the voice is heard (not on hold, not hung up on).
  func setVoice(_ on: Bool) {
    lock.withLock {
      voiceOn = on
      voice?.isEnabled = on
    }
  }

  func close() {
    lock.withLock {
      settling?.cancel()
      settling = nil
      gathered = true
    }
    connection.delegate = nil
    channel.delegate = nil
    connection.close()
  }

  /// Gathering throughout the call never reports itself complete, and the engine holds its offer for that (or a second
  /// and a half). The offer is complete once routes stop turning up for a moment: on a phone they're all there within
  /// a few milliseconds.
  private func settle(after seconds: Double) {
    let work = DispatchWorkItem { [weak self] in self?.complete() }
    let waiting: Bool = lock.withLock {
      if gathered { return false }
      settling?.cancel()
      settling = work
      return true
    }
    if waiting { DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + seconds, execute: work) }
  }

  private func complete() {
    let first: Bool = lock.withLock {
      if gathered { return false }
      gathered = true
      settling = nil
      return true
    }
    guard first else { return }
    if let sdp = connection.localDescription?.sdp { emit(Event(name: "local", text: sdp)) }
    emit(Event(name: "gathering", state: "complete"))
  }

  func sound(_ done: @escaping @Sendable (Sound) -> Void) {
    connection.statistics { report in
      var sound = Sound()
      for entry in report.statistics.values where entry.values["kind"] as? String == "audio" {
        let energy = (entry.values["totalAudioEnergy"] as? NSNumber)?.doubleValue ?? 0
        let seconds = (entry.values["totalSamplesDuration"] as? NSNumber)?.doubleValue ?? 0
        if entry.type == "media-source" {
          sound.micEnergy = energy
          sound.micSeconds = seconds
        } else if entry.type == "inbound-rtp" {
          sound.voiceEnergy = energy
          sound.voiceSeconds = seconds
        }
      }
      done(sound)
    }
  }

  // MARK: RTCPeerConnectionDelegate

  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
    let state: String
    switch newState {
    case .new: state = "new"
    case .connecting: state = "connecting"
    case .connected: state = "connected"
    case .disconnected: state = "disconnected"
    case .failed: state = "failed"
    case .closed: state = "closed"
    @unknown default: state = "new"
    }
    emit(Event(name: "connection", state: state))
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {
    // The offer as it stands, then the state: by "complete" the engine has every candidate.
    switch newState {
    case .gathering:
      if let sdp = peerConnection.localDescription?.sdp { emit(Event(name: "local", text: sdp)) }
      emit(Event(name: "gathering", state: "gathering"))
      settle(after: 0.3)
    case .complete: complete()
    case .new: break
    @unknown default: break
    }
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    // The engine sends its offer after a short wait whether or not gathering is done: keep what it has current.
    if let sdp = peerConnection.localDescription?.sdp { emit(Event(name: "local", text: sdp)) }
    settle(after: 0.15)
  }

  func peerConnection(
    _ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams mediaStreams: [RTCMediaStream]
  ) {
    guard let track = rtpReceiver.track, track.kind == kRTCMediaStreamTrackKindAudio else { return }
    lock.withLock {
      voice = track
      track.isEnabled = voiceOn
    }
    emit(Event(name: "track"))
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

  // MARK: RTCDataChannelDelegate

  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    switch dataChannel.readyState {
    case .open: emit(Event(name: "channel", state: "open"))
    case .closed: emit(Event(name: "channel", state: "closed"))
    default: break
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    guard !buffer.isBinary, let text = String(data: buffer.data, encoding: .utf8) else { return }
    emit(Event(name: "message", text: text))
  }
}
