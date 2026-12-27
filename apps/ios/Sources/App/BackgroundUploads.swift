import Foundation
import UIKit

/// Uploads that carry on while the app is away. iOS suspends the app seconds after it leaves
/// the screen; a background `URLSession` task keeps running in the system, survives the app
/// being closed, and wakes the app when it finishes.
///
/// One task sends the rest of one file as a single request. The server keeps what arrives even
/// if that request is cut off, so the app continues from there when it is back.
@MainActor
final class BackgroundUploads: NSObject {
  /// Travels with the task as its description, so a later launch knows what the task is for.
  struct Ticket: Codable, Sendable, Equatable {
    var fileID: String
    /// The account the file belongs to (`AppStore.systemScope`).
    var scope: String
    /// Where in the file the request's body starts.
    var offset: Int
    /// Names this task, so the answer of one the app has since replaced is ignored.
    var attempt: String
  }
  struct Outcome: Sendable {
    var ticket: Ticket
    var status: Int
    var data: Data
    var error: Error?
  }

  static let shared = BackgroundUploads()
  static let identifier = (Bundle.main.bundleIdentifier ?? "sh.openteam.app") + ".uploads"

  private var progress: (@MainActor (Ticket, Int64) -> Void)?
  private var restarted: (@MainActor (Ticket) -> Void)?
  private var finish: (@MainActor (Outcome) -> Void)?
  private var settled: (@MainActor () async -> Void)?
  /// Outcomes that arrived before an account was ready to take them.
  private var waiting: [Outcome] = []
  /// iOS's handler for the wake-up in progress; calling it lets iOS suspend the app again.
  private var systemCompletion: (() -> Void)?
  /// Restores the saved account when iOS launches the app, with no window, for finished uploads.
  var wake: (@MainActor () -> Void)?
  /// Whether the app is running with nothing on screen, as when iOS launched it for uploads.
  static var appIsOffScreen: Bool { UIApplication.shared.applicationState == .background }
  /// How long iOS's handler may wait for the finished files' messages to be sent.
  static let settleLimit: Duration = .seconds(20)
  private let received = Received()
  private var made: URLSession?

  private var session: URLSession {
    if let made { return made }
    let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifier)
    configuration.httpShouldSetCookies = false
    configuration.httpCookieAcceptPolicy = .never
    configuration.urlCache = nil
    configuration.isDiscretionary = false
    configuration.sessionSendsLaunchEvents = true
    configuration.allowsCellularAccess = true
    // The server drops an upload nobody has touched for a day.
    configuration.timeoutIntervalForResource = 24 * 60 * 60
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    made = session
    return session
  }

  /// Where the bytes still to send are copied: a background task can only send a whole file.
  nonisolated static func remainderURL(attempt: String, in directory: URL) -> URL {
    directory.appendingPathComponent(attempt + ".rest")
  }
  /// Removes copies no task uses any more (iOS cancels tasks when the app is force-quit).
  nonisolated static func removeRemainders(in directory: URL, except attempts: Set<String>) {
    let files = (try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)) ?? []
    for file in files where file.pathExtension == "rest"
      && !attempts.contains(file.deletingPathExtension().lastPathComponent)
    {
      try? FileManager.default.removeItem(at: file)
    }
  }

  /// Connects the account that is signed in. Outcomes that arrived earlier are delivered now.
  func attach(
    progress: @escaping @MainActor (Ticket, Int64) -> Void,
    restarted: @escaping @MainActor (Ticket) -> Void,
    finish: @escaping @MainActor (Outcome) -> Void,
    settled: @escaping @MainActor () async -> Void
  ) {
    self.progress = progress
    self.restarted = restarted
    self.finish = finish
    self.settled = settled
    _ = session
    let pending = waiting
    waiting = []
    for outcome in pending { finish(outcome) }
  }

  /// Forgets the attached account, which is how a new launch starts. Outcomes wait until the
  /// next `attach`.
  func detach() {
    progress = nil
    restarted = nil
    finish = nil
    settled = nil
  }

  func start(_ request: URLRequest, body: URL, ticket: Ticket) {
    var request = request
    // The system tries a request again by itself when it stops moving for this long.
    request.timeoutInterval = 60
    let task = session.uploadTask(with: request, fromFile: body)
    task.taskDescription = Self.describe(ticket, body: body)
    task.resume()
  }

  /// The uploads the system is still running.
  func running() async -> [Ticket] {
    await session.allTasks.compactMap { task in
      task.state == .running || task.state == .suspended ? Self.ticket(task) : nil
    }
  }

  func cancel(fileID: String) {
    waiting.removeAll { $0.ticket.fileID == fileID }
    session.getAllTasks { tasks in
      for task in tasks where Self.ticket(task)?.fileID == fileID { task.cancel() }
    }
  }
  func cancel(attempt: String) {
    waiting.removeAll { $0.ticket.attempt == attempt }
    session.getAllTasks { tasks in
      for task in tasks where Self.ticket(task)?.attempt == attempt { task.cancel() }
    }
  }

  /// iOS woke (or launched) the app because uploads finished.
  func handleEvents(identifier: String, completion: @escaping () -> Void) {
    guard identifier == Self.identifier else {
      completion()
      return
    }
    systemCompletion = completion
    // With no account attached yet, the app was launched for this: have it restored now, so
    // the outcomes that follow reach it.
    if finish == nil { wake?() }
    _ = session
  }

  private struct Description: Codable {
    var ticket: Ticket
    /// The copied remainder to delete when the task ends; nil when the body is the file itself.
    var remainder: String?
  }
  nonisolated private static func describe(_ ticket: Ticket, body: URL) -> String? {
    let remainder = body.pathExtension == "rest" ? body.path : nil
    return (try? JSONEncoder().encode(Description(ticket: ticket, remainder: remainder)))
      .map { String(decoding: $0, as: UTF8.self) }
  }
  nonisolated private static func description(_ task: URLSessionTask) -> Description? {
    task.taskDescription.flatMap { try? JSONDecoder().decode(Description.self, from: Data($0.utf8)) }
  }
  nonisolated private static func ticket(_ task: URLSessionTask) -> Ticket? {
    description(task)?.ticket
  }

  private func deliver(_ outcome: Outcome) {
    if let finish { finish(outcome) } else { waiting.append(outcome) }
  }
  private func eventsFinished() async {
    guard let completion = systemCompletion else {
      await settled?()
      return
    }
    systemCompletion = nil
    // Messages whose files just finished are sent before iOS suspends the app again. iOS's
    // handler is not kept waiting on them for long: sending holds background time of its own.
    var called = false
    let finished: @MainActor () -> Void = {
      guard !called else { return }
      called = true
      completion()
    }
    let limit = Task { @MainActor in
      try? await Task.sleep(for: Self.settleLimit)
      if !Task.isCancelled { finished() }
    }
    await settled?()
    limit.cancel()
    finished()
  }
}

extension BackgroundUploads: URLSessionDataDelegate {
  nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64, totalBytesExpectedToSend: Int64
  ) {
    guard let ticket = Self.ticket(task) else { return }
    // Fewer bytes than before: the system started the request over.
    let again = received.sent(task.taskIdentifier, totalBytesSent)
    Task { @MainActor in
      if again { self.restarted?(ticket) } else { self.progress?(ticket, totalBytesSent) }
    }
  }
  nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    received.append(dataTask.taskIdentifier, data)
  }
  /// Only the selected server receives the token. (iOS follows redirects of a background task
  /// without asking once the app is suspended; the server sends none for uploads.)
  nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
  ) async -> URLRequest? { nil }
  nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    let data = received.take(task.taskIdentifier)
    guard let description = Self.description(task) else { return }
    if let remainder = description.remainder {
      try? FileManager.default.removeItem(atPath: remainder)
    }
    let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
    let outcome = Outcome(ticket: description.ticket, status: status, data: data, error: error)
    Task { @MainActor in self.deliver(outcome) }
  }
  nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    Task { @MainActor in await self.eventsFinished() }
  }
}

/// Response bodies and byte counts of running tasks, written on URLSession's queue.
private final class Received: @unchecked Sendable {
  private let lock = NSLock()
  private var bodies: [Int: Data] = [:]
  private var counts: [Int: Int64] = [:]
  func append(_ task: Int, _ data: Data) {
    lock.withLock {
      // An upload's answer is a few hundred bytes; anything larger is not ours to keep.
      guard (bodies[task]?.count ?? 0) + data.count <= 64 * 1024 else { return }
      bodies[task, default: Data()].append(data)
    }
  }
  /// Records the bytes a task has sent. True when the count went back.
  func sent(_ task: Int, _ bytes: Int64) -> Bool {
    lock.withLock {
      let before = counts[task] ?? 0
      counts[task] = bytes
      return bytes < before
    }
  }
  func take(_ task: Int) -> Data {
    lock.withLock {
      counts[task] = nil
      return bodies.removeValue(forKey: task) ?? Data()
    }
  }
}
