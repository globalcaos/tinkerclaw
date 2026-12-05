import CoreLocation
import Foundation
import Observation
import OpenClawKit
import os
import UIKit

// The location trail (JarvisTrail.kt): one position per period, queued on the phone and posted to the paired
// door (POST /api/trail, wire format v1). Off until the person holding the phone switches it on.
//
// iOS has no exact alarm and suspends an app that is not on screen. What keeps the rhythm here:
//   standard updates  held at kilometre accuracy between two positions, so the app stays awake without GPS
//                     and without Wi-Fi scans; raised to 100 m for at most 20 s once per period.
//   significant moves started with "Always" only: iOS starts the app again after it was closed or dropped.
// The blue location indicator is on whenever this runs off screen, so the person always sees it.

/// One position, as plain numbers that may cross threads.
struct JarvisFix: Equatable {
    static let source = "ios"

    var lat: Double
    var lon: Double
    var acc: Double?
    var fixAtMs: Int64
    var src = JarvisFix.source

    func ageMs(_ nowMs: Int64) -> Int64 {
        max(0, nowMs - self.fixAtMs)
    }
}

extension JarvisFix {
    init?(location: CLLocation) {
        // A negative accuracy is how iOS says that the coordinate means nothing.
        guard CLLocationCoordinate2DIsValid(location.coordinate), location.horizontalAccuracy >= 0 else { return nil }
        self.init(
            lat: location.coordinate.latitude,
            lon: location.coordinate.longitude,
            acc: location.horizontalAccuracy,
            fixAtMs: JarvisTrailRules.ms(location.timestamp))
    }
}

/// The battery reading of a trail line: the keys of the Android sample that iOS can fill. It gives no charge
/// counter, no current and no screen state.
struct JarvisTrailBattery: Equatable {
    var pct: Int?
    var charging: Bool?
    var net: String?
    /// Milliseconds since the phone started, with and without the time it slept.
    var el: Int64?
    var up: Int64?

    var json: String {
        var parts: [String] = []
        if let pct { parts.append("\"pct\":\(pct)") }
        if let charging { parts.append("\"charging\":\(charging)") }
        if let net { parts.append("\"net\":\(JarvisTrailRules.quoted(net))") }
        if let el { parts.append("\"el\":\(el)") }
        if let up { parts.append("\"up\":\(up)") }
        return "{\(parts.joined(separator: ","))}"
    }
}

/// The trail's decisions and its wire format, without any phone state.
enum JarvisTrailRules {
    static let defaultPeriodMs: Int64 = 600_000
    static let minPeriodMs: Int64 = 300_000
    static let maxPeriodMs: Int64 = 3_600_000
    static let minTimerMs: Int64 = 60000
    /// About 35 days of positions without a door; the oldest go first.
    static let maxLines = 5000
    /// A position this young costs nothing: no fresh one is asked for.
    static let freeFixMs: Int64 = 120_000
    /// The oldest known position still worth a line (it carries its own fixAt).
    static let lastFixMaxMs: Int64 = 24 * 3_600_000
    /// Without the permission, one miss an hour is enough.
    static let gateMissEveryMs: Int64 = 3_600_000
    static let sameMomentMs: Int64 = 60000
    static let goodAccuracy = 150.0
    static let maxUploadChars = 256_000
    static let maxLineChars = 4000

    static func ms(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    /// trail.periodMs: 0 pauses the trail, any other number stays inside 5 to 60 minutes. It can never switch
    /// the trail on: that is the person's own switch.
    static func periodMs(_ values: JarvisJSON) -> Int64 {
        guard let raw = (values["trail.periodMs"] as? NSNumber)?.doubleValue, raw.isFinite else {
            return self.defaultPeriodMs
        }
        if raw == 0 { return 0 }
        return Int64(min(max(raw, Double(self.minPeriodMs)), Double(self.maxPeriodMs)))
    }

    /// Opening the app takes a position only when the last one is half a period back (or the clock went back).
    static func shouldTick(_ nowMs: Int64, last: Int64, period: Int64) -> Bool {
        last <= 0 || nowMs < last || nowMs - last >= period / 2
    }

    /// A position that iOS hands over by itself starts a tick only when a whole period has passed.
    static func isDue(_ nowMs: Int64, last: Int64, period: Int64) -> Bool {
        period > 0 && (last <= 0 || nowMs < last || nowMs - last >= period)
    }

    /// From now to the next tick: last + period, never under a minute, never over a period.
    static func timerDelayMs(_ nowMs: Int64, last: Int64, period: Int64) -> Int64 {
        min(max(last + period - nowMs, self.minTimerMs), max(period, self.minTimerMs))
    }

    /// nil when a position may be asked for, else the miss's err.
    static func gate(_ permission: CLAuthorizationStatus, servicesOn: Bool) -> String? {
        switch permission {
        case .authorizedAlways, .authorizedWhenInUse: nil
        default: servicesOn ? "no-permission" : "location-off"
        }
    }

    /// Why nothing came: "While Using" gives no position to an app that iOS started off screen.
    static func noFixReason(_ permission: CLAuthorizationStatus, onScreen: Bool) -> String {
        permission == .authorizedWhenInUse && !onScreen ? "no-background-permission" : "timeout"
    }

    static func writeGateMiss(_ nowMs: Int64, last: Int64) -> Bool {
        last <= 0 || nowMs < last || nowMs - last >= self.gateMissEveryMs
    }

    static func isGood(_ fix: JarvisFix, _ nowMs: Int64) -> Bool {
        fix.ageMs(nowMs) < self.freeFixMs && (fix.acc ?? .greatestFiniteMagnitude) <= self.goodAccuracy
    }

    /// The youngest position under `maxAgeMs`; one within a minute of it that is more accurate wins.
    static func pick(_ fixes: [JarvisFix], _ nowMs: Int64, maxAgeMs: Int64) -> JarvisFix? {
        let young = fixes.filter { $0.ageMs(nowMs) < maxAgeMs }.sorted { $0.ageMs(nowMs) < $1.ageMs(nowMs) }
        guard let newest = young.first else { return nil }
        return young.filter { $0.ageMs(nowMs) - newest.ageMs(nowMs) <= self.sameMomentMs }
            .min { ($0.acc ?? .greatestFiniteMagnitude) < ($1.acc ?? .greatestFiniteMagnitude) }
    }

    /// A fresh position, else the last known one under a day, marked ":last" as Android does.
    static func choose(_ fixes: [JarvisFix], _ nowMs: Int64) -> JarvisFix? {
        if let fresh = self.pick(fixes, nowMs, maxAgeMs: self.freeFixMs) { return fresh }
        var known = self.pick(fixes, nowMs, maxAgeMs: self.lastFixMaxMs)
        known?.src = "\(JarvisFix.source):last"
        return known
    }

    static func quoted(_ text: String) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        guard let data = try? encoder.encode(text) else { return "\"\"" }
        return String(decoding: data, as: UTF8.self)
    }

    /// A position in wire format v1, the keys in Android's order.
    static func fixLine(
        t: Int64,
        fix: JarvisFix,
        why: String,
        app: Int,
        ms: Int64,
        bat: JarvisTrailBattery?) -> String
    {
        var parts = ["\"t\":\(t)", "\"ok\":true", "\"lat\":\(fix.lat)", "\"lon\":\(fix.lon)"]
        if let acc = fix.acc { parts.append("\"acc\":\((acc * 10).rounded() / 10)") }
        parts.append("\"fixAt\":\(fix.fixAtMs)")
        parts.append("\"src\":\(self.quoted(fix.src))")
        return self.close(parts, why: why, app: app, ms: ms, bat: bat)
    }

    /// A miss in wire format v1.
    static func missLine(
        t: Int64,
        err: String,
        why: String,
        app: Int,
        ms: Int64,
        bat: JarvisTrailBattery?) -> String
    {
        self.close(
            ["\"t\":\(t)", "\"ok\":false", "\"err\":\(self.quoted(err))"],
            why: why,
            app: app,
            ms: ms,
            bat: bat)
    }

    private static func close(
        _ head: [String],
        why: String,
        app: Int,
        ms: Int64,
        bat: JarvisTrailBattery?) -> String
    {
        var parts = head
        parts.append("\"why\":\(self.quoted(why))")
        parts.append("\"app\":\(app)")
        parts.append("\"ms\":\(ms)")
        if let bat { parts.append("\"bat\":\(bat.json)") }
        return "{\(parts.joined(separator: ","))}"
    }

    /// The oldest queued lines that fit in one post.
    static func batch(_ lines: [String]) -> [String] {
        var size = 0
        return Array(lines.prefix { line in
            size += line.utf8.count + 1
            return size <= self.maxUploadChars
        })
    }

    static func body(_ lines: [String]) -> String {
        lines.map { "\($0)\n" }.joined()
    }

    /// The network name the Android sample uses.
    static func net(_ status: OpenClawNetworkStatusPayload) -> String {
        if status.status != .satisfied { return "none" }
        if status.interfaces.contains(.wifi) { return "wifi" }
        if status.interfaces.contains(.cellular) { return "cell" }
        if status.interfaces.contains(.wired) { return "ethernet" }
        return "other"
    }

    /// One plain sentence for the settings screen. `lastFix` is a clock time, ready to read.
    static func sentence(
        enabled: Bool,
        paired: Bool,
        permission: CLAuthorizationStatus,
        minutes: Int,
        lastFix: String?,
        waiting: Int) -> String
    {
        if !paired { return "This needs a phone paired with a door." }
        if !enabled { return "Off. No position is recorded or sent." }
        if minutes == 0 { return "Paused: the period is set to 0." }
        switch permission {
        case .authorizedAlways, .authorizedWhenInUse: break
        case .notDetermined: return "Waiting for your answer about location."
        default: return "iOS does not give this app your location. Allow it in Settings, Location."
        }
        var text = lastFix.map { "One position every \(minutes) minutes. The last one: \($0)." }
            ?? "One position every \(minutes) minutes. None yet."
        if waiting > 0 { text += " Waiting for the door: \(waiting)." }
        if permission == .authorizedWhenInUse {
            text += " It stops when the app is closed. For all day, choose Always in Settings, Location."
        }
        return text
    }
}

/// Small files of one line per record, in a folder that stays out of backups and that the app can also open
/// while the phone is locked.
enum JarvisPrivateFiles {
    static func folder() -> URL {
        var folder = URL.applicationSupportDirectory.appending(path: "JarvisBackground", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(
            at: folder,
            withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        // On the folder, not on the files: rewriting a file makes a new one, which would lose the mark.
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
        return folder
    }

    static func lines(_ file: URL) -> [String] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return String(decoding: data, as: UTF8.self).split(separator: "\n").map(String.init)
    }

    static func write(_ lines: [String], to file: URL) throws {
        try Data(lines.map { "\($0)\n" }.joined().utf8)
            .write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    static func append(_ line: String, to file: URL) throws {
        guard FileManager.default.fileExists(atPath: file.path) else {
            try self.write([line], to: file)
            return
        }
        let handle = try FileHandle(forUpdating: file)
        defer { try? handle.close() }
        var text = "\(line)\n"
        let end = try handle.seekToEnd()
        if end > 0 {
            // A write that was cut off leaves half a line; the new one must not be glued to it.
            try handle.seek(toOffset: end - 1)
            let tail = try handle.read(upToCount: 1)
            if tail != Data("\n".utf8) { text = "\n\(text)" }
            try handle.seekToEnd()
        }
        try handle.write(contentsOf: Data(text.utf8))
    }
}

/// The lines that wait for the door.
actor JarvisTrailQueue {
    private let file: URL

    init(file: URL) {
        self.file = file
    }

    /// Adds one line at the end; when the queue is full the oldest line goes. Answers how many wait.
    @discardableResult
    func add(_ line: String, max: Int = JarvisTrailRules.maxLines) -> Int {
        let lines = JarvisPrivateFiles.lines(self.file)
        guard line.utf8.count <= JarvisTrailRules.maxLineChars, !line.contains("\n") else { return lines.count }
        do {
            if lines.count < max {
                try JarvisPrivateFiles.append(line, to: self.file)
                return lines.count + 1
            }
            let kept = Array((lines + [line]).suffix(max))
            try JarvisPrivateFiles.write(kept, to: self.file)
            return kept.count
        } catch {
            return lines.count
        }
    }

    func batch() -> [String] {
        JarvisTrailRules.batch(JarvisPrivateFiles.lines(self.file))
    }

    func count() -> Int {
        JarvisPrivateFiles.lines(self.file).count
    }

    /// Drops the lines the door took; lines written while the post ran stay.
    func remove(_ sent: [String]) {
        let gone = Set(sent)
        try? JarvisPrivateFiles.write(
            JarvisPrivateFiles.lines(self.file).filter { !gone.contains($0) },
            to: self.file)
    }

    func clear() {
        try? FileManager.default.removeItem(at: self.file)
    }
}

/// Asks iOS for the half minute it gives an app that leaves the screen, so a small post can end.
@MainActor
final class JarvisGrace {
    private var id = UIBackgroundTaskIdentifier.invalid

    init(_ name: String, onExpire: (@MainActor @Sendable () -> Void)? = nil) {
        self.id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            Task { @MainActor [weak self] in
                onExpire?()
                self?.end()
            }
        }
    }

    /// Must be called once the work is over: iOS ends an app that keeps the time it was given.
    func end() {
        guard self.id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(self.id)
        self.id = .invalid
    }
}

extension JarvisDoor {
    /// A door that answers now. Unlike resolve() it leaves `origin` alone: a background check that finds no door
    /// must not take the page on the screen down with it.
    func answeringOrigin() async -> String? {
        guard self.isDoor else { return nil }
        var tried = Set<String>()
        for candidate in (self.origin.map { [$0] } ?? []) + self.candidates where tried.insert(candidate).inserted {
            if await self.probe(candidate) { return candidate }
        }
        return nil
    }
}

/// Tells its owner when the pairing it was switched on for is over.
@MainActor
final class JarvisPairingWatch {
    struct Pairing: Equatable {
        var kind: JarvisAgentKind?
        var generation: Int
    }

    private var seen: Pairing
    private let ended: @MainActor () -> Void

    init(ended: @escaping @MainActor () -> Void) {
        self.seen = Self.current()
        self.ended = ended
        self.arm()
    }

    /// Forgotten or left for the hosted agent; or paired anew after that, which must not inherit the old switch.
    /// A kind that merely appears (the settings became readable after a restart) is no new pairing.
    nonisolated static func isOver(was: Pairing, now: Pairing) -> Bool {
        if was.kind == .door { return now.kind != .door }
        return now.kind == .door && now.generation != was.generation
    }

    private static func current() -> Pairing {
        Pairing(kind: JarvisDoor.shared.kind, generation: JarvisDoor.shared.generation)
    }

    private func arm() {
        withObservationTracking {
            _ = JarvisDoor.shared.kind
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                self?.changed()
            }
        }
    }

    private func changed() {
        self.arm()
        let now = Self.current()
        let over = Self.isOver(was: self.seen, now: now)
        self.seen = now
        if over { self.ended() }
    }
}

@MainActor
@Observable
final class JarvisTrail: NSObject {
    static let shared = JarvisTrail()

    private enum Key {
        static let enabled = "jarvis.trail.enabled"
        static let lastTick = "jarvis.trail.lastTickAt"
        static let lastGateMiss = "jarvis.trail.lastGateMissAt"
        static let lastFix = "jarvis.trail.lastFixAt"
    }

    /// The seconds in which one position is asked for at 100 m accuracy.
    private struct Window {
        let why: String
        let openedAt: Int64
        var fixes: [JarvisFix] = []
    }

    private static let windowSeconds = 20
    private static let maxPosts = 6

    /// Only the person's own switch changes this; no config value and no remote command does.
    private(set) var enabled: Bool
    private var permission = CLAuthorizationStatus.notDetermined
    private var periodMs: Int64
    private var lastFixAt: Date?
    private var waiting = 0

    private let defaults: UserDefaults
    private let queue: JarvisTrailQueue
    private let logger = Logger(subsystem: "ai.openclaw.ios", category: "JarvisTrail")
    @ObservationIgnored private var manager: CLLocationManager?
    @ObservationIgnored private var watch: JarvisPairingWatch?
    @ObservationIgnored private var window: Window?
    @ObservationIgnored private var latest: JarvisFix?
    @ObservationIgnored private var askAlways = false
    @ObservationIgnored private var uploading = false
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var windowTimer: Task<Void, Never>?
    @ObservationIgnored private var posting: Task<Bool, Never>?

    init(
        defaults: UserDefaults = .standard,
        file: URL = JarvisPrivateFiles.folder().appending(path: "trail.jsonl"))
    {
        self.defaults = defaults
        self.queue = JarvisTrailQueue(file: file)
        self.enabled = defaults.bool(forKey: Key.enabled)
        self.periodMs = JarvisTrailRules.periodMs(JarvisConfig.values)
        self.lastFixAt = defaults.object(forKey: Key.lastFix) as? Date
        super.init()
    }

    var statusLine: String {
        JarvisTrailRules.sentence(
            enabled: self.enabled,
            paired: JarvisDoor.shared.isDoor,
            permission: self.permission,
            minutes: Int(self.periodMs / 60000),
            lastFix: self.lastFixAt?.formatted(date: .abbreviated, time: .shortened),
            waiting: self.waiting)
    }

    /// Does nothing on a phone without a door, so a later pairing cannot start a trail nobody asked for.
    func setEnabled(_ on: Bool) {
        guard on else {
            self.switchOff()
            return
        }
        guard JarvisDoor.shared.isDoor else { return }
        self.defaults.set(true, forKey: Key.enabled)
        self.enabled = true
        self.observe()
        let manager = self.locationManager()
        switch manager.authorizationStatus {
        case .notDetermined:
            // iOS offers "Always" only after "While Using" was granted: the second question follows the first.
            self.askAlways = true
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse:
            manager.requestAlwaysAuthorization()
        default:
            break
        }
        self.resume("switch")
    }

    /// At every launch, also when iOS starts the app off screen because the phone moved. Safe to call again:
    /// call it after trail.periodMs changed, so a pause or a new period counts at once.
    func start() {
        self.observe()
        self.enabled = self.defaults.bool(forKey: Key.enabled)
        guard self.enabled else { return }
        self.resume("start")
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.waiting = await self.queue.count()
        }
    }

    // MARK: - Running

    private func observe() {
        guard self.watch == nil else { return }
        self.watch = JarvisPairingWatch { [weak self] in
            guard let self, self.enabled else { return }
            self.switchOff()
        }
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main)
        { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.cameOnScreen()
            }
        }
    }

    private func cameOnScreen() {
        guard self.enabled else { return }
        self.resume("open")
        // The door is often reachable now: the lines that waited in the pocket go before the next position.
        guard self.window == nil, JarvisDoor.shared.isDoor else { return }
        Task { @MainActor [weak self] in
            await self?.upload()
        }
    }

    /// The one way in: reads the period and the permission again, listens, and takes a position when it is time.
    private func resume(_ why: String) {
        guard self.enabled, JarvisDoor.shared.isDoor else { return }
        self.periodMs = JarvisTrailRules.periodMs(JarvisConfig.values)
        let manager = self.locationManager()
        self.permission = manager.authorizationStatus
        guard self.periodMs > 0 else {
            self.halt()
            return
        }
        switch self.permission {
        case .authorizedAlways, .authorizedWhenInUse:
            self.listen(manager)
            self.tick(why)
        case .notDetermined:
            self.halt()
        default:
            self.halt()
            self.tick(why)
        }
    }

    private func listen(_ manager: CLLocationManager) {
        if self.permission == .authorizedAlways { manager.startMonitoringSignificantLocationChanges() }
        // Paused updates would not start again by themselves off screen, and the trail would end unnoticed.
        manager.pausesLocationUpdatesAutomatically = false
        if Self.mayRunOffScreen {
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = true
        }
        // distanceFilter stays at its default: since iOS 16.4 an app that sets one, with this accuracy and both
        // services on, may be suspended.
        if self.window == nil { manager.desiredAccuracy = kCLLocationAccuracyKilometer }
        manager.startUpdatingLocation()
    }

    /// Stops everything, including the significant moves that would start a closed app again.
    private func halt() {
        self.timer?.cancel()
        self.windowTimer?.cancel()
        self.posting?.cancel()
        self.timer = nil
        self.windowTimer = nil
        self.window = nil
        self.latest = nil
        let manager = self.locationManager()
        manager.stopUpdatingLocation()
        manager.stopMonitoringSignificantLocationChanges()
        if Self.mayRunOffScreen { manager.allowsBackgroundLocationUpdates = false }
    }

    /// Off is off: nothing more is taken or sent, and the positions still on the phone are deleted.
    private func switchOff() {
        self.defaults.set(false, forKey: Key.enabled)
        for key in [Key.lastTick, Key.lastGateMiss, Key.lastFix] {
            self.defaults.removeObject(forKey: key)
        }
        self.enabled = false
        self.askAlways = false
        self.lastFixAt = nil
        self.waiting = 0
        self.halt()
        let queue = self.queue
        Task {
            await queue.clear()
        }
    }

    private func locationManager() -> CLLocationManager {
        if let manager = self.manager { return manager }
        let manager = CLLocationManager()
        manager.delegate = self
        self.manager = manager
        return manager
    }

    /// allowsBackgroundLocationUpdates = true ends the app at once when the Info.plist lacks this mode.
    private static let mayRunOffScreen: Bool = {
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String]
        return modes?.contains("location") == true
    }()

    private static let appBuild = Int(DeviceInfoHelper.appBuild()) ?? 0

    // MARK: - One position per period

    private func tick(_ why: String) {
        guard self.window == nil else { return }
        let now = JarvisTrailRules.ms(.now)
        let last = self.stored(Key.lastTick)
        guard JarvisTrailRules.shouldTick(now, last: last, period: self.periodMs) else {
            self.armTimer(now, last: last)
            return
        }
        self.defaults.set(now, forKey: Key.lastTick)
        self.armTimer(now, last: now)
        let window = Window(why: why, openedAt: now)
        guard self.permission == .authorizedAlways || self.permission == .authorizedWhenInUse else {
            self.finishWithoutPermission(window)
            return
        }
        self.window = window
        if let latest = self.latest, JarvisTrailRules.isGood(latest, now) {
            self.closeWindow()
            return
        }
        self.manager?.desiredAccuracy = kCLLocationAccuracyHundredMeters
        self.windowTimer = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(Self.windowSeconds))
            guard !Task.isCancelled else { return }
            self?.closeWindow()
        }
    }

    private func armTimer(_ now: Int64, last: Int64) {
        let delay = JarvisTrailRules.timerDelayMs(now, last: last, period: self.periodMs)
        self.timer?.cancel()
        self.timer = Task { @MainActor [weak self] in
            // The tolerance lets iOS join this wake-up with others.
            try? await Task.sleep(for: .milliseconds(delay), tolerance: .seconds(20))
            guard !Task.isCancelled else { return }
            self?.resume("alarm")
        }
    }

    /// Every position iOS hands over comes here; outside the window it costs one comparison.
    private func heard(_ fix: JarvisFix) {
        guard self.enabled else { return }
        if fix.fixAtMs >= self.latest?.fixAtMs ?? 0 { self.latest = fix }
        let now = JarvisTrailRules.ms(.now)
        if self.window != nil {
            self.window?.fixes.append(fix)
            if JarvisTrailRules.isGood(fix, now) { self.closeWindow() }
            return
        }
        // The timer keeps the rhythm; this catches up when iOS held it back or has only now started the app.
        if JarvisTrailRules.isDue(now, last: self.stored(Key.lastTick), period: self.periodMs) { self.resume("move") }
    }

    private func closeWindow() {
        guard let window = self.window else { return }
        self.window = nil
        self.windowTimer?.cancel()
        self.windowTimer = nil
        self.manager?.desiredAccuracy = kCLLocationAccuracyKilometer
        let now = JarvisTrailRules.ms(.now)
        let known = [self.latest, self.manager?.location.flatMap(JarvisFix.init(location:))].compactMap(\.self)
        let fix = JarvisTrailRules.choose(window.fixes + known, now)
        let onScreen = UIApplication.shared.applicationState != .background
        let err = JarvisTrailRules.noFixReason(self.permission, onScreen: onScreen)
        self.record { bat in
            if let fix {
                return JarvisTrailRules.fixLine(
                    t: window.openedAt,
                    fix: fix,
                    why: window.why,
                    app: Self.appBuild,
                    ms: now - window.openedAt,
                    bat: bat)
            }
            return JarvisTrailRules.missLine(
                t: window.openedAt,
                err: err,
                why: window.why,
                app: Self.appBuild,
                ms: now - window.openedAt,
                bat: bat)
        }
        if let fix {
            let at = Date(timeIntervalSince1970: Double(fix.fixAtMs) / 1000)
            self.lastFixAt = at
            self.defaults.set(at, forKey: Key.lastFix)
        }
    }

    private func finishWithoutPermission(_ window: Window) {
        guard JarvisTrailRules.writeGateMiss(window.openedAt, last: self.stored(Key.lastGateMiss)) else { return }
        self.defaults.set(window.openedAt, forKey: Key.lastGateMiss)
        let permission = self.permission
        self.record { bat in
            // Asked off the main thread: iOS warns that this call can block it.
            let servicesOn = await Task.detached { CLLocationManager.locationServicesEnabled() }.value
            guard let err = JarvisTrailRules.gate(permission, servicesOn: servicesOn) else { return nil }
            return JarvisTrailRules.missLine(
                t: window.openedAt,
                err: err,
                why: window.why,
                app: Self.appBuild,
                ms: JarvisTrailRules.ms(.now) - window.openedAt,
                bat: bat)
        }
    }

    /// Queues the line and posts what waits; neither happens once the trail is switched off.
    private func record(_ line: @escaping @MainActor (JarvisTrailBattery) async -> String?) {
        let grace = JarvisGrace("jarvis-trail") { [weak self] in
            self?.posting?.cancel()
        }
        Task { @MainActor [weak self] in
            defer { grace.end() }
            guard let self, let text = await line(self.battery()), self.enabled else { return }
            self.waiting = await self.queue.add(text)
            await self.upload()
        }
    }

    private func battery() async -> JarvisTrailBattery {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        let level = device.batteryLevel
        let state = device.batteryState
        let network = await NetworkStatusService().currentStatus(timeoutMs: 500)
        return JarvisTrailBattery(
            pct: level >= 0 ? Int((level * 100).rounded()) : nil,
            charging: state == .unknown ? nil : state != .unplugged,
            net: JarvisTrailRules.net(network),
            el: Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1_000_000),
            up: Int64(ProcessInfo.processInfo.systemUptime * 1000))
    }

    private func stored(_ key: String) -> Int64 {
        (self.defaults.object(forKey: key) as? NSNumber)?.int64Value ?? 0
    }

    // MARK: - The door

    /// Posts the oldest lines first. A line leaves the phone's queue only after the door answered 2xx; no door or
    /// no answer leaves everything for the next position.
    private func upload() async {
        guard !self.uploading else { return }
        self.uploading = true
        defer { self.uploading = false }
        for _ in 0..<Self.maxPosts {
            let lines = await self.queue.batch()
            guard self.enabled, !lines.isEmpty, await self.post(lines) else { break }
            await self.queue.remove(lines)
        }
        let left = await self.queue.count()
        if self.enabled { self.waiting = left }
    }

    private func post(_ lines: [String]) async -> Bool {
        let door = JarvisDoor.shared
        let origin = await door.answeringOrigin()
        // Switched off or forgotten while the door was looked for: nothing goes out.
        guard self.enabled, let origin,
              var request = door.doorRequest("/api/trail", method: "POST", origin: origin)
        else { return false }
        request.setValue("text/plain; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 15
        let ready = request
        // A task of its own, so switching off ends a post that is under way.
        let posting = Task { @MainActor in
            await door.send(ready, body: Data(JarvisTrailRules.body(lines).utf8)) != nil
        }
        self.posting = posting
        let sent = await posting.value
        self.posting = nil
        // Never a position in the log: only how many lines, and whether the door took them.
        self.logger.info("trail post lines=\(lines.count, privacy: .public) ok=\(sent, privacy: .public)")
        return sent
    }

    private func permissionChanged(_ status: CLAuthorizationStatus) {
        self.permission = status
        guard self.enabled, status != .notDetermined else { return }
        if status == .authorizedWhenInUse, self.askAlways { self.manager?.requestAlwaysAuthorization() }
        self.askAlways = false
        self.resume("permission")
    }
}

extension JarvisTrail: CLLocationManagerDelegate {
    nonisolated func locationManager(_: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let fix = locations.last.flatMap(JarvisFix.init(location:)) else { return }
        Task { @MainActor in
            self.heard(fix)
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            self.permissionChanged(status)
        }
    }
}
