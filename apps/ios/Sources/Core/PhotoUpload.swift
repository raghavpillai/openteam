import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

public struct PreparedPhoto: Sendable, Equatable {
  public var data: Data
  public var mimeType: String
  public var fileExtension: String
}

/// A photo from the library or camera, prepared for a slow uplink. Bots see images at
/// about 1024 px, so a 12-48 MP original is mostly wasted bytes; 2048 px keeps room to zoom.
/// HEIC is always re-encoded: the server stores it as video and models cannot read it.
/// Files chosen in the Files picker skip this and keep their original bytes.
public enum PhotoUpload {
  public static let maximumLongEdge = 2048
  /// A web-ready image this small and this light is sent as it is.
  public static let passthroughBytes = 1_536 * 1024
  public static let jpegQuality = 0.8

  /// `name` with the extension `photo` was encoded as: "IMG_0001.HEIC" sent as JPEG is
  /// "IMG_0001.jpg".
  public static func fileName(_ name: String, for photo: PreparedPhoto) -> String {
    let stem = (name as NSString).deletingPathExtension
    return (stem.isEmpty ? "Photo" : stem) + "." + photo.fileExtension
  }

  /// Runs on the generic executor: decoding a 48 MP photo must not hold the main actor.
  public static func prepared(_ data: Data, type: UTType?) async -> PreparedPhoto {
    prepare(data, type: type)
  }

  public static func prepare(_ data: Data, type: UTType?) -> PreparedPhoto {
    // ImageIO autoreleases its decode buffers. A thread from the concurrency pool may not drain
    // them between photos, so a batch of large photos would pile up past a share extension's
    // memory limit.
    autoreleasepool { encode(data, type: type) }
  }

  private static func encode(_ data: Data, type: UTType?) -> PreparedPhoto {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      CGImageSourceGetCount(source) > 0
    else { return original(data, type: type) }
    let sourceType = (CGImageSourceGetType(source) as String?).flatMap(UTType.init) ?? type
    let keep = original(data, type: sourceType)
    // Animation lives in the container; re-encoding keeps only the first frame.
    if sourceType?.conforms(to: .gif) == true { return keep }
    if CGImageSourceGetCount(source) > 1, sourceType?.conforms(to: .png) == true { return keep }
    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
      let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
      width > 0, height > 0
    else { return keep }
    let longEdge = max(width, height)
    let webReady = sourceType.map { type in
      [UTType.jpeg, .png, .webP].contains { type.conforms(to: $0) }
    } ?? false
    if webReady, longEdge <= maximumLongEdge, data.count <= passthroughBytes { return keep }

    // The thumbnail path applies EXIF orientation to the pixels and never upscales.
    guard
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: min(longEdge, maximumLongEdge),
        kCGImageSourceShouldCacheImmediately: true,
      ] as CFDictionary)
    else { return keep }
    let alpha = (properties[kCGImagePropertyHasAlpha] as? Bool) == true && hasAlpha(image)
    let output: UTType = alpha ? .png : .jpeg
    let encoded = NSMutableData()
    guard
      let destination = CGImageDestinationCreateWithData(
        encoded as CFMutableData, output.identifier as CFString, 1, nil)
    else { return keep }
    var options = metadata(properties)
    if output == .jpeg { options[kCGImageDestinationLossyCompressionQuality] = jpegQuality }
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    guard CGImageDestinationFinalize(destination), encoded.length > 0 else { return keep }
    // An already web-ready original that re-encodes larger is better left alone.
    if webReady, longEdge <= maximumLongEdge, encoded.length >= data.count { return keep }
    return alpha
      ? PreparedPhoto(data: encoded as Data, mimeType: "image/png", fileExtension: "png")
      : PreparedPhoto(data: encoded as Data, mimeType: "image/jpeg", fileExtension: "jpg")
  }

  /// Capture date, camera and location survive; the pixels are already upright and the
  /// size fields would describe the original.
  private static func metadata(_ properties: [CFString: Any]) -> [CFString: Any] {
    var result: [CFString: Any] = [kCGImagePropertyOrientation: 1]
    if var exif = properties[kCGImagePropertyExifDictionary] as? [CFString: Any] {
      exif.removeValue(forKey: kCGImagePropertyExifPixelXDimension)
      exif.removeValue(forKey: kCGImagePropertyExifPixelYDimension)
      exif.removeValue(forKey: kCGImagePropertyExifSubjectArea)
      result[kCGImagePropertyExifDictionary] = exif
    }
    if let gps = properties[kCGImagePropertyGPSDictionary] { result[kCGImagePropertyGPSDictionary] = gps }
    if var tiff = properties[kCGImagePropertyTIFFDictionary] as? [CFString: Any] {
      tiff[kCGImagePropertyTIFFOrientation] = 1
      result[kCGImagePropertyTIFFDictionary] = tiff
    }
    return result
  }

  private static func hasAlpha(_ image: CGImage) -> Bool {
    switch image.alphaInfo {
    case .none, .noneSkipFirst, .noneSkipLast: false
    default: true
    }
  }

  private static func original(_ data: Data, type: UTType?) -> PreparedPhoto {
    PreparedPhoto(
      data: data, mimeType: type?.preferredMIMEType ?? "image/jpeg",
      fileExtension: type?.preferredFilenameExtension ?? "jpg")
  }
}
