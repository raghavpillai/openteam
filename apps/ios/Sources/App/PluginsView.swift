import SwiftUI

struct PluginListView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var settings: JSON = .null
  @State private var verticalBar = false
  @State private var query = ""
  @State private var category = "All"
  @State private var selected: JSON?
  @State private var installedOnly = false
  // Keep aligned with client-core/plugin-marketplace.ts.
  private let categories = [
    "All", "Featured", "Team plugins", "Agent Orchestration", "Documents and Files",
    "Finance and Legal", "Inbox and Collaboration", "Login and Credential Management", "MCP",
    "Productivity", "Scheduling",
  ]
  @State private var failure: String?
  @State private var loading = true
  /// The catalog as it last loaded here, drawn redacted until this load arrives.
  @State private var remembered: PluginCatalogShape?
  private var showsSkeleton: Bool { loading && settings == .null && failure == nil }
  private var rememberedShape: PluginCatalogShape? { remembered ?? PluginCatalogShape.read(server: store.server) }
  private func key(_ plugin: JSON) -> String {
    plugin["pluginKey"].string.isEmpty ? plugin["key"].string : plugin["pluginKey"].string
  }
  private func installed(_ plugin: JSON) -> JSON? {
    settings["installs"].array.first { key($0) == key(plugin) }
  }
  /// Everything the current view lists before search and category: installs, or the catalog
  /// plus custom installs.
  private var listed: [JSON] {
    if installedOnly { return settings["installs"].array }
    let catalog = settings["catalog"].array
    return catalog + settings["installs"].array.filter { item in !catalog.contains { key($0) == key(item) } }
  }
  /// Only categories with something in them, plus the current one so the menu shows its check.
  private var availableCategories: [String] {
    categories.filter { name in
      name == "All" || name == category || listed.contains { matches($0, category: name) }
    }
  }
  private var groups: [(name: String, plugins: [JSON])] {
    if installedOnly { return [("Installed", filtered(listed, usingCategory: true))] }
    let values = filtered(listed, usingCategory: true)
    if !query.isEmpty || category != "All" { return [(query.isEmpty ? category : "Results", values)] }
    var names: [String] = []
    for item in values where !item["featured"].bool {
      let name = item["category"].string.isEmpty ? "Team plugins" : item["category"].string
      if !names.contains(name) { names.append(name) }
    }
    return [("Featured", values.filter { $0["featured"].bool })]
      + names.map { name in (name, values.filter {
        !$0["featured"].bool && ($0["category"].string.isEmpty ? "Team plugins" : $0["category"].string) == name
      }) }
  }
  var body: some View {
    ScrollView {
      catalogContent
    }.nativeCanvas().scrollDismissesKeyboard(.interactively)
      .floatingBar(edge: .top) { searchBar }
      .navigationTitle("Plugins").navigationBarTitleDisplayMode(.inline)
      .navigationBarBackButtonHidden()
      .navigationDestination(item: $selected) { plugin in
        PluginDetailView(plugin: plugin, installed: installed(plugin) != nil, onChange: load)
      }
      .toolbar { catalogToolbar }.readingVerticalBar($verticalBar)
      .onChange(of: installedOnly) { _, _ in
        // A category with nothing in the other view would only show an empty list.
        if !listed.contains(where: { matches($0, category: category) }) { category = "All" }
      }
      .task { await load() }.refreshable { await load() }
  }
  @ToolbarContentBuilder private var catalogToolbar: some ToolbarContent {

        if verticalBar {
          // A standard item, so iOS can move Back into the side bar; the title
          // stays a horizontal heading, as text does.
          ToolbarItem(placement: .topBarLeading) {
            Button(action: back) { Label("Back", systemImage: "chevron.left") }
              .accessibilityIdentifier("marketplace-back")
          }
          ToolbarItem(placement: .principal) {
            Text(title).font(.system(size: 17, weight: .medium)).fixedSize()
          }
        } else if #available(iOS 26.0, *) {
          ToolbarItem(placement: .principal) { Color.clear.frame(width: 1, height: 1) }
          ToolbarItem(placement: .topBarLeading) { catalogHeading }
            .sharedBackgroundVisibility(.hidden)
        } else {
          ToolbarItem(placement: .principal) { Color.clear.frame(width: 1, height: 1) }
          ToolbarItem(placement: .topBarLeading) { catalogHeading }
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button { installedOnly.toggle() } label: {
            HStack(spacing: 6) {
              if let first = settings["installs"].array.first {
                PluginCatalogMark(plugin: first, fallback: settings["catalog"].array.first { key($0) == key(first) }, size: 20)
              }
              Text("\(showsSkeleton ? rememberedShape?.installed ?? 0 : settings["installs"].array.count) installed")
                .font(.system(size: 17))
                .redacted(reason: showsSkeleton ? .placeholder : [])
            }
          }.accessibilityIdentifier("installed-plugins")
        }
        }
  private var title: String { installedOnly ? "Installed" : "Plugins" }
  private func back() {
    if installedOnly { installedOnly = false } else { dismiss() }
  }
  private var catalogHeading: some View {
    HStack(spacing: 14) {
      ChromeButton(title: "Back", symbol: "chevron.left", action: back)
        .accessibilityIdentifier("marketplace-back")
      Text(title)
        .font(.system(size: 17, weight: .medium)).fixedSize()
    }.fixedSize()
  }
  private var catalogContent: some View {
      LazyVStack(alignment: .leading, spacing: 0) {
        if showsSkeleton { catalogSkeleton }
        if let failure {
          VStack(alignment: .leading, spacing: 10) {
            InlineFailure(message: failure)
            Button("Retry") { Task { await load() } }
          }.padding(.vertical, 16)
        }
        ForEach(groups.indices, id: \.self) { index in
          let group = groups[index]
          if !group.plugins.isEmpty {
            groupHeading(group.name, viewAll: !installedOnly && query.isEmpty && category == "All")
            ForEach(group.plugins, id: \.self) { plugin in
              pluginButton(plugin)
            }
          }
        }
        if !loading, failure == nil, groups.allSatisfy({ $0.plugins.isEmpty }) {
          Text(
            !query.isEmpty || category != "All"
              ? "No plugins match this filter."
              : installedOnly ? "No plugins installed yet." : "No plugins available.")
            .foregroundStyle(NativePalette.muted).padding(.vertical, 24)
        }
        if !loading {
          NavigationLink("Plugin workspace") { PluginManagementView() }
            .foregroundStyle(NativePalette.link).padding(.vertical, 24)
        }
      }.padding(.horizontal, 20).padding(.bottom, 20)
  }
  /// The sections and rows the catalog showed last time, in the real row layout, redacted.
  @ViewBuilder private var catalogSkeleton: some View {
    let shape = rememberedShape ?? .placeholder
    ForEach(shape.groups.indices, id: \.self) { index in
      let group = shape.groups[index]
      VStack(alignment: .leading, spacing: 0) {
        groupHeading(group.name, viewAll: true)
        ForEach(group.rows.indices, id: \.self) { row in
          let item = group.rows[row]
          pluginRow(.object(["name": .string(item.name), "description": .string(item.description)]),
            label: item.action, placeholder: true)
        }
      }
    }
    .redacted(reason: .placeholder).skeletonPulse()
    .allowsHitTesting(false)
    .accessibilityElement().accessibilityLabel("Loading plugins…")
    .accessibilityIdentifier("plugins-loading")
  }
  private func groupHeading(_ name: String, viewAll: Bool) -> some View {
    HStack {
      Text(name).font(.system(size: 13)).foregroundStyle(NativePalette.faint)
      Spacer()
      if viewAll {
        Button("View all") { category = name }
          .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
      }
    }.padding(.horizontal, 4).padding(.top, 24).padding(.bottom, 8)
  }
  private func pluginButton(_ plugin: JSON) -> some View {
    Button { selected = installed(plugin) ?? plugin } label: { pluginRow(plugin) }
      .buttonStyle(.plain).accessibilityElement(children: .combine)
      .accessibilityLabel(plugin["name"].string + ", " + plugin["description"].string)
  }
  private var searchBar: some View {
    HStack(spacing: 8) {
      HStack(spacing: 7) {
        Image(systemName: "magnifyingglass").font(.system(size: 14)).foregroundStyle(NativePalette.faint)
        TextField("Search plugins", text: $query).font(.system(size: 15))
          .textInputAutocapitalization(.never).autocorrectionDisabled()
          .tint(NativePalette.chatInsertion).accessibilityIdentifier("plugin-search")
        if !query.isEmpty {
          Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
            .foregroundStyle(NativePalette.muted).accessibilityLabel("Clear search")
        }
      }.padding(.horizontal, 12).frame(height: 40).nativeGlass()
      Menu {
        Picker("Filter plugins", selection: $category.hapticSelection("plugin.category")) {
          ForEach(availableCategories, id: \.self) { Text($0).tag($0) }
        }
      } label: {
        Image(systemName: "line.3.horizontal.decrease").font(.system(size: 18))
          .frame(width: 42, height: 42).nativeGlass()
      }.accessibilityLabel("Filter plugins: " + category).accessibilityIdentifier("plugin-category")
    }.padding(.horizontal, 18).padding(.top, 2).padding(.bottom, 8)
  }
  func filtered(_ values: [JSON], usingCategory: Bool = false) -> [JSON] {
    values.filter { plugin in
      let textMatches = query.isEmpty || ["name", "description", "publisher", "category"].contains {
        plugin[$0].string.localizedCaseInsensitiveContains(query)
      }
      guard textMatches, usingCategory else { return textMatches }
      return matches(plugin, category: category)
    }
  }
  private func matches(_ plugin: JSON, category: String) -> Bool {
    switch category {
    case "All": return true
    case "Featured": return plugin["featured"].bool
    case "Team plugins": return !plugin["featured"].bool
    case "MCP": return plugin["components"].array.contains(.string("mcp"))
    default: return normalizedCategory(plugin["category"].string) == normalizedCategory(category)
    }
  }
  private func normalizedCategory(_ value: String) -> String {
    value.lowercased().replacingOccurrences(of: #"\s*(?:&|\band\b)\s*"#, with: " ", options: .regularExpression)
      .split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }
  private func actionLabel(_ plugin: JSON) -> String {
    guard let install = installed(plugin) else { return "Add" }
    if install["connections"].array.contains(where: {
      ["needs_auth", "unauthenticated", "expired", "error"].contains($0["status"].string)
    }) { return "Authorize" }
    return "Added"
  }
  private func pluginRow(_ plugin: JSON, label: String? = nil, placeholder: Bool = false) -> some View {
    HStack(spacing: 16) {
      if placeholder {
        // A plain tile: a remembered name must not bring back its brand artwork.
        RoundedRectangle(cornerRadius: 10, style: .continuous).fill(NativePalette.selection)
          .frame(width: 40, height: 40)
      } else {
        PluginCatalogMark(plugin: plugin, fallback: nil, size: 40)
      }
      VStack(alignment: .leading, spacing: 3) {
        Text(plugin["name"].string).font(.system(size: 17)).foregroundStyle(NativePalette.text)
        Text(plugin["description"].string).font(.system(size: 14))
          .foregroundStyle(NativePalette.muted).lineLimit(2)
      }.frame(maxWidth: .infinity, alignment: .leading)
      let label = label ?? actionLabel(plugin)
      Text(label).font(.system(size: 14, weight: label == "Authorize" ? .medium : .regular))
        .foregroundStyle(label == "Authorize" ? Color.white : NativePalette.text)
        .padding(.horizontal, 13).frame(height: 32)
        .background(label == "Authorize" ? NativePalette.link : NativePalette.selection, in: Capsule())
        .accessibilityHidden(true)
    }.frame(minHeight: 72).contentShape(Rectangle())
  }
  func load() async {
    loading = true
    do {
      settings = try await store.request("/api/v0/plugins"); failure = nil
      rememberShape()
    }
    catch { failure = UserFacingError.message(error) }
    loading = false
  }
  /// Remembers the plain browse view (every section, no search or filter) for the next opening.
  private func rememberShape() {
    guard !installedOnly, query.isEmpty, category == "All" else { return }
    var budget = 40
    let shape = PluginCatalogShape(
      groups: groups.filter { !$0.plugins.isEmpty }.compactMap { group in
        guard budget > 0 else { return nil }
        let rows = group.plugins.prefix(budget).map { plugin in
          PluginCatalogShape.Row(name: plugin["name"].string, description: plugin["description"].string,
            action: actionLabel(plugin))
        }
        budget -= rows.count
        return PluginCatalogShape.Group(name: group.name, rows: Array(rows))
      },
      installed: settings["installs"].array.count)
    shape.save(server: store.server)
    remembered = shape
  }
}

/// Shared app-icon treatment for catalog rows, installed counts, and the sidebar.
/// App-icon artwork fills the mark. Glyphs sit on a lit tile that follows the appearance,
/// sized by visual weight rather than canvas size, and black glyphs invert in dark mode.
/// See PluginArtwork for how the artwork is read.
struct PluginCatalogMark: View {
  let plugin: JSON
  let fallback: JSON?
  let size: CGFloat
  var allowsRemoteArtwork = true
  /// Reading artwork draws it once at 64 px; keep that out of every body pass.
  @MainActor private static var analyses: [String: (artwork: PluginArtwork, glyph: UIImage?)] = [:]
  private var key: String {
    [plugin["pluginKey"].string, plugin["key"].string, fallback?["key"].string ?? "", plugin["name"].string]
      .first { !$0.isEmpty }?.lowercased().replacingOccurrences(of: " (managed)", with: "")
      .replacingOccurrences(of: " ", with: "-") ?? ""
  }
  private var source: String {
    [plugin["logoUrl"].string, plugin["catalog"]["logoUrl"].string, fallback?["logoUrl"].string ?? ""]
      .first { !$0.isEmpty } ?? ""
  }
  private var bundled: UIImage? {
    let keys = [plugin["pluginKey"].string, plugin["key"].string,
      fallback?["key"].string ?? "", plugin["name"].string]
    for key in keys {
      let normalized = key.lowercased().replacingOccurrences(of: " (managed)", with: "")
        .replacingOccurrences(of: " ", with: "-")
      if let image = UIImage(named: "Plugin-" + normalized) { return image }
    }
    return nil
  }
  private var decoded: UIImage? {
    guard source.hasPrefix("data:image/"), source.contains(";base64,"),
      let encoded = source.components(separatedBy: ";base64,").last, encoded.count <= 350_000,
      let data = Data(base64Encoded: encoded) else { return nil }
    return UIImage(data: data)
  }
  /// The artwork's reading, and for glyphs the artwork cropped to its visible bounds.
  private func analysis(_ image: UIImage?) -> (artwork: PluginArtwork, glyph: UIImage?) {
    guard let image, let cgImage = image.cgImage else { return (PluginArtwork(style: .glyph), nil) }
    let id = key + ":" + String(source.count)
    if let known = Self.analyses[id] { return known }
    let artwork = PluginArtwork(cgImage)
    var glyph = image
    if artwork.style != .tile {
      let width = CGFloat(cgImage.width), height = CGFloat(cgImage.height)
      let crop = CGRect(
        x: artwork.bounds.minX * width, y: artwork.bounds.minY * height,
        width: artwork.bounds.width * width, height: artwork.bounds.height * height
      ).integral
      if let cropped = cgImage.cropping(to: crop) {
        glyph = UIImage(cgImage: cropped, scale: image.scale, orientation: image.imageOrientation)
      }
    }
    Self.analyses[id] = (artwork, glyph)
    return (artwork, glyph)
  }
  var body: some View {
    // Standard provider artwork ships in Assets.car. Never wait for an image URL (or
    // decode a duplicate server payload) when the app already has it.
    let (artwork, glyph) = analysis(bundled ?? decoded)
    let shape = RoundedRectangle(cornerRadius: size * 0.25, style: .continuous)
    ZStack {
      if artwork.style != .tile { PluginTileSurface() }
      if let glyph {
        drawn(Image(uiImage: glyph), artwork: artwork)
      } else if allowsRemoteArtwork, let url = URL(string: source), ["https", "http"].contains(url.scheme ?? "") {
        AsyncImage(url: url) { image in
          drawn(image, artwork: PluginArtwork(style: .glyph))
        } placeholder: { placeholder }
      } else { placeholder }
    }.frame(width: size, height: size).clipShape(shape)
      .overlay(PluginTileRim(size: size, onArtwork: artwork.style == .tile))
      .accessibilityHidden(true)
  }
  @ViewBuilder private func drawn(_ image: Image, artwork: PluginArtwork) -> some View {
    let resized = image.resizable().interpolation(.high)
    if artwork.style == .tile {
      resized.scaledToFill()
    } else {
      resized.scaledToFit()
        .modifier(DarkInversion(active: artwork.style == .monochromeGlyph))
        .frame(width: size * artwork.glyphSize.width, height: size * artwork.glyphSize.height)
    }
  }
  private var placeholder: some View {
    Image(systemName: "puzzlepiece.extension.fill")
      .font(.system(size: size * 0.46)).foregroundStyle(Color(white: 0.56))
  }
}

/// The lit tile behind plugin glyphs, matching the sidebar capsule's own gradient.
struct PluginTileSurface: View {
  @Environment(\.colorScheme) private var colorScheme
  var body: some View {
    LinearGradient(
      colors: colorScheme == .dark
        ? [Color(hex: "3A3A3C"), Color(hex: "2A2A2C")] : [.white, Color(hex: "F3F3F5")],
      startPoint: .top, endPoint: .bottom)
  }
}

/// A hairline that defines the tile's edge: a top-lit rim in dark mode, a faint outline in light.
struct PluginTileRim: View {
  @Environment(\.colorScheme) private var colorScheme
  let size: CGFloat
  var onArtwork = false
  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.25, style: .continuous)
    let width: CGFloat = size < 24 ? 0.5 : 0.75
    if colorScheme == .dark {
      shape.strokeBorder(
        LinearGradient(
          colors: [.white.opacity(onArtwork ? 0.2 : 0.16), .white.opacity(onArtwork ? 0.06 : 0.04)],
          startPoint: .top, endPoint: .bottom), lineWidth: width)
    } else {
      shape.strokeBorder(.black.opacity(onArtwork ? 0.06 : 0.1), lineWidth: width)
    }
  }
}

/// Black glyphs (GitHub, Notion) turn light on dark tiles.
private struct DarkInversion: ViewModifier {
  @Environment(\.colorScheme) private var colorScheme
  let active: Bool
  func body(content: Content) -> some View {
    if active && colorScheme == .dark { content.colorInvert() } else { content }
  }
}

struct PluginDetailView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State var plugin: JSON
  let installed: Bool
  let onChange: () async -> Void
  @State private var newlyInstalled = false
  @State private var autoConnectID: String?
  @State private var access: JSON = .null
  @State private var accessFailure: String?
  @State private var accessLoading = false
  @State private var accessGeneration = UUID()
  @State private var setup: [String: JSON] = [:]
  @State private var operation = FormOperation()
  @State private var botQuery = ""
  @FocusState private var botSearchFocused: Bool
  private var isInstalled: Bool { installed || newlyInstalled }
  private var key: String {
    plugin["pluginKey"].string.isEmpty ? plugin["key"].string : plugin["pluginKey"].string
  }
  var body: some View {
    NativeForm {
      if !isInstalled { FormStatus(operation: operation, progress: false) }
      Section {
        Text(plugin["description"].string)
        LabeledContent("Publisher", value: plugin["publisher"].string)
        LabeledContent("Version", value: plugin["version"].string)
      }
      let catalog = isInstalled ? plugin["catalog"] : plugin
      if !isInstalled, !catalog["installationSteps"].array.isEmpty {
        Section("Installation steps") {
          ForEach(Array(catalog["installationSteps"].array.enumerated()), id: \.offset) { index, step in
            Text("\(index + 1). " + step.string)
          }
        }
      }
      if !isInstalled, !catalog["setup"]["title"].string.isEmpty {
        Section("Provider setup") {
          Text(catalog["setup"]["description"].string)
          ForEach(Array(catalog["setup"]["steps"].array.enumerated()), id: \.offset) { index, step in
            Text("\(index + 1). " + step.string)
          }
          if let url = URL(string: catalog["setup"]["documentationUrl"].string) {
            Link("Provider setup guide", destination: url).foregroundStyle(NativePalette.link)
          }
        }
      }
      if isInstalled {
        ForEach(plugin["connections"].array.map { $0["id"].string }, id: \.self) { id in
          let connection = connectionBinding(id)
          Section(connection.wrappedValue["alias"].string.isEmpty ? connection.wrappedValue["name"].string : connection.wrappedValue["alias"].string) {
            NavigationLink("Connection settings") {
              PluginConnectionView(connection: connection.wrappedValue, onChange: {
                if let latest = try? await latestInstallation() { plugin = latest }
                await onChange()
              })
            }
            PluginConnectionActions(connection: connection, startAutomatically: autoConnectID == id)
          }
        }
        Section {
          NavigationLink("Package and updates") {
            InstalledPackageView(key: key) {
              if let latest = try? await latestInstallation() { plugin = latest }
              await onChange()
            }
          }
        }
        Section {
          FormStatus(operation: operation, progress: false)
          Button(role: .destructive) { Task { await uninstall() } } label: {
            ProgressButtonLabel(title: "Uninstall plugin", busyTitle: "Uninstalling…", busy: operation.busy)
          }.busyLocked(operation.busy)
        }
      } else {
        if !plugin["setupFields"].array.isEmpty {
          Section("Setup") {
            ForEach(plugin["setupFields"].array, id: \.self) { field in
              let id = field["key"].string.isEmpty ? field["id"].string : field["key"].string
              PluginFieldInput(
                field: field,
                value: Binding(get: { setup[id] ?? field["default"] }, set: { setup[id] = $0 }))
            }
          }
        }
        Button { Task { await install() } } label: {
          ProgressButtonLabel(title: "Install plugin", busyTitle: "Installing…", busy: operation.busy)
            .font(.body.weight(.semibold)).foregroundStyle(NativePalette.link)
        }.busyLocked(operation.busy)
      }
    }.scrollDismissesKeyboard(.interactively).navigationTitle(plugin["name"].string)
      .navigationBarTitleDisplayMode(.inline)
      .task(id: botQuery) {
        guard isInstalled else { return }
        access = .null
        accessFailure = nil
        do {
          try await Task.sleep(for: .milliseconds(250))
          await loadAccess()
        } catch {}
      }
      .onDisappear { setup = [:] }
  }
  private func connectionBinding(_ id: String) -> Binding<JSON> {
    Binding(
      get: { plugin["connections"].array.first(where: { $0["id"].string == id }) ?? .null },
      set: { value in
        plugin["connections"] = .array(
          plugin["connections"].array.map { $0["id"].string == id ? value : $0 })
      })
  }
  private func latestInstallation() async throws -> JSON? {
    let root = try await store.request("/api/v0/plugins")
    return root["installs"].array.first { $0["pluginKey"].string == key }
  }
  private func install() async {
    await operation.run(successEffect: nil) {
      try FormValidation.fields(plugin["setupFields"].array, values: setup)
      var responseError: Error?
      do {
        _ = try await store.request(
          "/api/v0/plugins/install", method: "POST",
          body: .object(["pluginKey": .string(key), "values": .object(setup)]))
      } catch { responseError = error }
      guard let latest = try await latestInstallation() else {
        throw responseError ?? APIError("Installation could not be confirmed. Try again.")
      }
      let needsSetup = !plugin["setupFields"].array.isEmpty || plugin["setup"]["kind"].string == "oauth_client"
        || plugin["setup"]["fields"].array.contains { $0["required"].bool }
      plugin = latest
      newlyInstalled = true
      setup = [:]
      // Retain the detail page and continue with the newly created account.
      if let account = latest["connections"].array.first,
        account["configured"].bool || (account["auth"].string == "oauth" && !needsSetup)
      {
        autoConnectID = account["id"].string
      }
      await loadAccess()
    }
  }
  private func uninstall() async {
    if await operation.run({
      var responseError: Error?
      do {
        _ = try await store.request("/api/v0/plugins/" + API.segment(key), method: "DELETE")
      } catch { responseError = error }
      // An acknowledged deletion and a lost response both reconcile against the server.
      guard try await latestInstallation() == nil else {
        throw responseError ?? APIError("The plugin is still installed. Try again.")
      }
    }) {
      dismiss()
      await onChange()
    }
  }
  private func setAccess(bot: JSON, enabled: Bool, account: String? = nil) async {
    await operation.run {
      let path =
        account.map { "/api/v0/plugin-connections/" + API.segment($0) + "/grant" }
        ?? "/api/v0/plugins/\(API.segment(key))/enablement"
      var body: [String: JSON] = ["botId": bot["id"], "enabled": .bool(enabled)]
      if account == nil { body["skillsEnabled"] = .bool(enabled) }
      var responseError: Error?
      do { _ = try await store.request(path, method: "POST", body: .object(body)) } catch {
        responseError = error
      }
      await loadAccess()
      guard let actual = access["bots"].array.first(where: { $0["id"] == bot["id"] }),
        accessFailure == nil
      else {
        throw responseError ?? APIError("Refresh bot access to confirm this change.")
      }
      let actualValue =
        account.map { actual["grantedConnectionIds"].array.contains(.string($0)) }
        ?? actual["skillsEnabled"].bool
      if actualValue != enabled {
        throw responseError ?? APIError("Access was not updated. Try again.")
      }
    }
  }
  private func loadAccess(more: Bool = false) async {
    let token = UUID()
    let query = botQuery
    accessGeneration = token
    accessLoading = true
    defer { if accessGeneration == token { accessLoading = false } }
    do {
      var next = try await store.request(
        "/api/v0/plugins/\(API.segment(key))/bot-access",
        query: [
          "limit": "60", "offset": String(more ? access["bots"].array.count : 0), "q": query,
        ])
      try Task.checkCancellation()
      guard accessGeneration == token, query == botQuery else { return }
      if more { next["bots"] = .array(access["bots"].array + next["bots"].array) }
      access = next
      accessFailure = nil
    } catch {
      if accessGeneration == token, !UserFacingError.isCancelled(error) {
        accessFailure = UserFacingError.message(error)
      }
    }
  }
}

struct PluginFieldInput: View {
  let field: JSON
  @Binding var value: JSON
  private var text: Binding<String> {
    Binding(
      get: {
        switch value {
        case .number(let n):
          return n.isFinite && n.rounded() == n && n < Double(Int.max) && n >= Double(Int.min)
            ? String(Int(n)) : String(n)
        case .string(let s): return s
        default: return ""
        }
      },
      set: { raw in
        if ["number", "integer"].contains(field["type"].string), let number = Double(raw),
          number.isFinite
        {
          value = .number(number)
        } else {
          value = .string(raw)
        }
      })
  }
  var body: some View {
    if field["secret"].bool {
      SecureField(field["label"].string, text: text)
    } else if !field["enum"].array.isEmpty {
      Picker(field["label"].string, selection: $value.hapticSelection("plugin.field")) {
        Text("Choose…").tag(JSON.null)
        ForEach(field["enum"].array, id: \.self) { option in
          Text(option.string.isEmpty ? option.pretty : option.string).tag(option)
        }
      }
    } else if field["type"].string == "boolean" {
      Toggle(field["label"].string, isOn: Binding(get: { value.bool }, set: { value = .bool($0) }))
    } else {
      LabeledContent(field["label"].string) {
        TextField(field["label"].string, text: text).multilineTextAlignment(.trailing)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled().keyboardType(
            field["format"].string == "mcp-url" ? .URL :
              ["number", "integer"].contains(field["type"].string) ? .numbersAndPunctuation : .default
          )
      }
    }
  }
}
