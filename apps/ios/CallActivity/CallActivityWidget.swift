import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main struct CallActivityBundle: WidgetBundle {
  var body: some Widget { CallActivityWidget() }
}

/// The call outside the app. Like a phone call: who it is with, how long it has run, mute and hang up. It adds one
/// line only when there is something a caller can't hear: what the Bot's agent is working on, and when it lands.
struct CallActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: LiveCallActivityAttributes.self) { context in
      let state = Self.shown(context)
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 12) {
          CallFace(state: state, size: 44)
          CallTitle(state: state)
          Spacer(minLength: 8)
          CallButtons(state: state)
        }
        CallWork(state: state, inset: 44, gap: 12)
      }
      .padding(.horizontal, 16).padding(.vertical, 14)
      .widgetURL(state.link)
    } dynamicIsland: { context in
      let state = Self.shown(context)
      return DynamicIsland {
        // One row under the camera, as wide as the island: beside the camera a name has room for five letters.
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
              CallFace(state: state, size: 40)
              CallTitle(state: state)
              Spacer(minLength: 8)
              CallButtons(state: state)
            }
            CallWork(state: state, inset: 40, gap: 10)
          }
          .padding(.horizontal, 6).padding(.bottom, 4)
        }
      } compactLeading: {
        CallFace(state: state, size: 22)
      } compactTrailing: {
        CallMark(state: state)
      } minimal: {
        if state.muted && !state.over {
          Image(systemName: "mic.slash.fill").font(.system(size: 12, weight: .semibold)).foregroundStyle(.red)
        } else {
          CallFace(state: state, size: 22)
        }
      }
      .widgetURL(state.link)
      .keylineTint(.green)
    }
  }

  /// An activity the app has stopped vouching for (it was closed mid-call) shows as a finished call.
  private static func shown(_ context: ActivityViewContext<LiveCallActivityAttributes>)
    -> LiveCallActivityAttributes.ContentState
  {
    var state = context.state
    if context.isStale, !state.over {
      state.phase = .ended
      state.length = nil
    }
    return state
  }
}

/// The Bot's robot.
private struct CallFace: View {
  let state: LiveCallActivityAttributes.ContentState
  let size: CGFloat
  var body: some View {
    Group {
      if let image = RobotNotificationAvatar.image(icon: state.icon, color: state.color) {
        Image(uiImage: image).resizable().interpolation(.high).scaledToFit()
      } else {
        Image(systemName: "waveform").font(.system(size: size * 0.5, weight: .medium)).foregroundStyle(.green)
      }
    }
    .frame(width: size, height: size)
    .opacity(state.over ? 0.5 : 1)
    .accessibilityHidden(true)
  }
}

/// The Bot's name over the call's one line: the clock, unless there is something to say instead.
private struct CallTitle: View {
  let state: LiveCallActivityAttributes.ContentState
  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(state.botName).font(.system(size: 16, weight: .semibold)).lineLimit(1)
      Group {
        switch state.phase {
        case .connecting: Text("Connecting…")
        case .reconnecting: Text("Reconnecting…")
        case .ended: Text("Call ended" + (state.length.map { " · " + $0 } ?? ""))
        case .dropped: Text("Call dropped")
        case .live:
          if state.muted {
            Text("Muted").foregroundStyle(.red)
          } else {
            CallClock(startedAt: state.startedAt).foregroundStyle(.green)
          }
        }
      }
      .font(.system(size: 14, weight: .medium)).foregroundStyle(.secondary).lineLimit(1)
      .contentTransition(.opacity)
    }
    .accessibilityElement(children: .combine)
  }
}

/// How long the call has run. The system counts it, so it stays right with no updates from the app.
private struct CallClock: View {
  let startedAt: Date?
  /// Tight to its digits instead of the full width a timer text asks for.
  var snug = false
  var body: some View {
    if let startedAt {
      let clock = Text(timerInterval: startedAt...startedAt.addingTimeInterval(24 * 3600), countsDown: false)
        .monospacedDigit()
      if snug {
        // The width of the longest clock this could show before the app next refreshes it (once a minute).
        let seconds = Date().timeIntervalSince(startedAt)
        Text(seconds > 3500 ? "0:00:00" : seconds > 530 ? "00:00" : "0:00").monospacedDigit().hidden()
          .overlay(alignment: .trailing) { clock.multilineTextAlignment(.trailing) }
      } else {
        clock
      }
    } else {
      Text("0:00").monospacedDigit()
    }
  }
}

/// The far side of the compact island: the clock, or the one thing that matters more than it right now.
private struct CallMark: View {
  let state: LiveCallActivityAttributes.ContentState
  var body: some View {
    Group {
      if state.over {
        Image(systemName: "phone.down.fill").foregroundStyle(.secondary)
      } else if state.muted {
        Image(systemName: "mic.slash.fill").foregroundStyle(.red)
      } else if state.landedTitle != nil {
        Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
      } else if state.phase == .live {
        CallClock(startedAt: state.startedAt, snug: true).foregroundStyle(.green)
      } else {
        Image(systemName: "ellipsis").foregroundStyle(.secondary)
      }
    }
    .font(.system(size: 14, weight: .semibold))
    .contentTransition(.opacity)
  }
}

/// Mute and hang up, as the Phone app draws them. A finished call has neither.
private struct CallButtons: View {
  let state: LiveCallActivityAttributes.ContentState
  var body: some View {
    if !state.over {
      HStack(spacing: 10) {
        Button(intent: LiveCallMuteIntent()) {
          Image(systemName: "mic.slash.fill").font(.system(size: 17, weight: .medium))
            .foregroundStyle(state.muted ? AnyShapeStyle(.background) : AnyShapeStyle(.primary))
            .frame(width: 44, height: 44)
            .background(Circle().fill(.primary.opacity(state.muted ? 1 : 0.16)))
        }
        .accessibilityLabel(state.muted ? "Unmute" : "Mute")
        Button(intent: LiveCallEndIntent()) {
          Image(systemName: "phone.down.fill").font(.system(size: 17, weight: .medium))
            .foregroundStyle(.white)
            .frame(width: 44, height: 44)
            .background(Circle().fill(.red))
        }
        .accessibilityLabel("End call")
      }
      .buttonStyle(.plain)
    }
  }
}

/// What the Bot's agent is doing for the caller: there only while something is out, or has just come back.
private struct CallWork: View {
  let state: LiveCallActivityAttributes.ContentState
  /// The robot's width and the gap after it, so the glyph sits under the robot and the title under the name.
  let inset: CGFloat
  let gap: CGFloat
  var body: some View {
    if !state.over, let title = state.landedTitle {
      row("checkmark.circle.fill", .green, title, "In the chat")
    } else if !state.over, state.working > 0, let title = state.workTitle {
      row("circle.dotted", .secondary, title, state.working > 1 ? "+\(state.working - 1) more" : "Working")
    }
  }

  private func row(_ symbol: String, _ tint: Color, _ title: String, _ note: String) -> some View {
    HStack(spacing: gap) {
      Image(systemName: symbol).font(.system(size: 15, weight: .medium)).foregroundStyle(tint).frame(width: inset)
      Text(title).font(.system(size: 14, weight: .medium)).lineLimit(1)
      Spacer(minLength: 8)
      Text(note).font(.system(size: 13)).foregroundStyle(.secondary).lineLimit(1).layoutPriority(1)
    }
    .accessibilityElement(children: .combine)
  }
}
