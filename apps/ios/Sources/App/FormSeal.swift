import SwiftUI
import UIKit

/// The user-form card's motion, played only on the device that answered it. Mirrors
/// apps/desktop/src/renderer/components/openteam/user-form-seal.ts.
///
/// Submit seals the form: the characters typed into each field lift out as beads, spring apart,
/// and are drawn together into one drop of ink, which breathes while the page is filled. Once
/// that is confirmed the drop winds up and arcs into the key tile, turning green as it arrives.
/// The tile takes the hit, green floods it with a rolling surface and splashes, and the key turns
/// over like a key in a lock and comes round as the check. The form folds into its receipt behind.
///
/// Dismiss and "Do it on the computer" are the quiet version: the characters evaporate. A submit
/// that fails gives the drop back: it splits into beads that settle into the fields.
struct FormSeal: Equatable {
  struct Field: Equatable {
    let id: String
    /// How many characters were typed. Values are never kept.
    let count: Int
    let secret: Bool
  }

  /// Submit gathers a drop; otherwise the characters evaporate.
  let seals: Bool
  let pressed: Date
  let fields: [Field]
  /// The fill was confirmed: the flight starts.
  var confirmed: Date?
  /// The answer failed: the beads go back.
  var reverted: Date?
  /// An answer that is not a fill (dismissed, not filled): the drop gives way.
  var popped: Date?
  /// The fields' own text shows again.
  var textBack = false
  /// The answer came back with the card.
  var answered = false

  // From the press: the beads take the characters' places, spring apart, and are drawn together.
  static let beadIn = 0.06
  static let spread = 0.13
  static let spreadBy: CGFloat = 1.6
  static let gather = 0.21
  static let dropIn = 0.33
  /// The drop is whole by now; a fast answer waits for it.
  static let hold = 0.52
  static let evaporate = 0.36
  // From the confirmation.
  static let wind = 0.10
  static let hit = 0.36
  /// The card starts to fold this long after the confirmation, once the drop has left.
  static let fold = 0.15
  static let flood = 0.26
  static let turn = 0.11
  static let check = 0.22
  static let end = hit + 0.03 + turn + check + 0.04
  static let revert = 0.32
  static let pop = 0.2
}

/// Frames the seal works between: each field's box and the header tile.
struct FormSealAnchors: PreferenceKey {
  static let defaultValue: [String: Anchor<CGRect>] = [:]
  static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
    value.merge(nextValue()) { $1 }
  }
}

/// The goo's filters cost a frame or more to set up the first time they draw. Drawn once, unseen,
/// behind a form waiting to be filled, so the seal's first gather does not stall.
struct FormSealWarmUp: View {
  var body: some View {
    Canvas { context, size in
      context.drawLayer { layer in
        layer.addFilter(.alphaThreshold(min: 0.5, color: DraftPalette.panel))
        layer.addFilter(.blur(radius: 3.5))
        layer.drawLayer { inner in
          inner.fill(Path(ellipseIn: CGRect(origin: .zero, size: size)), with: .color(.white))
        }
      }
    }
    .frame(width: 4, height: 4).allowsHitTesting(false).accessibilityHidden(true)
  }
}

/// Draws the seal over the card, in the card's coordinate space. The layout is taken once, on
/// the press: the fields are gone by the time the drop lands.
struct FormSealEffect: View {
  let seal: FormSeal
  let fields: [String: CGRect]
  let tile: CGRect?
  let size: CGSize
  @State private var frozen: Layout?
  /// Room around the card for the splash.
  private static let bleed: CGFloat = 28

  struct Layout {
    /// `rank`: how near the drop's centre a bead is; the nearest are drawn in first.
    var beads: [(point: CGPoint, spread: CGPoint, size: CGFloat, rank: Int)]
    var center: CGPoint?
    var drop: CGFloat
    var tile: CGRect?
  }

  var body: some View {
    let layout = frozen ?? Self.layout(seal: seal, fields: fields, tile: tile)
    TimelineView(.animation) { timeline in
      Canvas { context, _ in
        context.translateBy(x: Self.bleed, y: Self.bleed)
        draw(&context, layout: layout, now: timeline.date)
      } symbols: {
        Image(systemName: "key.horizontal").font(.system(size: 15, weight: .medium))
          .foregroundStyle(DraftPalette.iconSecondary).tag("key")
        Image(systemName: "key.horizontal").font(.system(size: 15, weight: .medium))
          .foregroundStyle(.white).tag("key-white")
        Image(systemName: "checkmark").font(.system(size: 15, weight: .semibold))
          .foregroundStyle(.white).tag("check")
      }
    }
    .frame(width: size.width + Self.bleed * 2, height: size.height + Self.bleed * 2)
    .offset(x: -Self.bleed, y: -Self.bleed)
    .onAppear { frozen = layout }
    .allowsHitTesting(false).accessibilityHidden(true)
  }

  /// One bead per typed character, up to a dozen a field, where each character sits.
  static func layout(seal: FormSeal, fields: [String: CGRect], tile: CGRect?) -> Layout {
    let font = UIFont.preferredFont(forTextStyle: .body)
    var points: [(CGPoint, CGFloat)] = []
    var left = CGFloat.infinity
    for field in seal.fields where field.count > 0 {
      guard let box = fields[field.id] else { continue }
      let start = box.minX + 12
      let advance = field.secret
        ? ("●" as NSString).size(withAttributes: [.font: font]).width * 0.72
        : ("e" as NSString).size(withAttributes: [.font: font]).width
      let width = min(CGFloat(field.count) * advance, box.width - 24)
      let count = min(field.count, 12)
      left = min(left, start)
      for index in 0..<count {
        points.append((
          CGPoint(x: start + (CGFloat(index) + 0.5) / CGFloat(count) * width, y: box.midY),
          field.secret ? 5.6 : 4.4))
      }
    }
    guard let first = points.first else { return Layout(beads: [], center: nil, drop: 0, tile: tile) }
    let middle = points.map(\.0.x).reduce(0, +) / CGFloat(points.count)
    // Spread apart, the beads would leave the field on the left; the whole spread moves right.
    let shift = max(0, left + 3 - (middle + (first.0.x - middle) * FormSeal.spreadBy))
    let center = CGPoint(x: middle + shift, y: first.0.y)
    let far = max(1, abs((points.last?.0.x ?? middle) - middle))
    let order = points.indices.sorted { abs(points[$0].0.x - middle) < abs(points[$1].0.x - middle) }
    let beads = points.enumerated().map { index, entry in
      let (point, size) = entry
      let reach = (point.x - middle) / far
      let spread = CGPoint(
        x: center.x + (point.x - middle) * FormSeal.spreadBy, y: point.y - 5 - 2.5 * (1 - abs(reach)))
      return (point: point, spread: spread, size: size, rank: order.firstIndex(of: index) ?? index)
    }
    return Layout(beads: beads, center: center, drop: 19 + min(6, CGFloat(points.count) * 0.5), tile: tile)
  }

  // MARK: Drawing

  private static func unit(_ value: Double) -> Double { min(1, max(0, value)) }
  private static func mix(_ a: CGFloat, _ b: CGFloat, _ t: Double) -> CGFloat { a + (b - a) * t }
  private static func mix(_ a: CGPoint, _ b: CGPoint, _ t: Double) -> CGPoint {
    CGPoint(x: mix(a.x, b.x, t), y: mix(a.y, b.y, t))
  }
  private static func curve(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) -> UnitCurve {
    .bezier(startControlPoint: UnitPoint(x: x1, y: y1), endControlPoint: UnitPoint(x: x2, y: y2))
  }
  private static let overshoot = curve(0.2, 0.9, 0.25, 1.25)
  private static let pull = curve(0.55, 0, 0.75, 0.4)
  private static let launch = curve(0.45, 0, 0.75, 0.35)
  private static let rise = curve(0.25, 0.7, 0.3, 1)
  private static let turning = curve(0.5, 0, 0.9, 0.5)
  private static let coming = curve(0.2, 0.9, 0.3, 1.3)
  /// Keyframes as (time, value) pairs, eased in and out between them.
  private static func keyed(_ frames: [(Double, CGFloat)], _ at: Double) -> CGFloat {
    guard let next = frames.firstIndex(where: { $0.0 >= at }) else { return frames.last?.1 ?? 0 }
    guard next > 0 else { return frames[0].1 }
    let a = frames[next - 1], b = frames[next]
    var step = (at - a.0) / max(0.0001, b.0 - a.0)
    step = step * step * (3 - 2 * step)
    return mix(a.1, b.1, step)
  }

  private func blob(_ center: CGPoint, _ along: CGFloat, _ across: CGFloat? = nil, angle: Double = 0) -> Path {
    let across = across ?? along
    return Path(ellipseIn: CGRect(x: -along / 2, y: -across / 2, width: along, height: across))
      .applying(CGAffineTransform(rotationAngle: angle).concatenating(
        CGAffineTransform(translationX: center.x, y: center.y)))
  }
  /// Blurred and alpha-thresholded, so shapes near each other neck and run together.
  private func goo(_ context: inout GraphicsContext, _ paths: [Path], _ color: Color) {
    guard !paths.isEmpty else { return }
    context.drawLayer { layer in
      layer.addFilter(.alphaThreshold(min: 0.5, color: color))
      layer.addFilter(.blur(radius: 3.5))
      layer.drawLayer { inner in
        for path in paths { inner.fill(path, with: .color(.white)) }
      }
    }
  }

  private func draw(_ context: inout GraphicsContext, layout: Layout, now: Date) {
    let t = now.timeIntervalSince(seal.pressed)
    let ink = DraftPalette.text
    let count = layout.beads.count
    let stagger = min(0.016, 0.1 / Double(max(1, count - 1)))
    guard let center = layout.center else { return drawTile(&context, layout: layout, now: now) }

    if let reverted = seal.reverted {
      // The drop splits back into beads, which settle into their characters' places.
      let r = now.timeIntervalSince(reverted)
      let shrink = Self.unit(r / 0.18)
      var crisp = context
      for (index, bead) in layout.beads.enumerated() {
        let q = Self.unit((r - Double(index) * 0.008) / FormSeal.revert)
        let moved = Self.overshoot.value(at: Self.unit(q / 0.75))
        crisp.opacity = q < 0.75 ? 1 : 1 - (q - 0.75) / 0.25
        crisp.fill(blob(Self.mix(center, bead.point, moved), Self.mix(bead.size * 0.6, bead.size, moved)), with: .color(ink))
      }
      if seal.seals, shrink < 1 { goo(&context, [blob(center, layout.drop * (1 - shrink))], ink) }
      return
    }

    // The beads: crisp while they stand for their characters, then in the goo as they are pulled in.
    var gooey: [Path] = []
    var crisp = context
    for (index, bead) in layout.beads.enumerated() {
      if seal.seals {
        let hop = FormSeal.beadIn + Double(bead.rank) * stagger
        let free = hop + FormSeal.spread
        if t < free {
          let shown = Self.unit(t / FormSeal.beadIn)
          let sprung = Self.overshoot.value(at: Self.unit((t - FormSeal.beadIn) / (free - FormSeal.beadIn)))
          crisp.opacity = shown
          crisp.fill(
            blob(Self.mix(bead.point, bead.spread, sprung), Self.mix(bead.size * 0.6, bead.size, shown) * Self.mix(1, 1.15, sprung)),
            with: .color(ink))
        } else if t < free + FormSeal.gather {
          let q = (t - free) / FormSeal.gather
          if q < 0.82 {
            let drawn = Self.pull.value(at: q / 0.82)
            gooey.append(blob(Self.mix(bead.spread, center, drawn), Self.mix(bead.size * 1.6, bead.size * 2.1, drawn)))
          } else {
            gooey.append(blob(center, bead.size * 2.1 * (1 - (q - 0.82) / 0.18)))
          }
        }
      } else {
        // Evaporating: up and away, a little to either side, thinning to nothing.
        let q = Self.unit((t - Double(index) * 0.014) / FormSeal.evaporate)
        guard q < 1 else { continue }
        let drift = CGPoint(x: bead.point.x + CGFloat(index % 3 - 1) * 4, y: bead.point.y - 14 - CGFloat(index % 4) * 2)
        // They take the characters' places as they are, then lift away.
        let away = Self.rise.value(at: q)
        crisp.opacity = 1 - pow(q, 1.4)
        crisp.fill(blob(Self.mix(bead.point, drift, away), Self.mix(bead.size, bead.size * 0.3, q)), with: .color(ink))
      }
    }
    guard seal.seals else { return }

    let size = layout.drop
    var color = ink
    if let popped = seal.popped {
      // Nothing to seal: the drop gives way as the card folds.
      let p = Self.unit(now.timeIntervalSince(popped) / FormSeal.pop)
      let along = p < 0.35 ? Self.mix(size, size * 1.15, p / 0.35) : Self.mix(size * 1.15, 0, (p - 0.35) / 0.65)
      let across = p < 0.35 ? Self.mix(size, size * 0.9, p / 0.35) : Self.mix(size * 0.9, 0, (p - 0.35) / 0.65)
      if p < 1 { gooey.append(blob(center, along, across)) }
    } else if let confirmed = seal.confirmed, let tile = layout.tile {
      let c = now.timeIntervalSince(confirmed)
      let end = CGPoint(x: tile.midX, y: tile.midY)
      let bend = CGPoint(x: center.x + (end.x - center.x) * 0.1, y: end.y + (center.y - end.y) * 0.15)
      func along(_ u: Double) -> CGPoint {
        let u = CGFloat(Self.unit(u))
        return CGPoint(
          x: (1 - u) * (1 - u) * center.x + 2 * (1 - u) * u * bend.x + u * u * end.x,
          y: (1 - u) * (1 - u) * center.y + 2 * (1 - u) * u * bend.y + u * u * end.y)
      }
      func heading(_ u: Double) -> Double {
        let a = along(u - 0.02), b = along(u + 0.02)
        return atan2(b.y - a.y, b.x - a.x)
      }
      let flight = FormSeal.hit - FormSeal.wind
      if c < FormSeal.wind {
        // Wind-up: it squats and dips, gathering itself.
        let w = Self.unit(c / FormSeal.wind)
        gooey.append(blob(CGPoint(x: center.x, y: center.y + 3 * w), size * Self.mix(1, 1.22, w), size * Self.mix(1, 0.8, w)))
      } else if c < FormSeal.hit {
        let time = (c - FormSeal.wind) / flight
        let progress = Self.launch.value(at: time)
        let speed = Self.unit(
          (Self.launch.value(at: min(1, time + 0.05)) - Self.launch.value(at: max(0, time - 0.05))) / 0.1 / 2.2)
        let mass = size * (1 - 0.3 * progress)
        gooey.append(blob(along(progress), mass * (1 + 0.9 * speed), mass * (1 - 0.36 * speed), angle: heading(progress)))
      }
      if c > FormSeal.wind, c < FormSeal.hit + 0.02 {
        // The strand: it hangs on at the launch, necks, and is pulled after the head.
        // Near the tile the tail catches up, so nothing is left dragged across the card.
        let time = Self.unit((c - FormSeal.wind) / flight)
        let front = along(Self.launch.value(at: time))
        let rear = along(Self.launch.value(at: max(0, time - 0.2 * (1 - time))))
        let length = min(hypot(front.x - rear.x, front.y - rear.y), size * 1.6)
        let angle = atan2(front.y - rear.y, front.x - rear.x)
        let middle = CGPoint(x: front.x - cos(angle) * length / 2, y: front.y - sin(angle) * length / 2)
        gooey.append(blob(middle, length + size * 0.5, size * max(0.22, 0.5 - length / 120), angle: angle))
      }
      let behind = Self.unit((c - FormSeal.wind - 0.02) / 0.17)
      if behind > 0, behind < 1 {
        // What stays behind for a moment, then snaps back to nothing.
        gooey.append(blob(CGPoint(x: center.x, y: center.y + 2 * behind), size * 0.55 * (1 - behind)))
      }
      // It turns green as it reaches the tile.
      color = ink.mix(with: DraftPalette.sealGreen, by: Self.unit((c - (FormSeal.hit - 0.09)) / 0.08))
    } else if t >= FormSeal.dropIn {
      // The drop forms under the first beads to arrive, then breathes while it waits.
      if t < FormSeal.hold {
        let q = (t - FormSeal.dropIn) / (FormSeal.hold - FormSeal.dropIn)
        let along = Self.keyed([(0, 0), (0.3, 0.55), (0.72, 1.14), (1, 1)], q)
        let across = Self.keyed([(0, 0), (0.3, 0.55), (0.72, 0.92), (1, 1)], q)
        gooey.append(blob(center, size * along, size * across))
      } else {
        let breath = (1 - cos((t - FormSeal.hold) / 1.3 * .pi)) / 2
        gooey.append(blob(
          CGPoint(x: center.x, y: center.y - 1.2 * sin(breath * .pi)), size * (1 + 0.05 * breath),
          size * (1 + 0.06 * (1 - breath) * breath * 4 * 0.5)))
      }
    }
    goo(&context, gooey, color)
    drawTile(&context, layout: layout, now: now)
  }

  /// From the confirmation the tile is drawn here: it takes the hit, floods green, and the key
  /// turns over into the check. Its last frame is the receipt's own filled tile.
  private func drawTile(_ context: inout GraphicsContext, layout: Layout, now: Date) {
    guard seal.seals, seal.popped == nil, seal.reverted == nil, let confirmed = seal.confirmed, let tile = layout.tile
    else { return }
    let c = now.timeIntervalSince(confirmed)
    let since = c - FormSeal.hit
    var squash = (CGFloat(1), CGFloat(1))
    if since > 0 {
      let q = since / 0.34
      squash = (
        Self.keyed([(0, 1), (0.2, 1.2), (0.48, 0.9), (0.74, 1.04), (1, 1)], q),
        Self.keyed([(0, 1), (0.2, 0.84), (0.48, 1.1), (0.74, 0.97), (1, 1)], q))
    }
    var plate = context
    plate.translateBy(x: tile.midX, y: tile.midY)
    plate.scaleBy(x: squash.0, y: squash.1)
    plate.translateBy(x: -tile.midX, y: -tile.midY)
    let shape = Path(roundedRect: tile, cornerRadius: 10, style: .continuous)
    plate.fill(shape, with: .color(DraftPalette.panel))
    plate.stroke(Path(roundedRect: tile.insetBy(dx: 0.5, dy: 0.5), cornerRadius: 9.5, style: .continuous),
      with: .color(DraftPalette.outline), lineWidth: 1)
    let flooded = Self.rise.value(at: Self.unit((c - (FormSeal.hit - 0.02)) / FormSeal.flood))
    if c > FormSeal.hit - 0.02 {
      // Green floods it from the bottom; its surface rolls as it rises.
      plate.drawLayer { water in
        water.clip(to: shape)
        let side = tile.width * 2
        let top = tile.maxY - CGFloat(flooded) * 0.92 * side
        water.translateBy(x: tile.midX, y: top + side / 2)
        water.rotate(by: .degrees(230 * flooded))
        water.fill(
          Path(roundedRect: CGRect(x: -side / 2, y: -side / 2, width: side, height: side), cornerRadius: side * 0.42),
          with: .color(DraftPalette.sealGreen))
      }
    }
    let turns = c - FormSeal.hit - 0.03
    if turns < FormSeal.turn, let key = plate.resolveSymbol(id: turns > 0 ? "key-white" : "key") {
      // The key turns over, like a key in a lock...
      let q = Self.turning.value(at: Self.unit(turns / FormSeal.turn))
      var glyph = plate
      glyph.translateBy(x: tile.midX, y: tile.midY)
      glyph.scaleBy(x: 1 + 0.1 * q, y: max(0.04, 1 - 0.94 * q))
      glyph.draw(key, at: .zero)
    } else if let check = plate.resolveSymbol(id: "check") {
      // ...and comes round as the check.
      let q = Self.coming.value(at: Self.unit((turns - FormSeal.turn) / FormSeal.check))
      var glyph = plate
      glyph.translateBy(x: tile.midX, y: tile.midY)
      glyph.scaleBy(x: Self.mix(1.1, 1, q), y: max(0.04, Self.mix(0.06, 1, q)))
      glyph.draw(check, at: .zero)
    }
    // Drops thrown off the top of the tile, arcing out and falling back into it.
    let splash: [(Double, CGFloat, CGFloat, Double)] = [
      (-2.55, 30, 8, 0.30), (-1.95, 40, 9.5, 0.36), (-1.25, 36, 9, 0.34), (-0.6, 32, 8.5, 0.31), (-0.15, 24, 7, 0.27),
    ]
    var drops: [Path] = []
    for (direction, reach, drip, duration) in splash where since > 0 && since < duration {
      let q = since / duration
      let out = reach * (1 - pow(1 - q, 2.4))
      let point = CGPoint(
        x: tile.midX + cos(direction) * out, y: tile.minY + 8 + sin(direction) * out + 26 * q * q)
      // Thrown out long, rounding off as they slow.
      let fade = 1 - pow(q, 1.6)
      drops.append(blob(point, drip * fade * (1.5 - 0.5 * q), drip * fade * 0.9, angle: direction))
    }
    goo(&context, drops, DraftPalette.sealGreen)
  }
}
