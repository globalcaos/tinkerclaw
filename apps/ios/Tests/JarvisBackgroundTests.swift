import CoreLocation
import Foundation
import OpenClawKit
import Photos
import Testing
@testable import OpenClaw

private let minute: Int64 = 60000
private let period: Int64 = 900_000
private let now: Int64 = 1_795_980_000_000

private func scratchFile(_ name: String) throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appending(path: "jarvis-tests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder.appending(path: name)
}

private func utcCalendar() -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    return calendar
}

private func date(_ text: String) throws -> Date {
    try Date(text, strategy: .iso8601)
}

struct JarvisTrailRulesTests {
    private func fix(ageMs: Int64, acc: Double?) -> JarvisFix {
        JarvisFix(lat: 10.5, lon: 20.25, acc: acc, fixAtMs: now - ageMs)
    }

    @Test func `the period comes from the config and stays between 5 and 60 minutes`() {
        #expect(JarvisTrailRules.periodMs([:]) == 600_000)
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": 900_000]) == 900_000)
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": 1_200_000.0]) == 1_200_000)
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": 1000]) == 300_000)
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": -5]) == 300_000)
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": 86_400_000]) == 3_600_000)
        // 0 pauses; a string is not a number, so it is the default.
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": 0]) == 0)
        #expect(JarvisTrailRules.periodMs(["trail.periodMs": "0"]) == 600_000)
    }

    @Test @MainActor func `the config default is the trail's default`() {
        #expect(JarvisTrailRules.periodMs(JarvisConfig.defaults) == JarvisTrailRules.defaultPeriodMs)
    }

    @Test func `opening the app takes a position only after half a period`() {
        #expect(JarvisTrailRules.shouldTick(now, last: 0, period: period))
        #expect(!JarvisTrailRules.shouldTick(now, last: now, period: period))
        #expect(!JarvisTrailRules.shouldTick(now, last: now - period / 2 + 1, period: period))
        #expect(JarvisTrailRules.shouldTick(now, last: now - period / 2, period: period))
        // The clock went back.
        #expect(JarvisTrailRules.shouldTick(now, last: now + minute, period: period))
    }

    @Test func `a position iOS hands over by itself counts only after a whole period`() {
        #expect(JarvisTrailRules.isDue(now, last: 0, period: period))
        #expect(!JarvisTrailRules.isDue(now, last: now - period / 2, period: period))
        #expect(JarvisTrailRules.isDue(now, last: now - period, period: period))
        // Paused is never due.
        #expect(!JarvisTrailRules.isDue(now, last: 0, period: 0))
    }

    @Test func `one line per period however many positions arrive`() {
        var last: Int64 = 0
        var lines = 0
        for second in 0..<7200 {
            let at = now + Int64(second) * 1000
            if JarvisTrailRules.isDue(at, last: last, period: period) {
                last = at
                lines += 1
            }
        }
        #expect(lines == 8)
    }

    @Test func `the timer aims at the last position plus one period`() {
        #expect(JarvisTrailRules.timerDelayMs(now, last: now, period: period) == period)
        #expect(JarvisTrailRules.timerDelayMs(now + 300_000, last: now, period: period) == period - 300_000)
        #expect(JarvisTrailRules.timerDelayMs(now + period + 10000, last: now, period: period) == minute)
        #expect(JarvisTrailRules.timerDelayMs(now - 600_000, last: now, period: period) == period)
    }

    @Test func `the gate says why there is no position`() {
        #expect(JarvisTrailRules.gate(.authorizedAlways, servicesOn: true) == nil)
        #expect(JarvisTrailRules.gate(.authorizedWhenInUse, servicesOn: true) == nil)
        #expect(JarvisTrailRules.gate(.denied, servicesOn: true) == "no-permission")
        #expect(JarvisTrailRules.gate(.restricted, servicesOn: true) == "no-permission")
        #expect(JarvisTrailRules.gate(.denied, servicesOn: false) == "location-off")
        #expect(JarvisTrailRules.noFixReason(.authorizedWhenInUse, onScreen: false) == "no-background-permission")
        #expect(JarvisTrailRules.noFixReason(.authorizedWhenInUse, onScreen: true) == "timeout")
        #expect(JarvisTrailRules.noFixReason(.authorizedAlways, onScreen: false) == "timeout")
    }

    @Test func `without the permission one miss an hour is written`() {
        var last: Int64 = 0
        var written = 0
        for tick in 0..<96 {
            let at = now + Int64(tick) * period
            if JarvisTrailRules.writeGateMiss(at, last: last) {
                written += 1
                last = at
            }
        }
        #expect(written == 24)
    }

    @Test func `a fresh position wins and the more accurate one of the same moment`() {
        let coarse = self.fix(ageMs: 10000, acc: 60)
        let sharp = self.fix(ageMs: 50000, acc: 8)
        let unknown = self.fix(ageMs: 5000, acc: nil)
        #expect(JarvisTrailRules.choose([coarse, sharp, unknown], now) == sharp)
        // More than a minute apart: the younger wins although it is less accurate.
        let older = self.fix(ageMs: 10000 + minute + 1, acc: 3)
        #expect(JarvisTrailRules.choose([older, coarse], now) == coarse)
    }

    @Test func `an old position is marked as the last known one and a day is the limit`() {
        let old = self.fix(ageMs: 200_000, acc: 5)
        let chosen = JarvisTrailRules.choose([old], now)
        #expect(chosen?.src == "ios:last")
        #expect(chosen?.fixAtMs == old.fixAtMs)
        #expect(JarvisTrailRules.choose([self.fix(ageMs: 24 * 60 * minute, acc: 5)], now) == nil)
        #expect(JarvisTrailRules.choose([], now) == nil)
    }

    @Test func `a good position ends the search at once`() {
        #expect(JarvisTrailRules.isGood(self.fix(ageMs: 1000, acc: 65), now))
        #expect(!JarvisTrailRules.isGood(self.fix(ageMs: 1000, acc: 1400), now))
        #expect(!JarvisTrailRules.isGood(self.fix(ageMs: 1000, acc: nil), now))
        #expect(!JarvisTrailRules.isGood(self.fix(ageMs: 2 * minute, acc: 65), now))
    }

    @Test func `an invalid location is no position`() {
        let place = CLLocationCoordinate2D(latitude: 10.5, longitude: 20.25)
        func location(_ accuracy: Double) -> CLLocation {
            CLLocation(
                coordinate: place,
                altitude: 0,
                horizontalAccuracy: accuracy,
                verticalAccuracy: 0,
                timestamp: Date(timeIntervalSince1970: 1_795_980_000))
        }
        #expect(JarvisFix(location: location(-1)) == nil)
        #expect(JarvisFix(location: location(18)) == self.fix(ageMs: 0, acc: 18))
    }

    // The strings below are the ones JarvisTrailTest.kt holds Android to, with this phone's own source name.
    @Test func `a position line is the Android line`() {
        let fix = JarvisFix(lat: 10.5, lon: 20.25, acc: 18, fixAtMs: 1_795_979_998_000, src: "fused")
        let bat = JarvisTrailBattery(pct: 81)
        #expect(
            JarvisTrailRules.fixLine(t: now, fix: fix, why: "alarm", app: 478_999, ms: 2100, bat: bat) ==
                #"{"t":1795980000000,"ok":true,"lat":10.5,"lon":20.25,"acc":18.0,"fixAt":1795979998000,"#
                + #""src":"fused","why":"alarm","app":478999,"ms":2100,"bat":{"pct":81}}"#)
        let bare = JarvisFix(lat: 10.5, lon: 20.25, acc: nil, fixAtMs: 1_795_979_998_000, src: "network")
        #expect(
            JarvisTrailRules.fixLine(t: now, fix: bare, why: "open", app: 478_999, ms: 5, bat: nil) ==
                #"{"t":1795980000000,"ok":true,"lat":10.5,"lon":20.25,"fixAt":1795979998000,"#
                + #""src":"network","why":"open","app":478999,"ms":5}"#)
        // The accuracy is cut to a tenth of a metre.
        let long = JarvisFix(lat: 10.5, lon: 20.25, acc: 12.3456, fixAtMs: now)
        #expect(JarvisTrailRules.fixLine(t: now, fix: long, why: "start", app: 1, ms: 40, bat: nil)
            .contains(#""acc":12.3,"#))
    }

    @Test func `a miss line is the Android line`() {
        for err in ["no-permission", "no-background-permission", "location-off", "timeout"] {
            #expect(
                JarvisTrailRules.missLine(
                    t: now,
                    err: err,
                    why: "alarm",
                    app: 478_999,
                    ms: 20010,
                    bat: JarvisTrailBattery(pct: 81)) ==
                    #"{"t":1795980000000,"ok":false,"err":"\#(err)","why":"alarm","app":478999,"ms":20010,"#
                    + #""bat":{"pct":81}}"#)
        }
    }

    @Test func `the battery reading keeps Android's keys and order`() {
        let full = JarvisTrailBattery(pct: 81, charging: false, net: "wifi", el: 5000, up: 4000)
        #expect(full.json == #"{"pct":81,"charging":false,"net":"wifi","el":5000,"up":4000}"#)
        #expect(JarvisTrailBattery().json == "{}")
    }

    @Test func `the network has Android's names`() {
        func net(_ status: OpenClawNetworkPathStatus, _ used: [OpenClawNetworkInterfaceType]) -> String {
            JarvisTrailRules.net(OpenClawNetworkStatusPayload(
                status: status,
                isExpensive: false,
                isConstrained: false,
                interfaces: used))
        }
        #expect(net(.satisfied, [.wifi]) == "wifi")
        #expect(net(.satisfied, [.cellular]) == "cell")
        #expect(net(.satisfied, [.wired]) == "ethernet")
        #expect(net(.satisfied, [.other]) == "other")
        #expect(net(.unsatisfied, [.other]) == "none")
    }

    @Test func `one post takes the oldest lines under the door's limit`() {
        let lines = (1...2000).map { #"{"n":\#($0),"pad":"\#(String(repeating: "x", count: 290))"}"# }
        let sent = JarvisTrailRules.batch(lines)
        let body = JarvisTrailRules.body(sent)
        #expect(!sent.isEmpty && sent.count < lines.count)
        #expect(sent == Array(lines.prefix(sent.count)))
        #expect(body.utf8.count <= 256_000)
        #expect(body.hasSuffix("}\n"))
        #expect(body.filter { $0 == "\n" }.count == sent.count)
    }

    @Test func `the settings sentence says what is going on`() {
        func say(
            on: Bool = true,
            paired: Bool = true,
            _ permission: CLAuthorizationStatus = .authorizedAlways,
            minutes: Int = 10,
            waiting: Int = 0) -> String
        {
            JarvisTrailRules.sentence(
                enabled: on,
                paired: paired,
                permission: permission,
                minutes: minutes,
                lastFix: "14:05",
                waiting: waiting)
        }
        #expect(say(paired: false) == "This needs a phone paired with a door.")
        #expect(say(on: false) == "Off. No position is recorded or sent.")
        #expect(say(minutes: 0) == "Paused: the period is set to 0.")
        #expect(say(.denied).contains("Settings"))
        #expect(say() == "One position every 10 minutes. The last one: 14:05.")
        #expect(say(waiting: 3).hasSuffix("Waiting for the door: 3."))
        #expect(say(.authorizedWhenInUse).contains("choose Always"))
    }
}

struct JarvisTrailQueueTests {
    @Test func `the queue keeps the newest lines`() async throws {
        let file = try scratchFile("trail.jsonl")
        try JarvisPrivateFiles.write((1...5000).map { #"{"n":\#($0)}"# }, to: file)
        let queue = JarvisTrailQueue(file: file)
        #expect(await queue.add(#"{"n":5001}"#) == 5000)
        let lines = JarvisPrivateFiles.lines(file)
        #expect(lines.count == 5000)
        #expect(lines.first == #"{"n":2}"#)
        #expect(lines.last == #"{"n":5001}"#)
    }

    @Test func `a sent batch leaves the lines that came during the post`() async throws {
        let file = try scratchFile("trail.jsonl")
        let queue = JarvisTrailQueue(file: file)
        await queue.add(#"{"n":1}"#)
        await queue.add(#"{"n":2}"#)
        let sent = await queue.batch()
        await queue.add(#"{"n":3}"#)
        await queue.remove(sent)
        #expect(JarvisPrivateFiles.lines(file) == [#"{"n":3}"#])
        await queue.clear()
        #expect(await queue.count() == 0)
    }

    @Test func `a line cut off by a crash does not swallow the next one`() throws {
        let file = try scratchFile("trail.jsonl")
        try Data(#"{"n":1}\#n{"n":"#.utf8).write(to: file)
        try JarvisPrivateFiles.append(#"{"n":3}"#, to: file)
        #expect(JarvisPrivateFiles.lines(file) == [#"{"n":1}"#, #"{"n":"#, #"{"n":3}"#])
    }
}

struct JarvisPairingWatchTests {
    private typealias Pairing = JarvisPairingWatch.Pairing

    @Test func `forgetting the door or leaving it for the hosted agent ends the pairing`() {
        let door = Pairing(kind: .door, generation: 1)
        #expect(JarvisPairingWatch.isOver(was: door, now: Pairing(kind: nil, generation: 1)))
        #expect(JarvisPairingWatch.isOver(was: door, now: Pairing(kind: .hosted, generation: 2)))
        // The same phone paired again without forgetting: a fresh token, the same owner.
        #expect(!JarvisPairingWatch.isOver(was: door, now: Pairing(kind: .door, generation: 2)))
    }

    @Test func `a new pairing does not inherit a switch left on`() {
        let none = Pairing(kind: nil, generation: 0)
        #expect(JarvisPairingWatch.isOver(was: none, now: Pairing(kind: .door, generation: 1)))
        // The settings became readable after a restart: the pairing was there all along.
        #expect(!JarvisPairingWatch.isOver(was: none, now: Pairing(kind: .door, generation: 0)))
    }
}

/// Both features are off until the person switches them on, and no config value can do it.
@MainActor
struct JarvisBackgroundSwitchTests {
    private func emptyDefaults() throws -> UserDefaults {
        try #require(UserDefaults(suiteName: "jarvis-tests-\(UUID().uuidString)"))
    }

    @Test func `the trail is off by default and stays off without a door`() throws {
        let defaults = try self.emptyDefaults()
        let trail = try JarvisTrail(defaults: defaults, file: scratchFile("trail.jsonl"))
        #expect(!trail.enabled)
        try #require(!JarvisDoor.shared.isDoor)
        trail.setEnabled(true)
        #expect(!trail.enabled)
        #expect(defaults.object(forKey: "jarvis.trail.enabled") == nil)
        #expect(trail.statusLine == "This needs a phone paired with a door.")
    }

    @Test func `the photo backup is off by default and stays off without a door`() throws {
        let defaults = try self.emptyDefaults()
        let backup = try JarvisPhotoBackup(defaults: defaults, ledger: scratchFile("photobackup.tsv"))
        #expect(!backup.enabled)
        try #require(!JarvisDoor.shared.isDoor)
        backup.setEnabled(true)
        #expect(!backup.enabled)
        #expect(!backup.runNow(minutes: 5, reason: "test"))
        let status = backup.status()
        #expect(status["enabled"] as? Bool == false)
        #expect(status["running"] as? Bool == false)
        #expect(status["current"] is NSNull)
        #expect(JSONSerialization.isValidJSONObject(status))
    }
}

struct JarvisBackupRulesTests {
    private let photo = JarvisPhoto(id: "A1B2/L0/001", modifiedMs: 5, createdMs: 1_795_980_000_000)

    @Test func `five failures probe the door and twenty end the run`() {
        for count in 1...4 {
            #expect(JarvisBackupRules.afterFailure(count) == .goOn)
        }
        #expect(JarvisBackupRules.afterFailure(5) == .probeDoor)
        for count in 6...19 {
            #expect(JarvisBackupRules.afterFailure(count) == .goOn)
        }
        #expect(JarvisBackupRules.afterFailure(20) == .stop)
    }

    @Test func `the manifest is read as path and size`() {
        let data = Data(#"{"files":[["DCIM/2026-11/a.HEIC",12],["b.jpg",5000000000],["broken"]]}"#.utf8)
        #expect(JarvisBackupRules.manifest(data) == ["DCIM/2026-11/a.HEIC": 12, "b.jpg": 5_000_000_000])
        #expect(JarvisBackupRules.manifest(Data(#"{"files":[]}"#.utf8)) == [:])
        #expect(JarvisBackupRules.manifest(Data("<html>".utf8)) == nil)
        #expect(JarvisBackupRules.manifest(Data(#"{"error":"unauthorized"}"#.utf8)) == nil)
    }

    @Test func `a photo is left alone only while the door holds what was sent`() {
        let record = JarvisPhotoRecord(id: self.photo.id, modifiedMs: 5, size: 12, path: "p")
        #expect(!JarvisBackupRules.needsWork(self.photo, record: record, manifest: ["p": 12]))
        #expect(JarvisBackupRules.needsWork(self.photo, record: nil, manifest: ["p": 12]))
        #expect(JarvisBackupRules.needsWork(self.photo, record: record, manifest: [:]))
        #expect(JarvisBackupRules.needsWork(self.photo, record: record, manifest: ["p": 11]))
        var changed = self.photo
        changed.modifiedMs = 6
        #expect(JarvisBackupRules.needsWork(changed, record: record, manifest: ["p": 12]))
    }

    @Test func `a photo gets its month and its own name`() throws {
        // The month is counted in UTC, so the same photo has one folder wherever the phone is.
        let newYear = try JarvisTrailRules.ms(date("2026-12-31T23:30:00Z"))
        #expect(JarvisBackupRules.folder(newYear) == "DCIM/2026-12")
        #expect(JarvisBackupRules.folder(nil) == "DCIM/undated")
        #expect(self.path(name: "IMG_0001.HEIC") == "DCIM/2026-11/IMG_0001.HEIC")
    }

    private func path(
        name: String,
        size: Int64 = 12,
        recorded: String? = nil,
        taken: Set<String> = [],
        manifest: [String: Int64] = [:]) -> String
    {
        JarvisBackupRules.path(
            for: self.photo,
            name: name,
            size: size,
            recorded: recorded,
            taken: taken,
            manifest: manifest)
    }

    @Test func `two photos of one name never share a file`() {
        let plain = "DCIM/2026-11/IMG_0001.HEIC"
        let hash = JarvisBackupRules.shortHash(self.photo.id)
        let hashed = "DCIM/2026-11/IMG_0001-\(hash).HEIC"
        #expect(hash.count == 8)
        #expect(self.path(name: "IMG_0001.HEIC", taken: [plain]) == hashed)
        // The local record is gone and the door holds another picture there.
        #expect(self.path(name: "IMG_0001.HEIC", manifest: [plain: 99]) == hashed)
        // The same size: it is this picture, sent before the app was installed again.
        #expect(self.path(name: "IMG_0001.HEIC", manifest: [plain: 12]) == plain)
        // A place once given stays, whatever else turns up.
        #expect(self.path(name: "IMG_0001.HEIC", recorded: plain, manifest: [plain: 99]) == plain)
    }

    @Test func `a name the door would refuse is made safe`() {
        func name(_ raw: String) -> String {
            let parts = JarvisBackupRules.nameParts(raw)
            return parts.stem + parts.ext
        }
        #expect(name("IMG_0001.HEIC") == "IMG_0001.HEIC")
        #expect(name("a/b\\c\u{7}.jpg") == "a_b_c_.jpg")
        #expect(name("x.jarvis-part-1.jpg") == "x_jarvis-part_1.jpg")
        #expect(name("") == "photo")
        #expect(!name("..").hasPrefix("."))
        #expect(name("Fotografía 🌊.png") == "Fotografía 🌊.png")
        let long = name(String(repeating: "ñ", count: 300) + ".jpg")
        #expect(long.utf8.count <= 204)
        #expect(long.hasSuffix(".jpg"))
    }

    @Test func `the upload address survives the door's query parser`() throws {
        let target = JarvisBackupRules.uploadTarget("DCIM/2026-11/a+b & c=é.jpg", mtimeMs: 1_795_980_000_000)
        #expect(target ==
            "/door/backup/file?path=DCIM/2026-11/a%2Bb%20%26%20c%3D%C3%A9.jpg&mtime=1795980000000")
        #expect(URL(string: "http://100.64.0.1:18794" + target) != nil)
    }

    @Test func `only a plain https address counts as the public one`() {
        func origin(_ value: String) -> String? {
            JarvisBackupRules.publicOrigin(Data(#"{"id":"x","publicOrigin":"\#(value)"}"#.utf8))
        }
        #expect(origin("https://host.example.net") == "https://host.example.net")
        #expect(origin("http://host.example.net") == nil)
        #expect(origin("https://host.example.net/path") == nil)
        #expect(JarvisBackupRules.publicOrigin(Data(#"{"publicOrigin":null}"#.utf8)) == nil)
    }

    @Test func `a record survives its file`() {
        let record = JarvisPhotoRecord(id: "A1B2/L0/001", modifiedMs: 5, size: 12, path: "DCIM/2026-11/a b.HEIC")
        #expect(JarvisPhotoRecord(line: record.line) == record)
        #expect(JarvisPhotoRecord(line: "5\t12\tDCIM/cut") == nil)
        #expect(JarvisPhotoRecord(line: "") == nil)
    }

    @Test func `the next night is the next two o'clock`() throws {
        let calendar = utcCalendar()
        func night(_ from: String, _ extra: Int = 0) throws -> Date {
            try JarvisBackupRules.nextNight(date(from), extraDays: extra, calendar: calendar)
        }
        #expect(try night("2026-12-02T14:00:00Z") == date("2026-12-03T02:00:00Z"))
        #expect(try night("2026-12-02T01:59:00Z") == date("2026-12-02T02:00:00Z"))
        #expect(try night("2026-12-02T02:00:00Z") == date("2026-12-03T02:00:00Z"))
        #expect(try night("2026-12-02T03:00:00Z", 6) == date("2026-12-09T02:00:00Z"))
    }

    @Test func `the next run follows from how the last one ended`() throws {
        let calendar = utcCalendar()
        func next(_ run: JarvisBackupRun, cut: Bool, at: String) throws -> Date {
            try JarvisBackupRules.nextDue(run, cutShort: cut, ended: date(at), calendar: calendar)
        }
        var run = JarvisBackupRun(reason: "night", startedAt: "", budgetMinutes: 60)
        // No door: soon again.
        run.stop = "error: door not reachable"
        #expect(try next(run, cut: false, at: "2026-12-02T14:00:00Z") == date("2026-12-02T14:15:00Z"))
        // Pictures left: the next night, or soon when iOS cut a night short.
        run.stop = "time budget used"
        run.remaining = 40
        #expect(try next(run, cut: false, at: "2026-12-02T03:00:00Z") == date("2026-12-03T02:00:00Z"))
        #expect(try next(run, cut: true, at: "2026-12-02T03:00:00Z") == date("2026-12-02T03:15:00Z"))
        #expect(try next(run, cut: true, at: "2026-12-02T06:00:00Z") == date("2026-12-03T02:00:00Z"))
        // Everything is there: a week on. One failed picture is enough to stay nightly.
        run.stop = "done"
        run.remaining = 0
        #expect(try next(run, cut: false, at: "2026-12-02T03:00:00Z") == date("2026-12-09T02:00:00Z"))
        run.failed = 1
        run.remaining = 1
        #expect(try next(run, cut: false, at: "2026-12-02T03:00:00Z") == date("2026-12-03T02:00:00Z"))
    }

    @Test func `a run reports under Android's keys`() throws {
        var run = JarvisBackupRun(reason: "night", startedAt: "2026-12-02T02:00:00.000Z", budgetMinutes: 60)
        run.uploaded = 3
        run.route = "tailscale"
        let json = try #require(run.json)
        #expect(Set(json.keys) == ["reason", "startedAt", "budgetMinutes", "uploaded", "bytes", "failed", "route"])
        #expect(json["uploaded"] as? Int == 3)
        #expect(JarvisBackupRules.access(.authorized) == "all")
        #expect(JarvisBackupRules.access(.limited) == "selected only")
        #expect(JarvisBackupRules.access(.denied) == "none")
        #expect(JarvisBackupRules.minutes(0) == 1)
        #expect(JarvisBackupRules.minutes(500) == 120)
        #expect(JarvisBackupRules.minutes(.nan) == 10)
    }

    @Test func `the settings sentence says where the backup stands`() {
        func say(
            on: Bool = true,
            _ access: PHAuthorizationStatus = .authorized,
            night: Bool = true,
            current: JarvisBackupRun? = nil,
            last: JarvisBackupRun? = nil) -> String
        {
            JarvisBackupRules.sentence(
                enabled: on,
                paired: true,
                access: access,
                nightAllowed: night,
                current: current,
                last: last,
                next: "3 Dec, 02:00")
        }
        var run = JarvisBackupRun(reason: "night", startedAt: "", budgetMinutes: 60)
        #expect(say(on: false) == "Off. No photo leaves this phone.")
        #expect(say(.denied).contains("Settings"))
        #expect(say(current: run) == "Looking for photos to send.")
        run.uploaded = 12
        run.remaining = 30
        #expect(say(current: run) == "Sending photos: 12 sent, 30 left.")
        #expect(say(last: run).hasPrefix("12 photos sent in the last run, 30 left."))
        run.remaining = 0
        run.phonePictures = 400
        #expect(say(last: run).hasPrefix("All 400 photos are with the door."))
        #expect(say(night: false).contains("Background App Refresh"))
    }
}
