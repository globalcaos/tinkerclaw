import Foundation
import Observation
import OpenClawKit
import WebKit

// FORK 2026-12-02 (need: the features of the Android app on an iPhone, as far as iOS allows). The iOS twin of
// apps/android/.../jarvis: a shell around the Tinker page plus the native helpers the page, the gateway
// and the phone's own screens share. This file: which agent this phone belongs to, and how to reach it.
//
// Two kinds of agent:
//   hosted  https://agent.example.com, signed in with Google; nothing to pair, no Tailscale.
//   door    a phone door on the owner's tailnet (scripts/phone-door), paired with a jarvis://pair link.

typealias JarvisJSON = [String: Any]

enum JarvisAgentKind: String, Sendable {
    case hosted
    case door
}

struct JarvisPairLink: Equatable, CustomStringConvertible {
    let doorOrigin: String
    let deviceToken: String
    let gatewayToken: String

    /// Never prints the tokens.
    var description: String {
        "JarvisPairLink(door=\(self.doorOrigin))"
    }
}

struct JarvisPairError: LocalizedError, Equatable {
    let message: String
    var errorDescription: String? {
        self.message
    }
}

/// Pure address and link rules (JarvisPairing.kt).
enum JarvisAddress {
    static let doorPort = 18794
    static let deviceHeader = "X-Jarvis-Device"
    static let deviceCookie = "jarvis_device"
    static let hostedOrigin = "https://agent.example.com"

    /// "100.64.0.10" or "http://100.64.0.10:18794/tinker/" -> "http://100.64.0.10:18794".
    static func normalizeOrigin(_ raw: String?) -> String? {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let text = trimmed.contains("://") ? trimmed : "http://\(trimmed)"
        guard let parts = URLComponents(string: text),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let rawHost = parts.host?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), !rawHost.isEmpty
        else { return nil }
        let host = rawHost.contains(":") ? "[\(rawHost.lowercased())]" : rawHost.lowercased()
        let port = parts.port ?? (scheme == "https" ? 443 : self.doorPort)
        guard (1...65535).contains(port) else { return nil }
        return scheme == "https" && port == 443 ? "\(scheme)://\(host)" : "\(scheme)://\(host):\(port)"
    }

    /// scheme, host and port of any http(s) URL, for same-origin checks (a plain http port is 80 here).
    static func originKey(_ raw: String?) -> String? {
        guard let raw, let parts = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = parts.host?.lowercased(), !host.isEmpty
        else { return nil }
        return "\(scheme)://\(host):\(parts.port ?? (scheme == "https" ? 443 : 80))"
    }

    static func sameOrigin(_ a: String?, _ b: String?) -> Bool {
        guard let x = self.originKey(a), let y = self.originKey(b) else { return false }
        return x == y
    }

    /// 100.64.0.0/10, the range Tailscale gives its machines. A name is never enough: Funnel hosts are public.
    static func isTailnetIP(_ host: String?) -> Bool {
        let parts = (host ?? "").split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        let octets = parts.compactMap { UInt8($0) }
        return octets.count == 4 && octets[0] == 100 && (64...127).contains(octets[1])
    }

    static func host(of origin: String) -> String? {
        URLComponents(string: origin)?.host
    }

    /// What the person is asked before a tapped link changes the agent this phone belongs to.
    static func pairPrompt(_ raw: String) -> String {
        do {
            let door = try self.parsePairLink(raw).doorOrigin
            return "\(door) will be the agent this phone belongs to. Only go on if you asked for this link."
        } catch {
            return error.localizedDescription
        }
    }

    /// The jarvis://pair?door=&device=&gw= link the door's pair page hands over.
    static func parsePairLink(_ raw: String?) throws -> JarvisPairLink {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: trimmed), parts.scheme?.lowercased() == "jarvis",
              parts.host?.lowercased() == "pair"
        else { throw JarvisPairError(message: "That is not a jarvis://pair link.") }
        func value(_ name: String) -> String {
            parts.queryItems?.first { $0.name == name }?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }
        guard let door = self.normalizeOrigin(value("door")) else {
            throw JarvisPairError(message: "The link has no valid door address.")
        }
        guard self.isTailnetIP(self.host(of: door)) else {
            throw JarvisPairError(message: "The door must be a Tailscale 100.x address.")
        }
        let device = value("device")
        guard device.range(of: "^[A-Za-z0-9._~+/=-]{8,300}$", options: .regularExpression) != nil else {
            throw JarvisPairError(message: "The link has no valid device token.")
        }
        let gateway = value("gw")
        guard gateway.range(of: "^[\\x21-\\x7E]{0,1024}$", options: .regularExpression) != nil else {
            throw JarvisPairError(message: "The gateway token in the link is malformed.")
        }
        return JarvisPairLink(doorOrigin: door, deviceToken: device, gatewayToken: gateway)
    }
}

/// Which agent this phone belongs to. Tokens live in the Keychain, the rest in UserDefaults.
@MainActor
@Observable
final class JarvisDoor {
    static let shared = JarvisDoor()

    private static let kindKey = "jarvis.agent.kind"
    private static let doorsKey = "jarvis.door.candidates"
    private static let service = "ai.tinkerclaw.jarvis.door"

    /// nil until the owner has chosen on the welcome screen.
    private(set) var kind: JarvisAgentKind?
    /// The address in use: the hosted address, or the door that answered last.
    private(set) var origin: String?
    /// Door addresses, tried in order.
    private(set) var candidates: [String]
    /// Goes up with every pairing or sign-out, so the web view loads afresh.
    private(set) var generation = 0

    private let defaults: UserDefaults
    @ObservationIgnored private var quietUntil = Date.distantPast
    @ObservationIgnored private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.httpShouldSetCookies = false
        return URLSession(configuration: config)
    }()

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.kind = defaults.string(forKey: Self.kindKey).flatMap(JarvisAgentKind.init(rawValue:))
        self.candidates = defaults.stringArray(forKey: Self.doorsKey) ?? []
        if self.kind == .hosted { self.origin = JarvisAddress.hostedOrigin }
    }

    /// iOS can start the app for a move before the phone was unlocked once after a restart. Its settings are not
    /// readable then, so the agent looks unknown until this reads them again.
    func rereadIfUnknown() {
        guard self.kind == nil,
              let kind = self.defaults.string(forKey: Self.kindKey).flatMap(JarvisAgentKind.init(rawValue:))
        else { return }
        self.candidates = self.defaults.stringArray(forKey: Self.doorsKey) ?? []
        if kind == .hosted { self.origin = JarvisAddress.hostedOrigin }
        self.kind = kind
    }

    /// True when the phone has a paired door: the trail, the photo backup and play {door path} need one.
    var isDoor: Bool {
        self.kind == .door && self.deviceToken != nil
    }

    var deviceToken: String? {
        KeychainStore.loadString(service: Self.service, account: "device")
    }

    var gatewayToken: String? {
        KeychainStore.loadString(service: Self.service, account: "gateway")
    }

    func useHosted() {
        self.setKind(.hosted)
        self.origin = JarvisAddress.hostedOrigin
        self.generation += 1
    }

    func pair(_ link: JarvisPairLink) throws {
        guard KeychainStore.saveString(link.deviceToken, service: Self.service, account: "device"),
              KeychainStore.saveString(link.gatewayToken, service: Self.service, account: "gateway")
        else { throw JarvisPairError(message: "The phone's keychain refused to store the pairing.") }
        self.setCandidates([link.doorOrigin] + self.candidates)
        self.setKind(.door)
        self.origin = nil
        self.generation += 1
    }

    /// Forgets the agent: tokens, cookies and everything the page kept on this phone.
    func forget() async {
        _ = KeychainStore.delete(service: Self.service, account: "device")
        _ = KeychainStore.delete(service: Self.service, account: "gateway")
        self.defaults.removeObject(forKey: Self.kindKey)
        self.defaults.removeObject(forKey: Self.doorsKey)
        self.kind = nil
        self.origin = nil
        self.candidates = []
        JarvisReader.shared.forget()
        JarvisWeb.forgetTripCopy()
        await WKWebsiteDataStore.default().removeData(
            ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
            modifiedSince: .distantPast)
        self.generation += 1
    }

    func setCandidates(_ list: [String]) {
        var seen = Set<String>()
        self.candidates = list.compactMap(JarvisAddress.normalizeOrigin)
            .filter { JarvisAddress.isTailnetIP(JarvisAddress.host(of: $0)) && seen.insert($0).inserted }
        self.defaults.set(self.candidates, forKey: Self.doorsKey)
    }

    private func setKind(_ kind: JarvisAgentKind) {
        self.kind = kind
        self.defaults.set(kind.rawValue, forKey: Self.kindKey)
    }

    /// Finds the address to use. Doors are probed at once; the first in list order that answers wins.
    @discardableResult
    func resolve() async -> String? {
        guard self.kind == .door else { return self.origin }
        let list = self.candidates
        let alive = await withTaskGroup(of: (String, Bool).self) { group in
            for origin in list {
                group.addTask { await (origin, self.probe(origin)) }
            }
            var up = Set<String>()
            for await (origin, ok) in group where ok {
                up.insert(origin)
            }
            return up
        }
        self.origin = list.first { alive.contains($0) }
        return self.origin
    }

    func probe(_ origin: String) async -> Bool {
        guard let url = URL(string: "\(origin)/door/health") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = 3
        guard let (data, response) = try? await self.session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200
        else { return false }
        return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) == "ok"
    }

    /// A request to the paired door with the device header; nil when this phone has no door. `path` starts with "/".
    func doorRequest(_ path: String, method: String = "GET", origin: String? = nil) -> URLRequest? {
        guard self.kind == .door, let token = self.deviceToken, let base = origin ?? self.origin,
              let url = URL(string: base + path)
        else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(token, forHTTPHeaderField: JarvisAddress.deviceHeader)
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return request
    }

    /// Sends a door request; nil on any failure or non-2xx. A 401 or 429 with Retry-After keeps the phone quiet.
    func send(_ request: URLRequest, body: Data? = nil) async -> Data? {
        guard Date() >= self.quietUntil else { return nil }
        var request = request
        if let body { request.httpBody = body }
        guard let (data, raw) = try? await self.session.data(for: request),
              let response = raw as? HTTPURLResponse
        else { return nil }
        if response.statusCode == 401 || response.statusCode == 429,
           let secs = response.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init), secs >= 0
        {
            self.quietUntil = Date().addingTimeInterval(min(secs, 900))
        }
        return (200..<300).contains(response.statusCode) ? data : nil
    }

    /// The web view sends this cookie with every request; the door strips it before passing the request on.
    func installDeviceCookie(_ origin: String) async {
        guard let token = self.deviceToken, let host = JarvisAddress.host(of: origin),
              let value = token.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
              let cookie = HTTPCookie(properties: [
                  .name: JarvisAddress.deviceCookie,
                  .value: value,
                  .domain: host,
                  .path: "/",
                  .expires: Date().addingTimeInterval(31_536_000),
                  HTTPCookiePropertyKey("HttpOnly"): "TRUE",
              ])
        else { return }
        await WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie)
    }
}
