import AVFoundation
import CoreHaptics
import Foundation
import UIKit
import UserNotifications

// The fixed set of phone actions that the page (JarvisNative.buzz/say/play/notify/open/keepAwake/badge/config)
// and the agent (node commands jarvis.<verb>) share: JarvisVerbs.kt. Each takes a JSON object and answers one.

/// Native screens the page may open through JarvisNative.openNative(name).
enum JarvisScreen: String, CaseIterable, Identifiable, Sendable {
    case tinker, trip, terminal, connect, voice, screen, settings

    var id: String {
        self.rawValue
    }

    static func named(_ name: String?) -> JarvisScreen? {
        JarvisScreen(rawValue: (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }
}

/// Where open {target} and a notification tap go: a native screen, a page of the agent, or the browser.
enum JarvisOpenTarget: Equatable, Sendable {
    case screen(JarvisScreen)
    case page(String)
    case browser(String)

    /// "tinker", "trip", ... or an http(s) URL; a path ("/zen/?card=x") is a page of the agent.
    static func parse(_ raw: String?) throws -> JarvisOpenTarget {
        let value = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { throw JarvisVerbError("open: target is required") }
        if let screen = JarvisScreen.named(value) { return .screen(screen) }
        if value.hasPrefix("/"), !value.hasPrefix("//") { return .page(value) }
        let scheme = value.split(separator: ":", maxSplits: 1).first.map { $0.lowercased() } ?? ""
        guard scheme == "http" || scheme == "https", URL(string: value)?.host != nil else {
            throw JarvisVerbError("open: not a screen or an http(s) URL")
        }
        return .browser(value)
    }

    /// A full URL on one of the agent's own addresses is a page of the agent: the browser has no sign-in for it.
    func resolved(origins: [String]) -> JarvisOpenTarget {
        guard case let .browser(url) = self, origins.contains(where: { JarvisAddress.sameOrigin(url, $0) }),
              let parts = URLComponents(string: url)
        else { return self }
        let path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
        return .page(path + (parts.percentEncodedQuery.map { "?\($0)" } ?? "")
            + (parts.percentEncodedFragment.map { "#\($0)" } ?? ""))
    }

    /// The text form kept in a notification; parse() reads it back.
    var text: String {
        switch self {
        case let .screen(screen): screen.rawValue
        case let .page(path): path
        case let .browser(url): url
        }
    }
}

/// A vibration: timings = [delay, on, off, on, ...] in ms, amplitudes 0-255 or -1 (the phone's default).
struct JarvisBuzz: Equatable, Sendable {
    var timings: [Int]
    var amplitudes: [Int]?

    static func numbers(_ value: Any, _ what: String) throws -> [Int] {
        guard let list = value as? [Any] else { throw JarvisVerbError("\(what) must be a list") }
        return try list.map { item in
            guard let number = item as? NSNumber, number.doubleValue.isFinite, abs(number.doubleValue) < 1e9 else {
                throw JarvisVerbError("\(what) holds a non-number")
            }
            return number.intValue
        }
    }

    /// {pattern}: one number, or [on, off, on, ...]. At most 20 steps of 1-2000 ms and 10 s in all.
    static func pattern(_ value: Any) throws -> [Int] {
        let steps: [Int]
        if value is NSNumber {
            steps = try self.numbers([value], "buzz: pattern")
        } else {
            steps = try self.numbers(value, "buzz: pattern")
        }
        guard (1...20).contains(steps.count) else { throw JarvisVerbError("buzz: 1 to 20 steps") }
        let clamped = steps.map { min(max($0, 1), 2000) }
        guard clamped.reduce(0, +) <= 10000 else { throw JarvisVerbError("buzz: longer than 10 s") }
        return [0] + clamped
    }

    static func parse(_ args: JarvisJSON, fallback: [Int]) throws -> JarvisBuzz {
        let raw = args["timings"].flatMap { $0 is NSNull ? nil : $0 }
        let timings: [Int]
        if let raw {
            timings = try self.numbers(raw, "buzz: timings")
            guard (1...64).contains(timings.count) else { throw JarvisVerbError("buzz: timings has 1 to 64 steps") }
            guard timings.allSatisfy({ (0...10000).contains($0) }) else {
                throw JarvisVerbError("buzz: each timing is 0 to 10000 ms")
            }
            guard timings.reduce(0, +) <= 30000 else { throw JarvisVerbError("buzz: longer than 30 s") }
            guard timings.enumerated().contains(where: { $0.offset % 2 == 1 && $0.element > 0 }) else {
                throw JarvisVerbError("buzz: no step vibrates")
            }
        } else if let pattern = args["pattern"], !(pattern is NSNull) {
            timings = try self.pattern(pattern)
        } else {
            timings = fallback
        }
        guard let given = args["amplitudes"], !(given is NSNull) else { return JarvisBuzz(timings: timings) }
        let list = try self.numbers(given, "buzz: amplitudes")
        guard list.allSatisfy({ $0 == -1 || (0...255).contains($0) }) else {
            throw JarvisVerbError("buzz: each amplitude is 0 to 255, or -1")
        }
        let full = raw == nil && list.count == timings.count - 1 ? [0] + list : list
        guard full.count == timings.count else {
            throw JarvisVerbError("buzz: \(timings.count) amplitudes needed, got \(list.count)")
        }
        return JarvisBuzz(timings: timings, amplitudes: full)
    }
}

/// A notification, as the notify verb describes it.
struct JarvisNotifySpec: Equatable, Sendable {
    struct Action: Equatable, Sendable {
        var label: String
        var target: JarvisOpenTarget
    }

    var title = "Jarvis"
    var body = ""
    var tap: JarvisOpenTarget?
    /// "default", "high" (time sensitive), "silent"
    var importance = "default"
    var tag: String?
    var id: Int?
    var actions: [Action] = []
    var sound = true
    var cancel = false

    /// Same tag or id = same identifier, so a newer one replaces the older one.
    var identifier: String {
        if let tag { return "jarvis.notify.tag.\(tag)" }
        if let id { return "jarvis.notify.id.\(id)" }
        return "jarvis.notify.\(UUID().uuidString)"
    }

    static func parse(_ args: JarvisJSON, defaultImportance: String = "default") throws -> JarvisNotifySpec {
        var spec = JarvisNotifySpec()
        let tag = (args["tag"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        spec.tag = tag.isEmpty ? nil : String(tag.prefix(64))
        spec.id = (args["id"] as? NSNumber)?.intValue
        if args["cancel"] as? Bool == true {
            guard spec.tag != nil || spec.id != nil else { throw JarvisVerbError("notify: cancel needs a tag or an id") }
            spec.cancel = true
            return spec
        }
        // The old {priority} key only knew "timeSensitive"; any other value of it means a normal notification.
        let named = args["importance"] as? String ?? args["channel"] as? String
        let raw = (named ?? args["priority"] as? String ?? defaultImportance)
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch raw {
        case "", "default", "normal": spec.importance = "default"
        case "high", "timesensitive", "urgent": spec.importance = "high"
        case "silent", "low", "min": spec.importance = "silent"
        default:
            guard named == nil else {
                throw JarvisVerbError(
                    "notify: importance \(raw.prefix(30)) is not default, high, timeSensitive or silent")
            }
        }
        for item in args["actions"] as? [Any] ?? [] {
            guard let action = item as? JarvisJSON else { throw JarvisVerbError("notify: each action is {label, tap}") }
            let label = (action["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !label.isEmpty else { throw JarvisVerbError("notify: an action has no label") }
            try spec.actions.append(Action(
                label: String(label.prefix(40)),
                target: JarvisOpenTarget.parse(action["tap"] as? String)))
        }
        guard spec.actions.count <= 3 else { throw JarvisVerbError("notify: at most 3 actions") }
        let title = (args["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !title.isEmpty { spec.title = String(title.prefix(200)) }
        spec.body = String((args["body"] as? String ?? "").prefix(4000))
        if let tap = args["tap"] as? String, !tap.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            spec.tap = try JarvisOpenTarget.parse(tap)
        }
        spec.sound = (args["sound"] as? Bool ?? true) && spec.importance != "silent"
        return spec
    }
}

@MainActor
enum JarvisVerbs {
    static let names = ["buzz", "say", "play", "notify", "open", "keepAwake", "badge", "config"]

    static func run(_ verb: String, _ args: JarvisJSON) async throws -> JarvisJSON {
        switch verb {
        case "buzz":
            let long = Int(JarvisConfig.number("buzz.long", in: 50...2000))
            let short = Int(JarvisConfig.number("buzz.short", in: 20...2000))
            let gap = Int(JarvisConfig.number("buzz.gap", in: 20...2000))
            return try self.buzz(JarvisBuzz.parse(args, fallback: [0, long, gap, short]))
        case "say":
            let text = (args["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !text.isEmpty else { throw JarvisVerbError("say: text is required") }
            let voice = args["voice"] as? JarvisJSON ?? [:]
            try await JarvisSay.say(
                text: String(text.prefix(500)),
                buzz: args["buzz"] as? Bool ?? false,
                speed: (voice["speed"] as? NSNumber)?.doubleValue,
                voiceName: voice["name"] as? String,
                fx: voice["fx"] as? Bool ?? true)
            return ["queued": true]
        case "play":
            return try await JarvisPlay.shared.play(args["url"] as? String ?? "")
        case "notify":
            let spec = try JarvisNotifySpec.parse(
                args,
                defaultImportance: JarvisConfig.string("notify.importance") ?? "default")
            let result = try await JarvisNotifications.show(spec)
            if result["posted"] as? Bool == true, let vibrate = args["vibrate"], !(vibrate is NSNull) {
                var wave: JarvisJSON = ["timings": vibrate]
                wave["amplitudes"] = args["amplitudes"]
                _ = try? self.buzz(JarvisBuzz.parse(wave, fallback: []))
            }
            return result
        case "open":
            let target = try JarvisOpenTarget.parse(
                args["target"] as? String ?? args["screen"] as? String ?? args["url"] as? String)
            // iOS never lets an app bring itself, or the browser, to the front.
            guard UIApplication.shared.applicationState == .active else {
                throw JarvisVerbError("open: iOS only opens a screen while the app is in front; use notify with tap")
            }
            JarvisNavigator.shared.open(target)
            return ["opened": true]
        case "keepAwake":
            return JarvisAwake.keep(minutes: (args["minutes"] as? NSNumber)?.doubleValue ?? 0)
        case "badge":
            guard let count = args["count"] as? NSNumber else { throw JarvisVerbError("badge: count is required") }
            let value = min(max(count.intValue, 0), 999)
            guard await JarvisNotifications.authorized(ask: value > 0) else { return ["badge": value, "shown": false] }
            try await UNUserNotificationCenter.current().setBadgeCount(value)
            return ["badge": value, "shown": true]
        case "config":
            let result = try JarvisConfig.run(args)
            JarvisTrail.shared.start() // a new trail.periodMs counts at once; a trail that is off stays off
            return result
        default:
            throw JarvisVerbError("unknown verb \(verb.prefix(40))")
        }
    }

    private static var hapticEngine: CHHapticEngine?

    /// iOS plays haptics only for the app in front.
    static func buzz(_ wave: JarvisBuzz) throws -> JarvisJSON {
        guard UIApplication.shared.applicationState == .active else {
            throw JarvisVerbError("buzz: iOS only vibrates while the app is in front; use notify")
        }
        guard CHHapticEngine.capabilitiesForHardware().supportsHaptics else {
            throw JarvisVerbError("buzz: no vibrator")
        }
        var events: [CHHapticEvent] = []
        var at = 0
        for (index, ms) in wave.timings.enumerated() {
            let amplitude = wave.amplitudes?[index] ?? -1
            if index % 2 == 1, ms > 0, amplitude != 0 {
                let strength = amplitude < 0 ? 1 : Float(amplitude) / 255
                events.append(CHHapticEvent(
                    eventType: .hapticContinuous,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: strength),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.5),
                    ],
                    relativeTime: Double(at) / 1000,
                    duration: Double(ms) / 1000))
            }
            at += ms
        }
        guard !events.isEmpty else { throw JarvisVerbError("buzz: no step vibrates") }
        let engine = try CHHapticEngine()
        engine.isAutoShutdownEnabled = true
        try engine.start()
        try engine.makePlayer(with: CHHapticPattern(events: events, parameters: [])).start(atTime: 0)
        self.hapticEngine = engine // it must outlive the pattern
        return ["buzzed": true, "ms": at, "amplitudes": wave.amplitudes != nil]
    }
}

/// play {url}: a sound file, from the agent's own address (a path) or from https.
@MainActor
final class JarvisPlay {
    static let shared = JarvisPlay()
    private static let maxBytes = 20_000_000
    private var player: AVAudioPlayer?

    func play(_ raw: String) async throws -> JarvisJSON {
        let data: Data?
        let door = JarvisDoor.shared
        switch try JarvisOpenTarget.parse(raw).resolved(origins: door.candidates) {
        case let .page(path):
            guard let request = door.doorRequest(path) else {
                throw JarvisVerbError("play: a path needs a paired door; use an https URL")
            }
            data = await door.send(request)
        case let .browser(text):
            guard let url = URL(string: text), url.scheme?.lowercased() == "https" else {
                throw JarvisVerbError("play: only https URLs")
            }
            let (body, response) = try await URLSession.shared.data(from: url)
            data = (response as? HTTPURLResponse)?.statusCode == 200 ? body : nil
        case .screen:
            throw JarvisVerbError("play: not a URL")
        }
        guard let data, !data.isEmpty else { throw JarvisVerbError("play: the file did not load") }
        guard data.count <= Self.maxBytes else { throw JarvisVerbError("play: the file is too large") }
        let player = try AVAudioPlayer(data: data)
        try JarvisAudio.shared.take(.play)
        guard player.play() else {
            JarvisAudio.shared.release(.play)
            throw JarvisVerbError("play: the phone refused to play it")
        }
        self.player = player
        Task { [weak self, duration = player.duration] in
            try? await Task.sleep(for: .seconds(duration + 0.3))
            guard let self, self.player === player else { return }
            self.player = nil
            JarvisAudio.shared.release(.play)
        }
        return ["playing": true, "ms": Int(player.duration * 1000)]
    }
}

/// keepAwake {minutes}: the screen stays on while the app is in front; 0 ends it.
@MainActor
enum JarvisAwake {
    private static var task: Task<Void, Never>?

    static func keep(minutes: Double) -> JarvisJSON {
        self.task?.cancel()
        self.task = nil
        let capped = minutes.isFinite ? min(max(minutes, 0), 240) : 0
        UIApplication.shared.isIdleTimerDisabled = capped > 0
        if capped > 0 {
            self.task = Task {
                try? await Task.sleep(for: .seconds(capped * 60))
                guard !Task.isCancelled else { return }
                UIApplication.shared.isIdleTimerDisabled = false
            }
        }
        return ["minutes": capped]
    }
}

@MainActor
enum JarvisNotifications {
    nonisolated static let tapKey = "jarvis.tap"
    nonisolated static let actionPrefix = "jarvis.action."

    static func authorized(ask: Bool) async -> Bool {
        let center = UNUserNotificationCenter.current()
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return true
        case .notDetermined:
            guard ask else { return false }
            return await (try? center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        default: return false
        }
    }

    static func show(_ spec: JarvisNotifySpec) async throws -> JarvisJSON {
        let center = UNUserNotificationCenter.current()
        let identifier = spec.identifier
        var answer: JarvisJSON = ["posted": false, "identifier": identifier]
        answer["tag"] = spec.tag
        answer["id"] = spec.id
        if spec.cancel {
            center.removeDeliveredNotifications(withIdentifiers: [identifier])
            center.removePendingNotificationRequests(withIdentifiers: [identifier])
            answer["cancelled"] = true
            return answer
        }
        guard await self.authorized(ask: true) else { return answer }
        let content = UNMutableNotificationContent()
        content.title = spec.title
        content.body = spec.body
        content.sound = spec.sound ? .default : nil
        content.interruptionLevel = switch spec.importance {
        case "high": .timeSensitive
        case "silent": .passive
        default: .active
        }
        var info: [String: String] = [self.tapKey: (spec.tap ?? .screen(.tinker)).text]
        if !spec.actions.isEmpty {
            // iOS ties buttons to a registered category, so each set of labels has its own.
            let buttons = spec.actions.enumerated().map { index, action in
                UNNotificationAction(
                    identifier: "\(self.actionPrefix)\(index)",
                    title: action.label,
                    options: [.foreground])
            }
            for (index, action) in spec.actions.enumerated() {
                info["\(self.actionPrefix)\(index)"] = action.target.text
            }
            let category = UNNotificationCategory(
                identifier: "jarvis.actions." + spec.actions.map(\.label).joined(separator: "|"),
                actions: buttons,
                intentIdentifiers: [])
            var all = await center.notificationCategories()
            all.insert(category)
            center.setNotificationCategories(all)
            content.categoryIdentifier = category.identifier
        }
        content.userInfo = info
        try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
        answer["posted"] = true
        return answer
    }

    /// Where a tap on one of our notifications goes; nil for the app's other notifications.
    nonisolated static func target(userInfo: [AnyHashable: Any], action: String) -> JarvisOpenTarget? {
        guard let tap = userInfo[self.tapKey] as? String else { return nil }
        let text = action.hasPrefix(self.actionPrefix) ? userInfo[action] as? String : tap
        return try? JarvisOpenTarget.parse(text)
    }
}
