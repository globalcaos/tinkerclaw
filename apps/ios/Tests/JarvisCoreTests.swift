import Foundation
import Testing
@testable import OpenClaw

@Suite struct JarvisAddressTests {
    @Test func normalizesDoorAddresses() {
        #expect(JarvisAddress.normalizeOrigin("100.66.1.2") == "http://100.66.1.2:18794")
        #expect(JarvisAddress.normalizeOrigin(" http://100.66.1.2:18794/tinker/ ") == "http://100.66.1.2:18794")
        #expect(JarvisAddress.normalizeOrigin("https://Example.COM/x") == "https://example.com")
        #expect(JarvisAddress.normalizeOrigin("ftp://example.com") == nil)
        #expect(JarvisAddress.normalizeOrigin("") == nil)
    }

    @Test func onlyTheTailscaleRangeIsADoor() {
        #expect(JarvisAddress.isTailnetIP("100.64.0.1"))
        #expect(JarvisAddress.isTailnetIP("100.127.255.254"))
        #expect(!JarvisAddress.isTailnetIP("100.128.0.1"))
        #expect(!JarvisAddress.isTailnetIP("100.63.0.1"))
        #expect(!JarvisAddress.isTailnetIP("192.168.1.2"))
        #expect(!JarvisAddress.isTailnetIP("100.64.0.1.evil.com"))
        #expect(!JarvisAddress.isTailnetIP("100.64.0"))
    }

    @Test func comparesOriginsWithTheirDefaultPorts() {
        #expect(JarvisAddress.sameOrigin("https://a.com/x", "https://A.com:443"))
        #expect(!JarvisAddress.sameOrigin("http://a.com", "https://a.com"))
        #expect(!JarvisAddress.sameOrigin("https://a.com.evil.com", "https://a.com"))
        #expect(!JarvisAddress.sameOrigin(nil, nil))
    }

    @Test func readsAPairLink() throws {
        let link = try JarvisAddress.parsePairLink(
            "jarvis://pair?door=http%3A%2F%2F100.66.1.2%3A18794&device=abcdefgh12&gw=tok")
        #expect(link == JarvisPairLink(
            doorOrigin: "http://100.66.1.2:18794", deviceToken: "abcdefgh12", gatewayToken: "tok"))
        #expect(!"\(link)".contains("abcdefgh12"))
    }

    @Test(arguments: [
        "https://pair?door=100.66.1.2&device=abcdefgh12",
        "jarvis://pair?door=evil.com&device=abcdefgh12",
        "jarvis://pair?door=100.66.1.2&device=short",
        "jarvis://other?door=100.66.1.2&device=abcdefgh12",
    ]) func refusesABadPairLink(_ raw: String) {
        #expect(throws: JarvisPairError.self) { try JarvisAddress.parsePairLink(raw) }
    }
}

@Suite struct JarvisRoutingTests {
    @Test func linksGoWhereTheyShould() throws {
        let origin = "https://agent.example.com"
        func decide(_ text: String, hosted: Bool = true) throws -> JarvisNavigation {
            try JarvisNavigation.decide(url: #require(URL(string: text)), origin: origin, hosted: hosted)
        }
        #expect(try decide("https://agent.example.com/tinker/") == .load)
        #expect(try decide("https://agent.example.com/signin") == .signIn)
        #expect(try decide("https://agent.example.com/oauth2/start?rd=x") == .signIn)
        #expect(try decide("https://accounts.google.com/o/oauth2/auth") == .signIn)
        #expect(try decide("https://accounts.google.com/", hosted: false) == .browser)
        #expect(try decide("https://example.com/") == .browser)
        #expect(try decide("mailto:a@b.c") == .browser)
        #expect(try decide("file:///etc/passwd") == .drop)
        #expect(try decide("javascript:alert(1)") == .drop)
    }

    @Test func openTargets() throws {
        #expect(try JarvisOpenTarget.parse("Trip") == .screen(.trip))
        #expect(try JarvisOpenTarget.parse("/zen/?card=1") == .page("/zen/?card=1"))
        #expect(try JarvisOpenTarget.parse("https://a.com/x").resolved(origins: ["https://a.com"]) == .page("/x"))
        #expect(try JarvisOpenTarget.parse("https://b.com/x").resolved(origins: ["https://a.com"])
            == .browser("https://b.com/x"))
        #expect(throws: JarvisVerbError.self) { try JarvisOpenTarget.parse("//evil.com") }
        #expect(throws: JarvisVerbError.self) { try JarvisOpenTarget.parse("file:///x") }
    }

    @Test func anOldTapIsDropped() {
        var pending = JarvisPendingPage()
        let start = Date()
        pending.offer("/zen/", now: start)
        #expect(pending.take(now: start.addingTimeInterval(599)) == "/zen/")
        #expect(pending.take(now: start.addingTimeInterval(599)) == nil)
        pending.offer("/zen/", now: start)
        #expect(pending.take(now: start.addingTimeInterval(601)) == nil)
    }

    @Test func theNativeLinkNeverGoesPlainOutsideTailscale() {
        #expect(JarvisNodeLink.socketURL(origin: "https://agent.example.com")?.absoluteString
            == "wss://agent.example.com/")
        #expect(JarvisNodeLink.socketURL(origin: "http://100.66.1.2:18794")?.absoluteString
            == "ws://100.66.1.2:18794/")
        #expect(JarvisNodeLink.socketURL(origin: "http://example.com") == nil)
    }

    @Test func theSignInGoesOnlyToItsOwnHost() throws {
        let link = JarvisLinkSession()
        let own = try #require(URL(string: "wss://a.com/"))
        let other = try #require(URL(string: "wss://b.com/"))
        link.set(url: own, headers: ["Cookie": "x=1"])
        #expect(link.request(for: own).value(forHTTPHeaderField: "Cookie") == "x=1")
        #expect(link.request(for: other).value(forHTTPHeaderField: "Cookie") == nil)
        link.set(url: nil, headers: [:])
        #expect(!link.covers(own))
    }
}

@Suite struct JarvisSignInTests {
    private func callback(_ pairs: [[String]], base: String = "tinkerclaw://signed-in") throws -> URL {
        let text = try JSONEncoder().encode(pairs).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return try #require(URL(string: "\(base)?s=\(text)"))
    }

    @Test func takesOnlyTheSignInCookies() throws {
        let origin = "https://agent.example.com"
        let url = try self.callback([["_oauth2_proxy", "a|b=="], ["_oauth2_proxy_1", "c"], ["other", "d"]])
        let cookies = JarvisSignIn.cookies(from: url, origin: origin)
        #expect(cookies.map(\.name) == ["_oauth2_proxy", "_oauth2_proxy_1"])
        #expect(cookies.first?.value == "a|b==")
        #expect(cookies.allSatisfy { $0.isSecure && $0.isHTTPOnly && $0.domain == "agent.example.com" })
        let wrong = try self.callback([["_oauth2_proxy", "a"]], base: "tinkerclaw://other")
        #expect(JarvisSignIn.cookies(from: wrong, origin: origin).isEmpty)
    }
}

@Suite struct JarvisVerbParsingTests {
    @Test func buzzPatterns() throws {
        #expect(try JarvisBuzz.parse([:], fallback: [0, 1]).timings == [0, 1])
        #expect(try JarvisBuzz.parse(["pattern": 200], fallback: []).timings == [0, 200])
        #expect(try JarvisBuzz.parse(["pattern": [100, 50, 9999]], fallback: []).timings == [0, 100, 50, 2000])
        let wave = try JarvisBuzz.parse(["pattern": [100], "amplitudes": [80]], fallback: [])
        #expect(wave.amplitudes == [0, 80])
        #expect(throws: JarvisVerbError.self) { try JarvisBuzz.parse(["timings": [100]], fallback: []) }
        #expect(throws: JarvisVerbError.self) { try JarvisBuzz.parse(["timings": [0, 20000]], fallback: []) }
        #expect(throws: JarvisVerbError.self) { try JarvisBuzz.parse(["pattern": "x"], fallback: []) }
    }

    @Test func notifications() throws {
        let spec = try JarvisNotifySpec.parse([
            "title": "T", "body": "B", "tap": "/zen/?card=1", "priority": "timeSensitive", "tag": "a",
            "actions": [["label": "Open", "tap": "trip"]],
        ])
        #expect(spec.importance == "high")
        #expect(spec.tap == .page("/zen/?card=1"))
        #expect(spec.actions == [.init(label: "Open", target: .screen(.trip))])
        #expect(spec.identifier == "jarvis.notify.tag.a")
        #expect(try !JarvisNotifySpec.parse(["importance": "silent"]).sound)
        #expect(try JarvisNotifySpec.parse(["priority": "whatever"]).importance == "default")
        #expect(throws: JarvisVerbError.self) { try JarvisNotifySpec.parse(["importance": "whatever"]) }
        #expect(throws: JarvisVerbError.self) { try JarvisNotifySpec.parse(["cancel": true]) }
    }

    @Test func aTapOpensItsTarget() {
        let info: [AnyHashable: Any] = ["jarvis.tap": "/zen/", "jarvis.action.0": "trip"]
        #expect(JarvisNotifications.target(userInfo: info, action: "com.apple.UNNotificationDefaultActionIdentifier")
            == .page("/zen/"))
        #expect(JarvisNotifications.target(userInfo: info, action: "jarvis.action.0") == .screen(.trip))
        #expect(JarvisNotifications.target(userInfo: [:], action: "x") == nil)
    }

    @Test func bridgeCalls() {
        let call = JarvisBridgeCall.parse(#"{"m":"speak","a":["1",null,1.5]}"#)
        #expect(call?.method == "speak")
        #expect(call?.arg(0) == "1")
        #expect(call?.arg(1) == "")
        #expect(call?.arg(2) == "1.5")
        #expect(call?.arg(9) == "")
        #expect(JarvisBridgeCall.parse("[]") == nil)
        #expect(JarvisBridgeCall.parse(3) == nil)
    }
}
