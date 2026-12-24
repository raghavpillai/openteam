import SwiftUI
import XCTest

@testable import OpenTeamNative

/// The upload badge in each state, drawn on a light and a dark picture and on a file chip.
/// Hosted: no server or session.
@MainActor final class UploadBadgeRenderTests: XCTestCase {
  private let states: [AttachmentUploadState] = [
    .waiting, .uploading(0.05), .uploading(0.42), .uploading(0.99), .retrying(0.3), .failed("Too large"),
  ]

  private func sheet(_ scheme: ColorScheme) -> some View {
    let states = self.states
    return VStack(alignment: .leading, spacing: 12) {
      ForEach([Color.white, Color(white: 0.5), Color.black], id: \.self) { picture in
        HStack(spacing: 7) {
          ForEach(states.indices, id: \.self) { index in
            RoundedRectangle(cornerRadius: 14, style: .continuous).fill(picture)
              .frame(width: 72, height: 72)
              .overlay(alignment: .bottomTrailing) { UploadStateBadge(state: states[index]).padding(5) }
          }
        }
      }
      HStack(spacing: 7) {
        ForEach(states.indices, id: \.self) { index in
          HStack {
            Image(systemName: "doc")
            Text("a.pdf").lineLimit(1)
            UploadStateBadge(state: states[index], onMedia: false)
          }.font(.caption).padding(10).background(NativePalette.surface, in: Capsule())
        }
      }
    }
    .padding(16).background(NativePalette.background).environment(\.colorScheme, scheme)
  }

  func testEveryStateDrawsOnPicturesAndChips() throws {
    for (name, scheme) in [("light", ColorScheme.light), ("dark", ColorScheme.dark)] {
      let renderer = ImageRenderer(content: sheet(scheme))
      renderer.scale = 3
      let image = try XCTUnwrap(renderer.uiImage)
      XCTAssertGreaterThan(image.size.width, 400)
      XCTAssertGreaterThan(image.size.height, 250)
      let png = try XCTUnwrap(image.pngData())
      let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
      attachment.name = "upload-badges-" + name
      attachment.lifetime = .keepAlways
      add(attachment)
      // Also where a person can open it without unpacking the result bundle.
      if let folder = ProcessInfo.processInfo.environment["OPENTEAM_RENDER_FOLDER"] {
        try? png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("upload-badges-\(name).png"))
      }
    }
  }

  func testVoiceOverReadsEachState() {
    XCTAssertEqual(states.map(\.accessibilityValue), [
      "Waiting to upload", "Uploading, 5 percent", "Uploading, 42 percent", "Uploading, 99 percent",
      "Upload interrupted at 30 percent. Trying again.", "Couldn't upload. Too large",
    ])
  }
}
