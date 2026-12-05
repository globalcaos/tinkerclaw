import Foundation
import OpenClawKit
import os
import WebKit

// The native link (camera, location, notifications, jarvis.* commands) to the agent this phone belongs to.
// Both agents sit behind a gate in front of the gateway: the door wants the device header, the hosted one
// wants the Google sign-in cookie. The gateway's own client knows neither, so this session adds them.

final class JarvisLinkSession: WebSocketSessioning, @unchecked Sendable {
    static let shared = JarvisLinkSession()

    private struct Gate {
        var host: String
        var port: Int?
        var headers: [String: String]
    }

    private let gate = OSAllocatedUnfairLock<Gate?>(initialState: nil)
    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        return URLSession(configuration: config)
    }()

    func set(url: URL?, headers: [String: String]) {
        let next = url.flatMap { url in url.host.map { Gate(host: $0, port: url.port, headers: headers) } }
        self.gate.withLock { $0 = next }
    }

    func covers(_ url: URL) -> Bool {
        self.gate.withLock { $0.map { $0.host == url.host && $0.port == url.port } ?? false }
    }

    /// Read on every connect, so a renewed sign-in is used by the next reconnect.
    func request(for url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        guard self.covers(url) else { return request }
        for (name, value) in self.gate.withLock({ $0?.headers ?? [:] }) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        return request
    }

    func makeWebSocketTask(url: URL) -> WebSocketTaskBox {
        let task = self.session.webSocketTask(with: self.request(for: url))
        task.maximumMessageSize = 16 * 1024 * 1024
        return WebSocketTaskBox(task: task)
    }
}

@MainActor
enum JarvisNodeLink {
    private static var connected: (url: URL, token: String)?

    /// ws:// is only for a paired door: its traffic runs inside Tailscale's own encryption.
    nonisolated static func socketURL(origin: String) -> URL? {
        guard var parts = URLComponents(string: origin), let host = parts.host else { return nil }
        switch parts.scheme {
        case "https": parts.scheme = "wss"
        case "http" where JarvisAddress.isTailnetIP(host): parts.scheme = "ws"
        default: return nil
        }
        parts.path = "/"
        return parts.url
    }

    /// The session to use for `url`, or nil when it is an ordinary gateway.
    nonisolated static func sessionBox(for url: URL) -> WebSocketSessionBox? {
        JarvisLinkSession.shared.covers(url) ? WebSocketSessionBox(session: JarvisLinkSession.shared) : nil
    }

    /// Called when the agent's page is up: by then the sign-in is known to be good.
    static func connect(page webView: WKWebView, controller: GatewayConnectionController) async {
        let door = JarvisDoor.shared
        guard let origin = door.origin, let url = self.socketURL(origin: origin) else { return }
        var headers: [String: String] = [:]
        let token: String
        switch door.kind {
        case .door:
            guard let device = door.deviceToken else { return }
            headers[JarvisAddress.deviceHeader] = device
            token = door.gatewayToken ?? ""
        case .hosted:
            guard let host = url.host else { return }
            let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
                .filter { $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == host }
            headers["Cookie"] = cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
            // The page signs in to its own gateway with this token; it is kept in memory only.
            token = await (try? webView.callAsyncJavaScript(
                "return (window.__TINKER_CONFIG && window.__TINKER_CONFIG.token) || '';",
                arguments: [:],
                in: nil,
                contentWorld: .page) as? String) ?? ""
        case nil:
            return
        }
        guard !token.isEmpty else { return }
        JarvisLinkSession.shared.set(url: url, headers: headers)
        if let connected = self.connected, connected == (url, token) { return }
        self.connected = (url, token)
        controller.connectJarvis(url: url, token: token)
    }

    static func disconnect(appModel: NodeAppModel) {
        self.connected = nil
        JarvisLinkSession.shared.set(url: nil, headers: [:])
        appModel.disconnectGateway()
    }
}
