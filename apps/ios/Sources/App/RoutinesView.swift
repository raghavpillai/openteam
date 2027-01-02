import SwiftUI

// API timestamps/status keys are transport values, not labels for the native UI.
private func routineDate(_ value: String) -> Date? {
  ISO8601DateFormatter().date(from: value)
    ?? ISO8601DateFormatter.fractional.date(from: value)
}

private func routineStatus(_ value: String) -> String {
  switch value {
  case "queued": "Waiting to run"
  default: value.replacingOccurrences(of: "_", with: " ").capitalized
  }
}

private let routineSetupPrompt = "What's a routine and how do I set one up?"
private let routineSecondaryText = NativePalette.color("595960", "B6B6BE")

struct ProfileRoutinesView: View {
  @Environment(AppStore.self) private var store
  let ownerID: String
  let isGroup: Bool
  @State private var routines: [Routine] = []
  @State private var loading = true
  @State private var failure: String?
  var refreshID: Int
  var onRoutinePrompt: (String) -> Void
  var onOpen: (Routine) -> Void
  private var path: String {
    "/api/v0/\(isGroup ? "channels" : "bots")/\(API.segment(ownerID))/routines"
  }
  var body: some View {
    Section {
      if loading {
        LoadingOrbLabel(title: "Loading routines…")
      } else if let failure {
        InlineFailure(message: failure) { Task { await load() } }
      } else if routines.isEmpty {
        Text("No routines yet").foregroundStyle(routineSecondaryText)
      }
      ForEach(routines.prefix(3)) { routine in
        Button {
          onOpen(routine)
        } label: {
          HStack(spacing: 10) {
            RoutineRowLabel(routine: routine)
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.footnote).foregroundStyle(NativePalette.faint)
              .accessibilityHidden(true)
          }
        }.accessibilityIdentifier("routine-open-\(routine.id)")
      }
      Button("Create a routine", systemImage: "plus") { onRoutinePrompt(routineSetupPrompt) }
        .foregroundStyle(NativePalette.link).accessibilityIdentifier("routine-create-in-chat")
    } header: {
      HStack {
        Text("Routines").font(.footnote.weight(.semibold)).foregroundStyle(routineSecondaryText)
        Spacer()
        if !routines.isEmpty {
          NavigationLink {
            RoutinesView(ownerID: ownerID, isGroup: isGroup, onRoutinePrompt: onRoutinePrompt)
          } label: {
            Text("See all").font(.footnote.weight(.medium)).foregroundStyle(NativePalette.link)
              .frame(minHeight: 44)
          }.accessibilityLabel("See all routines").accessibilityIdentifier("routine-see-all")
        }
      }
        .listRowInsets(EdgeInsets(top: 4, leading: 18, bottom: 6, trailing: 18))
    }.listRowBackground(NativePalette.assistant)
      .task(id: refreshID) { await load() }
  }

  private func load() async {
    loading = true
    defer { loading = false }
    do {
      routines = try await store.fetch(path, as: [Routine].self)
      failure = nil
    } catch { if !UserFacingError.isCancelled(error) { failure = UserFacingError.message(error) } }
  }
}

struct RoutinesView: View {
  @Environment(AppStore.self) private var store
  let ownerID: String
  let isGroup: Bool
  @State private var routines: [Routine] = []
  let onRoutinePrompt: (String) -> Void
  @State private var pendingRoutinePrompt: String?
  @State private var editing: Routine?
  @State private var failure: String?
  @State private var changing: Set<String> = []
  @State private var loading = true
  var path: String { "/api/v0/\(isGroup ? "channels" : "bots")/\(API.segment(ownerID))/routines" }
  var body: some View {
    NativeList {
      if loading { LoadingOrbLabel(title: "Loading routines…") }
      if let failure { InlineFailure(message: failure) { Task { await load() } } }
      ForEach(routines) { routine in
        Button {
          editing = routine
        } label: {
          RoutineRowLabel(routine: routine, showsNextRun: true)
        }.accessibilityIdentifier("routine-open-\(routine.id)")
          .swipeActions(edge: .trailing, allowsFullSwipe: false) {
          Button(routine.enabled ? "Pause" : "Resume") {
            Task {
              guard !changing.contains(routine.id) else { return }
              changing.insert(routine.id)
              defer { changing.remove(routine.id) }
              await store.mutate(
                "/api/v0/routines/\(API.segment(routine.id))/\(routine.enabled ? "pause" : "resume")",
                body: .object([
                  "expectedRevision": .number(Double(routine.revision)),
                  "clientId": .string(UUID().uuidString),
                ]))
              await load()
            }
          }.tint(NativePalette.warning).disabled(changing.contains(routine.id))
        }
      }
      if routines.isEmpty, failure == nil, !loading {
        ContentUnavailableView(
          "No routines yet", systemImage: "clock.arrow.circlepath",
          description: Text("Ask in chat to set up recurring work."))
      }
    }.navigationTitle("Routines")
      .toolbar {
        Button("Create a routine", systemImage: "plus") { onRoutinePrompt(routineSetupPrompt) }
          .accessibilityIdentifier("routine-create-in-chat")
      }
      .task { await load() }.refreshable { await load() }
      .sheet(item: $editing, onDismiss: {
        if let prompt = pendingRoutinePrompt {
          pendingRoutinePrompt = nil
          onRoutinePrompt(prompt)
        } else {
          Task { await load() }
        }
      }) { routine in
        RoutineDetails(routine: routine) { prompt in
          pendingRoutinePrompt = prompt
          editing = nil
        }
      }
  }
  func load() async {
    loading = true
    defer { loading = false }
    do {
      routines = try await store.fetch(path, as: [Routine].self)
      failure = nil
    } catch { if !UserFacingError.isCancelled(error) { failure = UserFacingError.message(error) } }
  }
}
private struct RoutineRowLabel: View {
  let routine: Routine
  var showsNextRun = false

  var body: some View {
    let icon = routine.enabled
      ? (routine.iMessageTriggers.isEmpty ? "clock.arrow.circlepath" : "message")
      : "pause.circle"
    HStack(spacing: 12) {
      Image(systemName: icon)
        .font(.body.weight(.medium))
        .foregroundStyle(routineSecondaryText)
        .frame(width: 22)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text(routine.name).font(.headline).foregroundStyle(NativePalette.text)
        Text(routine.scheduleSummary)
          .font(.subheadline)
          .foregroundStyle(routineSecondaryText)
          .lineLimit(2)
        if !routine.enabled {
          Text("Paused").font(.caption.weight(.medium)).foregroundStyle(routineSecondaryText)
        } else if showsNextRun, let next = routine.nextRunAt, let date = routineDate(next) {
          Text("Next run \(date.formatted(date: .abbreviated, time: .shortened))")
            .font(.caption).foregroundStyle(routineSecondaryText)
        }
      }
    }
    .accessibilityElement(children: .combine)
  }
}

private struct RoutineIMessageTriggerRow: View {
  let trigger: RoutineIMessageTrigger
  let machines: [RoutineIMessageMachine]?

  var body: some View {
    let machine = machines?.first { $0.machineId == trigger.machineId }
    VStack(alignment: .leading, spacing: 10) {
      Label(trigger.hasFilters ? "Incoming iMessage" : "Any incoming iMessage", systemImage: "message")
        .font(.subheadline.weight(.semibold))
      field("Mac", machine?.label ?? trigger.machineId)
      if machine?.supportsIncomingIMessages == false {
        Text("Update OpenTeam on this Mac to receive iMessages.")
          .font(.caption).foregroundStyle(routineSecondaryText)
      } else if machines != nil && machine == nil {
        Text("This Mac isn’t registered on this server.")
          .font(.caption).foregroundStyle(routineSecondaryText)
      }
      if !trigger.senders.isEmpty {
        field("From", trigger.senders.joined(separator: ", "))
      }
      if !trigger.phrase.isEmpty {
        field("Contains", trigger.phrase)
      }
      if !trigger.chatGuid.isEmpty {
        DisclosureGroup {
          Text(trigger.chatGuid).font(.caption.monospaced()).textSelection(.enabled)
            .accessibilityIdentifier("routine-imessage-chat-identifier")
        } label: {
          Text("Chat identifier").font(.caption).foregroundStyle(routineSecondaryText)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.vertical, 2)
  }

  private func field(_ title: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title).font(.caption).foregroundStyle(routineSecondaryText)
      Text(value).font(.subheadline).textSelection(.enabled)
    }
    .accessibilityElement(children: .combine)
  }
}

struct RoutineDetails: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State var routine: Routine
  let onRoutinePrompt: (String) -> Void
  @State private var deleting = false
  @State private var changing = false
  @State private var executions: [JSON] = []
  @State private var failure: String?
  @State private var running = false
  @State private var runRequestID = UUID().uuidString
  @State private var runFailure: String?
  @State private var historyFailure: String?
  @State private var historyLoading = false

  private var runInProgress: Bool {
    running || executions.contains { ["queued", "running"].contains($0["status"].string) }
  }

  var body: some View {
    NavigationStack {
      NativeForm {
        if let failure { Section { InlineFailure(message: failure) } }
        Section {
          VStack(alignment: .leading, spacing: 5) {
            Text(routine.name).font(.headline)
            if routine.iMessageTriggers.isEmpty {
              Text(routine.scheduleSummary).font(.subheadline).foregroundStyle(routineSecondaryText)
            } else if !routine.otherTriggerSummaries.isEmpty {
              Text(routine.otherTriggerSummaries.joined(separator: " · "))
                .font(.subheadline).foregroundStyle(routineSecondaryText)
            }
          }
        }
        if !routine.iMessageTriggers.isEmpty {
          Section(routine.iMessageTriggers.count == 1 ? "Trigger" : "iMessage triggers") {
            ForEach(Array(routine.iMessageTriggers.enumerated()), id: \.offset) { _, trigger in
              RoutineIMessageTriggerRow(trigger: trigger, machines: routine.iMessageMachines)
            }
          }
        }
        if routine.hasWebhookTrigger {
          RoutineWebhookRows(routineID: routine.id)
        }
        Section("Instructions") { Text(routine.prompt) }
        Section {
          Toggle("Active", isOn: Binding(
            get: { routine.enabled }, set: { enabled in Task { await setEnabled(enabled) } }
          )).disabled(changing)
          Button("Run now", systemImage: "play") {
            Task { await runNow() }
          }.disabled(runInProgress || changing)
          if let runFailure { InlineFailure(message: runFailure) { Task { await runNow() } } }
        }
        Section("Recent runs") {
          if historyLoading && executions.isEmpty { LoadingOrbLabel(title: "Loading recent runs…") }
          if let historyFailure {
            InlineFailure(message: historyFailure) { Task { await history() } }
          }
          if !historyLoading && executions.isEmpty && historyFailure == nil {
            Text("No runs yet").foregroundStyle(routineSecondaryText)
          }
          ForEach(Array(executions.enumerated()), id: \.offset) { _, execution in
            VStack(alignment: .leading, spacing: 4) {
              Text(routineStatus(execution["status"].string)).font(.headline)
              if let date = routineDate(execution["createdAt"].string) {
                Text(date.formatted(date: .abbreviated, time: .shortened))
                  .font(.caption).foregroundStyle(routineSecondaryText)
              }
            }
          }
        }
        Section {
          Button("Delete routine", role: .destructive) { deleting = true }
            .foregroundStyle(NativePalette.widgetDanger).disabled(changing)
        }
      }
      .navigationTitle("Routine").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Done") { dismiss() }.accessibilityIdentifier("routine-detail-done")
        }
        ToolbarItem(placement: .primaryAction) {
          Button("Edit") {
            let folder = routine.folder.map { " (folder \($0))" } ?? ""
            onRoutinePrompt("Change the routine “\(routine.name)”\(folder) so it ")
          }.accessibilityIdentifier("routine-edit-in-chat")
        }
      }
      .task { await history() }
      .task(id: runInProgress) {
        while runInProgress, !Task.isCancelled {
          do {
            try await Task.sleep(for: .seconds(1.5))
            await history()
          } catch { return }
        }
      }
      .confirmationDialog("Delete this routine?", isPresented: $deleting, titleVisibility: .visible) {
        Button("Delete", role: .destructive) {
          Task {
            if await store.mutate(
              "/api/v0/routines/\(API.segment(routine.id))", method: "DELETE",
              body: .object(controlBody), successFeedback: .success, feedbackSource: "routine.delete"
            ) != nil { dismiss() }
          }
        }
      }
    }
  }

  private var controlBody: [String: JSON] {
    ["expectedRevision": .number(Double(routine.revision)), "clientId": .string(UUID().uuidString)]
  }

  private func setEnabled(_ enabled: Bool) async {
    guard !changing, enabled != routine.enabled else { return }
    changing = true
    failure = nil
    defer { changing = false }
    let action = enabled ? "resume" : "pause"
    do {
      routine = try await store.request(
        "/api/v0/routines/\(API.segment(routine.id))/\(action)", method: "POST",
        body: .object(controlBody)).decode(Routine.self)
    } catch {
      if !UserFacingError.isCancelled(error) { failure = UserFacingError.message(error) }
    }
  }

  func history() async {
    guard !historyLoading else { return }
    historyLoading = true
    defer { historyLoading = false }
    do {
      executions =
        try await store.request(
          "/api/v0/routines/\(API.segment(routine.id))/executions", query: ["limit": "20"]
        ).array
      historyFailure = nil
    } catch {
      if !UserFacingError.isCancelled(error) { historyFailure = UserFacingError.message(error) }
    }
  }
  func runNow() async {
    guard !running, !changing else { return }
    running = true
    runFailure = nil
    defer { running = false }
    do {
      let execution = try await store.request(
        "/api/v0/routines/\(API.segment(routine.id))/test", method: "POST",
        body: .object(["clientId": .string(runRequestID)]))
      // Preserve the accepted receipt even if the history refresh is unavailable.
      executions.removeAll { $0["id"] == execution["id"] }
      executions.insert(execution, at: 0)
      NativeHaptics.play(.light, source: "routine.run")
      runRequestID = UUID().uuidString
      await history()
    } catch {
      // Reuse this request's ID after an uncertain response so retry cannot start it twice.
      if !UserFacingError.isCancelled(error) {
        NativeHaptics.failure(error, source: "routine.run")
        runFailure = UserFacingError.message(error)
      }
    }
  }
}

private struct RoutineWebhookRows: View {
  @Environment(AppStore.self) private var store
  let routineID: String
  @State private var webhook: JSON?
  @State private var error: String?
  @State private var copied: String?
  @State private var changing = false
  @State private var rotate = false

  private var path: String { "/api/v0/routines/\(API.segment(routineID))/webhook" }
  private var mode: String { webhook?["mode"].string ?? "url" }

  var body: some View {
    Section("Webhook delivery") {
      rows
    }.task {
      while !Task.isCancelled {
        await refresh()
        do { try await Task.sleep(for: .seconds(3)) } catch { return }
      }
    }
  }

  @ViewBuilder private var rows: some View {
    if let webhook, !webhook["url"].string.isEmpty {
      let urlCopied = copied == "Webhook URL copied"
      Button(urlCopied ? "Webhook URL copied" : "Copy webhook URL", systemImage: urlCopied ? "checkmark" : "doc.on.doc") {
        UIPasteboard.general.string = webhook["url"].string
        copied = "Webhook URL copied"
      }.accessibilityIdentifier("routine-copy-webhook-url")
      if !webhook["signingKey"].string.isEmpty {
        let keyCopied = copied == "Signing key copied"
        Button(keyCopied ? "Signing key copied" : "Copy signing key", systemImage: keyCopied ? "checkmark" : "key") {
          UIPasteboard.general.string = webhook["signingKey"].string
          copied = "Signing key copied"
        }
      }
      let delivery = webhook["lastDelivery"]
      Text(delivery == .null ? "Waiting for first delivery" : "Last delivery · \(deliveryLabel(delivery))")
        .font(.subheadline).foregroundStyle(routineSecondaryText)
      if delivery == .null {
        Text("Send a POST from your sending app to verify delivery.")
          .font(.footnote).foregroundStyle(routineSecondaryText)
      } else if let hint = deliveryHint(delivery) {
        Text(hint).font(.footnote).foregroundStyle(routineSecondaryText)
      }
      Button(mode == "signed" ? "Rotate signing key" : "Rotate URL") { rotate = true }
        .disabled(changing)
        .confirmationDialog("Rotate webhook credentials?", isPresented: $rotate) {
          Button("Rotate", role: .destructive) { Task { await refresh(rotating: true) } }
        } message: {
          Text("Update the sending service after rotating its credentials.")
        }
    } else if let error {
      InlineFailure(message: error) { Task { await refresh() } }
    } else if webhook == nil {
      LoadingOrbLabel(title: "Loading webhook…")
    } else {
      Text("Connect webhook delivery in desktop Settings → Server.")
        .foregroundStyle(routineSecondaryText)
    }
    if let webhook, !webhook["filterDescriptions"].array.isEmpty {
      let filters = webhook["filterDescriptions"].array.map(\.string)
      VStack(alignment: .leading, spacing: 3) {
        Text(filters.count == 1 ? "Run only when" : "Run when any of these rules match")
          .font(.footnote).foregroundStyle(routineSecondaryText)
        ForEach(filters.indices, id: \.self) { index in
          Text(filters[index]).font(.subheadline)
        }
      }
    }
    if let webhook, !webhook["recentDeliveries"].array.isEmpty {
      let history = webhook["recentDeliveries"].array
      DisclosureGroup("Delivery history") {
        ForEach(history.indices, id: \.self) { index in
          let delivery = history[index]
          VStack(alignment: .leading, spacing: 3) {
            Text(deliveryLabel(delivery)).font(.subheadline)
            if let date = routineDate(delivery["at"].string) {
              Text(date.formatted(date: .abbreviated, time: .shortened))
                .font(.footnote).foregroundStyle(routineSecondaryText)
            }
            if delivery["previousCredentials"].bool {
              Text("Previous credentials").font(.footnote).foregroundStyle(routineSecondaryText)
            }
            if let hint = deliveryHint(delivery) {
              Text(hint).font(.footnote).foregroundStyle(routineSecondaryText)
            }
          }.padding(.vertical, 2)
        }
      }.accessibilityIdentifier("routine-webhook-delivery-history")
    }
    if webhook != nil, !((webhook?["url"].string ?? "").isEmpty), let error {
      InlineFailure(message: error) { Task { await refresh() } }
    }
  }

  private func refresh(rotating: Bool = false) async {
    guard !changing else { return }
    if rotating { changing = true }
    defer { if rotating { changing = false } }
    do {
      let response = if rotating {
        try await store.request(path, method: "POST", body: .object(["mode": .string(mode)]))
      } else {
        try await store.request(path)
      }
      if rotating || !changing {
        webhook = response
        if rotating { copied = nil }
        error = nil
      }
    } catch {
      if !UserFacingError.isCancelled(error) { self.error = UserFacingError.message(error) }
    }
  }

  private func deliveryLabel(_ delivery: JSON) -> String {
    switch (delivery["status"].string, delivery["runStatus"].string) {
    case ("filtered", _): "Filtered out"
    case ("paused", _): "Skipped while paused"
    case ("duplicate", _): "Duplicate retry"
    case ("failed", _):
      switch delivery["failure"].string {
      case "invalid_json": "Invalid JSON"
      case "body_too_large": "Body too large"
      case "routine_unavailable": "Routine unavailable"
      default: "Delivery failed"
      }
    case (_, "failed"): "Run failed"
    case (_, "completed"): "Completed"
    case (_, "running"): "Running"
    case (_, "cancelled"), (_, "skipped"): "Stopped"
    default: "Queued"
    }
  }

  private func deliveryHint(_ delivery: JSON) -> String? {
    switch (delivery["status"].string, delivery["failure"].string, delivery["runStatus"].string) {
    case ("filtered", _, _):
      switch delivery["filterReason"].string {
      case "field_missing": "The JSON was missing a field required by the trigger."
      case "value_mismatch": "A JSON field didn’t match the trigger’s expected value."
      default: "The JSON didn’t match this routine’s trigger."
      }
    case ("duplicate", _, _): "OpenTeam already accepted this event."
    case ("paused", _, _): "Resume the routine before resending."
    case ("failed", "invalid_json", _): "Send a valid JSON body or leave it empty."
    case ("failed", "body_too_large", _): "Send at most 32,000 bytes."
    case ("failed", "routine_unavailable", _): "Check the routine and its chat before resending."
    case ("failed", _, _): "Retry from the sending app with the same event ID."
    case (_, _, "failed"): "See Recent runs for details."
    default: nil
    }
  }
}
