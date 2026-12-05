import AVFoundation
import Observation
import SwiftUI
import UIKit
import WebKit

/// Where a main-frame navigation goes.
enum JarvisNavigation: Equatable {
    case load
    case signIn
    case browser
    case drop

    static func decide(url: URL, origin: String?, hosted: Bool) -> JarvisNavigation {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" || scheme == "blob" || scheme == "data" { return .load }
        guard scheme == "http" || scheme == "https" else {
            return ["mailto", "tel", "sms", "facetime", "whatsapp", "maps"].contains(scheme) ? .browser : .drop
        }
        if hosted {
            // The site sends a signed-out visitor to Google, which refuses to work inside an app's web view.
            if url.host?.lowercased() == "accounts.google.com" { return .signIn }
            if JarvisAddress.sameOrigin(url.absoluteString, origin),
               url.path == "/signin" || url.path.hasPrefix("/oauth2/start") || url.path.hasPrefix("/oauth2/sign_in")
            {
                return .signIn
            }
        }
        return JarvisAddress.sameOrigin(url.absoluteString, origin) ? .load : .browser
    }
}

/// One web view on the agent: the chat page, the trip page or the terminal (TinkerScreen/TripScreen/TerminalScreen.kt).
@MainActor
@Observable
final class JarvisWeb: NSObject {
    enum Page: String {
        case tinker = "/tinker/"
        case trip = "/trip/"
        case terminal = "/door/term/"
    }

    enum State: Equatable {
        case resolving
        case online
        case signedOut
        case offline(String)
    }

    let page: Page
    private(set) var state: State = .resolving
    private(set) var shown = false
    /// "Offline copy from ..." over the trip page.
    private(set) var note: String?

    @ObservationIgnored let webView: WKWebView
    @ObservationIgnored var onPageReady: (() -> Void)?
    @ObservationIgnored private let bridge: JarvisBridge?
    @ObservationIgnored private var loadedGeneration = -1
    @ObservationIgnored private var opening = false
    @ObservationIgnored private var downloads: [ObjectIdentifier: URL] = [:]

    init(page: Page) {
        self.page = page
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "0"
        let build = Int(info?["CFBundleVersion"] as? String ?? "") ?? 0
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "JarvisApp/\(version)"
        let bridge = page == .tinker ? JarvisBridge() : nil
        self.bridge = bridge
        if let bridge {
            config.userContentController.addUserScript(WKUserScript(
                source: JarvisBridge.documentStartScript(version: version, versionCode: build),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: false))
            config.userContentController.add(bridge, name: JarvisBridge.handlerName)
        }
        if page == .terminal {
            config.userContentController.addUserScript(WKUserScript(
                source: Self.terminalScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        self.webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        bridge?.webView = self.webView
        self.webView.navigationDelegate = self
        self.webView.uiDelegate = self
        self.webView.isOpaque = false
        self.webView.backgroundColor = JarvisLook.woodUIColor
        self.webView.scrollView.backgroundColor = JarvisLook.woodUIColor
        self.webView.scrollView.contentInsetAdjustmentBehavior = .never
        self.webView.allowsBackForwardNavigationGestures = false // the page's own edge swipes open its drawers
        #if DEBUG
        self.webView.isInspectable = true
        #endif
    }

    /// The terminal page reads the clipboard in one step, so the call has to answer at once: a prompt() does.
    private static let clipboardPrompt = "__jarvis_clipboard__"
    private static let terminalScript = """
    window.JarvisTerm = Object.freeze({
      open: function (u) { window.open(String(u), "_blank"); },
      clipboard: function () { return window.prompt("\(clipboardPrompt)") || ""; },
    });
    """

    /// Finds the agent and loads the page. `force` reloads a page that is already up.
    func open(force: Bool = false) async {
        guard !self.opening else { return }
        self.opening = true
        defer { self.opening = false }
        let door = JarvisDoor.shared
        guard let kind = door.kind else { return }
        if self.state != .online { self.state = .resolving }
        guard let origin = await door.resolve() else {
            if self.page == .trip { self.showTripCopy() }
            let tried = door.candidates.joined(separator: ", ")
            self.state = .offline("No door answered (\(tried)). Is Tailscale on?")
            return
        }
        if kind == .door { await door.installDeviceCookie(origin) }
        let tapped = self.page == .tinker ? JarvisNavigator.shared.takePage() : nil
        let fresh = self.loadedGeneration != door.generation
            || !JarvisAddress.sameOrigin(self.webView.url?.absoluteString, origin)
        self.note = nil
        self.state = .online
        if let path = tapped ?? (force || fresh ? self.page.rawValue : nil), let url = URL(string: origin + path) {
            self.loadedGeneration = door.generation
            self.webView.load(URLRequest(url: url))
        }
    }

    /// A tap that arrives while the page is up loads at once; otherwise open() takes it.
    func loadTappedPage() {
        guard self.state == .online, let origin = JarvisDoor.shared.origin,
              let path = JarvisNavigator.shared.takePage(), let url = URL(string: origin + path)
        else { return }
        self.webView.load(URLRequest(url: url))
    }

    func signIn() async {
        guard let origin = JarvisDoor.shared.origin else { return }
        do {
            if try await JarvisSignIn.shared.run(origin: origin) {
                self.state = .resolving
                await self.open(force: true)
            }
        } catch {
            self.state = .offline("The sign-in did not finish: \(error.localizedDescription)")
        }
    }

    func close() {
        self.bridge?.close()
        self.webView.stopLoading()
        self.webView.configuration.userContentController.removeAllScriptMessageHandlers()
    }

    private func failed(_ error: any Error) {
        let code = (error as NSError).code
        // A navigation this app stopped itself, or one replaced by a newer one, is not a failure.
        guard code != NSURLErrorCancelled, code != 102 else { return }
        if self.page == .trip { self.showTripCopy() }
        self.state = .offline("The page did not load (\(error.localizedDescription)).")
    }

    // MARK: the trip page's offline copy

    static func forgetTripCopy() {
        try? FileManager.default.removeItem(at: self.tripCopy)
    }

    private static var tripCopy: URL {
        URL.applicationSupportDirectory.appending(path: "jarvis-trip.html")
    }

    private func keepTripCopy() {
        guard let request = JarvisDoor.shared.doorRequest(Page.trip.rawValue) else { return }
        Task {
            guard let html = await JarvisDoor.shared.send(request), !html.isEmpty else { return }
            try? FileManager.default.createDirectory(
                at: URL.applicationSupportDirectory, withIntermediateDirectories: true)
            try? html.write(to: Self.tripCopy, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    private func showTripCopy() {
        guard let html = try? String(contentsOf: Self.tripCopy, encoding: .utf8) else {
            self.note = "Offline, no saved copy yet"
            return
        }
        let saved = (try? Self.tripCopy.resourceValues(forKeys: [.contentModificationDateKey]))?
            .contentModificationDate ?? Date()
        // No base address: the page is self-contained, and an agent address would look like a live page.
        self.webView.loadHTMLString(html, baseURL: nil)
        self.note = "Offline copy from \(saved.formatted(date: .abbreviated, time: .shortened))"
    }
}

extension JarvisWeb: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences)
    {
        preferences.preferredContentMode = .mobile
        guard let url = action.request.url else { return (.cancel, preferences) }
        if action.shouldPerformDownload { return (.download, preferences) }
        guard action.targetFrame?.isMainFrame ?? true else { return (.allow, preferences) }
        let door = JarvisDoor.shared
        switch JarvisNavigation.decide(url: url, origin: door.origin, hosted: door.kind == .hosted) {
        case .load:
            return (.allow, preferences)
        case .signIn:
            self.state = .signedOut
        case .browser:
            await UIApplication.shared.open(url)
        case .drop:
            break
        }
        return (.cancel, preferences)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async
        -> WKNavigationResponsePolicy
    {
        let http = response.response as? HTTPURLResponse
        if response.isForMainFrame, http?.statusCode == 401, JarvisDoor.shared.kind == .hosted {
            self.state = .signedOut
            return .cancel
        }
        let attachment = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased()
            .hasPrefix("attachment") ?? false
        return attachment || !response.canShowMIMEType ? .download : .allow
    }

    func webView(_ webView: WKWebView, didCommit _: WKNavigation!) {
        self.shown = true
    }

    func webView(_ webView: WKWebView, didFinish _: WKNavigation!) {
        guard JarvisAddress.sameOrigin(webView.url?.absoluteString, JarvisDoor.shared.origin) else { return }
        if self.page == .trip { self.keepTripCopy() }
        self.onPageReady?()
    }

    func webView(_ webView: WKWebView, didFail _: WKNavigation!, withError error: any Error) {
        self.failed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: any Error) {
        self.failed(error)
    }

    /// iOS drops a page's process when memory is short; without this the screen stays blank.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(_ webView: WKWebView, navigationAction _: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse _: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
}

extension JarvisWeb: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing _: URLResponse, suggestedFilename: String) async
        -> URL?
    {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let name = suggestedFilename.split(separator: "/").last.map(String.init) ?? "file"
        let file = folder.appending(path: name)
        self.downloads[ObjectIdentifier(download)] = file
        return file
    }

    /// The share sheet offers Save to Files, AirDrop and the other apps.
    func downloadDidFinish(_ download: WKDownload) {
        guard let file = self.downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        JarvisShare.present([file])
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData _: Data?) {
        self.downloads[ObjectIdentifier(download)] = nil
        Self.ask(title: "Download failed", message: error.localizedDescription, cancel: false) { _ in }
    }
}

extension JarvisWeb: WKUIDelegate {
    /// target=_blank and window.open: the agent's own pages stay here, the rest goes to the browser.
    func webView(
        _ webView: WKWebView,
        createWebViewWith _: WKWebViewConfiguration,
        for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures) -> WKWebView?
    {
        guard let url = action.request.url else { return nil }
        let door = JarvisDoor.shared
        switch JarvisNavigation.decide(url: url, origin: door.origin, hosted: door.kind == .hosted) {
        case .load: webView.load(action.request)
        case .signIn: self.state = .signedOut
        case .browser: UIApplication.shared.open(url)
        case .drop: break
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo,
        type: WKMediaCaptureType) async -> WKPermissionDecision
    {
        let port = origin.port > 0 ? ":\(origin.port)" : ""
        let own = JarvisAddress.sameOrigin(
            "\(origin.protocol)://\(origin.host)\(port)", JarvisDoor.shared.origin)
        return own && frame.isMainFrame && type == .microphone ? .grant : .deny
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame _: WKFrameInfo,
        completionHandler: @escaping @MainActor () -> Void)
    {
        Self.ask(title: nil, message: message, cancel: false) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame _: WKFrameInfo,
        completionHandler: @escaping @MainActor (Bool) -> Void)
    {
        Self.ask(title: nil, message: message, cancel: true) { completionHandler($0 != nil) }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (String?) -> Void)
    {
        if self.page == .terminal, prompt == Self.clipboardPrompt {
            let own = frame.isMainFrame
                && JarvisAddress.sameOrigin(webView.url?.absoluteString, JarvisDoor.shared.origin)
            completionHandler(own ? UIPasteboard.general.string : nil)
            return
        }
        Self.ask(title: nil, message: prompt, cancel: true, field: defaultText ?? "", done: completionHandler)
    }

    /// WebKit stops the app when a panel's answer is never given, so no window to show it on means "cancel".
    private static func ask(
        title: String?,
        message: String,
        cancel: Bool,
        field: String? = nil,
        done: @escaping @MainActor (String?) -> Void)
    {
        guard let top = JarvisShare.topController() else {
            done(nil)
            return
        }
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        if let field { alert.addTextField { $0.text = field } }
        if cancel { alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in done(nil) }) }
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            done(alert?.textFields?.first?.text ?? "")
        })
        top.present(alert, animated: true)
    }
}

struct JarvisWebContainer: UIViewRepresentable {
    let web: JarvisWeb

    func makeUIView(context _: Context) -> WKWebView {
        self.web.webView
    }

    func updateUIView(_: WKWebView, context _: Context) {}
}
