import CoreGraphics

/// How a plugin mark draws its provider artwork, read from the artwork's own pixels so
/// third-party icons get the same treatment as bundled ones. Same rules as the desktop's
/// plugin-artwork.ts.
public struct PluginArtwork: Sendable, Equatable {
  public enum Style: Sendable, Equatable {
    /// Already an app-icon tile (X, WhatsApp, T3 Code): drawn edge to edge, no backing.
    case tile
    /// A transparent glyph with its own colours (Slack, Gmail), drawn on the mark's tile.
    case glyph
    /// A transparent black glyph (GitHub, Notion, Linear): inverted in dark mode.
    case monochromeGlyph
  }

  public var style: Style
  /// The visible artwork, in unit coordinates of the image with a top-left origin.
  public var bounds: CGRect
  /// How much of `bounds` is visible artwork (a filled circle is about 0.79).
  public var density: Double
  /// False when the pixels couldn't be read; `bounds` then still holds the canvas padding.
  public var measured: Bool

  static let sampleSize = 64

  public init(
    style: Style, bounds: CGRect = CGRect(x: 0, y: 0, width: 1, height: 1), density: Double = 1,
    measured: Bool = false
  ) {
    self.style = style
    self.bounds = bounds
    self.density = density
    self.measured = measured
  }

  public init(_ image: CGImage) {
    let side = Self.sampleSize
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(
        data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8,
        bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      ) else { return false }
      context.interpolationQuality = .medium
      context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
      return true
    }
    guard drawn else {
      self.init(style: .glyph)
      return
    }
    var covered = 0, dark = 0, colourful = 0
    var minX = side, minY = side, maxX = -1, maxY = -1
    for y in 0..<side {
      for x in 0..<side {
        let index = (y * side + x) * 4
        let alpha = Double(pixels[index + 3]) / 255
        // Faint shadows and anti-aliasing don't count towards the visible bounds.
        if alpha > 0.1 {
          minX = min(minX, x); maxX = max(maxX, x)
          minY = min(minY, y); maxY = max(maxY, y)
        }
        guard alpha > 0.5 else { continue }
        covered += 1
        let red = Double(pixels[index]) / 255 / alpha
        let green = Double(pixels[index + 1]) / 255 / alpha
        let blue = Double(pixels[index + 2]) / 255 / alpha
        if 0.2126 * red + 0.7152 * green + 0.0722 * blue < 0.3 { dark += 1 }
        if max(red, green, blue) - min(red, green, blue) > 0.15 { colourful += 1 }
      }
    }
    guard maxX >= minX, covered > 0 else {
      self.init(style: .glyph)
      return
    }
    // CGContext rows run bottom-up; `bounds` is top-down like the image.
    let bounds = CGRect(
      x: Double(minX) / Double(side), y: Double(side - 1 - maxY) / Double(side),
      width: Double(maxX - minX + 1) / Double(side), height: Double(maxY - minY + 1) / Double(side))
    self.init(
      style: Self.classify(
        coverage: Double(covered) / Double(side * side),
        dark: Double(dark) / Double(covered), colourful: Double(colourful) / Double(covered)),
      bounds: bounds,
      density: Double(covered) / (Double(side * side) * bounds.width * bounds.height),
      measured: true)
  }

  /// A rounded-square tile covers about 95% of its canvas and a circle 79%, so 0.88
  /// separates app-icon tiles from round or free-standing marks.
  static func classify(coverage: Double, dark: Double, colourful: Double) -> Style {
    if coverage >= 0.88 { return .tile }
    if dark >= 0.85 && colourful < 0.05 { return .monochromeGlyph }
    return .glyph
  }

  /// The size of `bounds` on a tile of side 1, so glyphs of any shape carry the same visual
  /// weight: equal area, nudged up for sparse marks (Slack) and down for solid ones (a filled
  /// circle), and never closer than 13% to the tile's edge. Unread artwork keeps its own
  /// padding, so it fills that same 74% box.
  public var glyphSize: CGSize {
    guard measured else { return CGSize(width: 0.74, height: 0.74) }
    let aspect = max(bounds.width, 0.01) / max(bounds.height, 0.01)
    let side = 0.62 * min(max(pow(0.7 / max(density, 0.05), 0.25), 0.94), 1.12)
    var size = CGSize(width: side * aspect.squareRoot(), height: side / aspect.squareRoot())
    let longest = max(size.width, size.height)
    if longest > 0.74 { size = CGSize(width: size.width * 0.74 / longest, height: size.height * 0.74 / longest) }
    return size
  }
}
