import Foundation

/// A form's date as the plain day a page's date input takes: 2026-03-09, in the calendar the
/// web uses whatever the phone's own is.
public enum FormDay {
  private static var calendar: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    return calendar
  }
  public static func string(_ date: Date) -> String {
    let day = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", day.year ?? 0, day.month ?? 0, day.day ?? 0)
  }
  public static func date(_ text: String) -> Date? {
    let parts = text.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 3, parts.map(\.count) == [4, 2, 2],
      let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2])
    else { return nil }
    // Noon exists on every day in every time zone; midnight does not.
    let components = DateComponents(year: year, month: month, day: day, hour: 12)
    guard let date = calendar.date(from: components), string(date) == text else { return nil }
    return date
  }
}

public enum FormValidation {
  /// An MCP endpoint is a resource URL, not the server base URL. Its query is
  /// significant and must survive validation and saving unchanged.
  public static func endpoint(_ text: String) throws -> String {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let parts = URLComponents(string: value),
      ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
      let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
      parts.fragment == nil, parts.url != nil
    else { throw APIError("Enter a valid HTTP or HTTPS endpoint without embedded credentials or a fragment.") }
    return value
  }
  public static func userForm(_ form: JSON, values: [String: JSON]) throws {
    let fields = form["fields"].array
    guard Set(values.keys).isSubset(of: Set(fields.map { $0["id"].string })) else { throw APIError("The form changed. Reload it before submitting.") }
    for field in fields {
      let value = values[field["id"].string] ?? .null
      let checkbox = field["type"].string == "checkbox"
      if value != .null {
        if checkbox { guard case .bool = value else { throw APIError("Choose a value for \(field["label"].string).") } }
        else { guard case .string = value else { throw APIError("Enter a value for \(field["label"].string).") } }
      }
      if field["required"].bool, checkbox ? !value.bool : value.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { throw APIError("\(field["label"].string) is required.") }
      if value.string.count > 20_000 { throw APIError("\(field["label"].string) exceeds the 20,000-character limit.") }
      if field["type"].string == "select", !value.string.isEmpty, !field["options"].array.contains(where: { $0["value"] == value }) { throw APIError("Choose an available option for \(field["label"].string).") }
    }
  }
  public static func json(_ text: String, label: String, object: Bool = true) throws -> JSON {
    let result: JSON
    do { result = try JSONDecoder().decode(JSON.self, from: Data(text.utf8)) } catch {
      throw APIError("\(label) must contain valid JSON. Your changes have been kept.")
    }
    if object, case .object = result { return result }
    if !object, case .array = result { return result }
    throw APIError("\(label) must be a JSON \(object ? "object" : "list").")
  }
  public static func stringMap(_ text: String, label: String) throws -> JSON {
    let result = try json(text, label: label)
    guard
      result.object.values.allSatisfy({
        if case .string = $0 { return true }
        return false
      })
    else {
      throw APIError("Every value in \(label.lowercased()) must be text.")
    }
    return result
  }
  public static func fields(_ fields: [JSON], values: [String: JSON], savedSecrets: [String] = [])
    throws
  {
    for field in fields {
      let key = field["key"].string
      let label = field["label"].string.isEmpty ? key : field["label"].string
      let value = values[key] ?? field["default"]
      let empty =
        value == .null
        || (value.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          && {
            if case .string = value { return true }
            return false
          }())
      if empty {
        if field["required"].bool && !savedSecrets.contains(key) {
          throw APIError("Enter \(label.lowercased()).")
        }
        continue
      }
      if ["number", "integer"].contains(field["type"].string) {
        guard case .number(let number) = value, number.isFinite,
          field["type"].string != "integer" || number.rounded() == number
        else {
          throw APIError(
            "\(label) must be \(field["type"].string == "integer" ? "a whole number" : "a number")."
          )
        }
      }
      if !field["enum"].array.isEmpty, !field["enum"].array.contains(value) {
        throw APIError("Choose one of the available values for \(label.lowercased()).")
      }
      if field["format"].string == "mcp-url" {
        let url = URLComponents(string: try endpoint(value.string))
        let privateKey = "token|secret|password|authorization|api.?key|cookie|credential|^(code|approval_code|pairing_code|state)$"
        if (url?.queryItems ?? []).contains(where: { $0.name.range(of: privateKey, options: [.regularExpression, .caseInsensitive]) != nil }) {
          throw APIError("Use the MCP server URL without credentials or approval codes.")
        }
      }
      if value.string.count > 20_000 {
        throw APIError("\(label) is too long. Use no more than 20,000 characters.")
      }
    }
  }
}
