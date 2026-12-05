import BackgroundTasks
import CryptoKit
import Foundation
import Network
import Observation
import OpenClawKit
import os
import Photos

// The photo backup (PhotoBackup.kt): the original of every picture goes to the paired door, newest first, one
// file per PUT. The door keeps them under its own folder for this phone and says what it has in
// GET /door/backup/manifest (path + size), so a run that is cut off loses nothing. Off until the person holding
// the phone switches it on.
//
// iOS decides when a night run starts (BGProcessingTask: the phone is idle, usually on its charger) and how long
// it lasts, some minutes at a time. A night that was cut short goes on a quarter of an hour later until 06:00.

/// What one run did; the keys are the ones of the Android status.
struct JarvisBackupRun: Codable, Equatable {
    var reason: String
    var startedAt: String
    var budgetMinutes: Int
    var uploaded = 0
    var bytes: Int64 = 0
    var failed = 0
    var route: String?
    var phonePictures: Int?
    var alreadyOnPi: Int?
    var pendingAtStart: Int?
    var remaining: Int?
    var lastError: String?
    var endedAt: String?
    var stop: String?
    var phase: String?

    /// The door holds every picture of this phone.
    var caughtUp: Bool {
        self.remaining == 0 && self.failed == 0
    }

    /// It never came to the pictures: no door, no access.
    var couldNotStart: Bool {
        self.stop?.hasPrefix("error") == true
    }

    var json: JarvisJSON? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? JarvisJSON
    }
}

/// One picture of the library, without its content.
struct JarvisPhoto: Equatable {
    var id: String
    var modifiedMs: Int64
    var createdMs: Int64?
}

/// What is known of a picture the door has: iOS tells an original's size only after writing it to a file, so
/// without this every run would write out every picture again.
struct JarvisPhotoRecord: Equatable {
    var id: String
    var modifiedMs: Int64
    var size: Int64
    var path: String

    var line: String {
        "\(self.modifiedMs)\t\(self.size)\t\(self.path)\t\(self.id)"
    }
}

extension JarvisPhotoRecord {
    init?(line: String) {
        let parts = line.split(separator: "\t", omittingEmptySubsequences: false)
        guard parts.count == 4, let modified = Int64(parts[0]), let size = Int64(parts[1]),
              !parts[2].isEmpty, !parts[3].isEmpty
        else { return nil }
        self.init(id: String(parts[3]), modifiedMs: modified, size: size, path: String(parts[2]))
    }
}

enum JarvisBackupError: LocalizedError, Equatable {
    case noAccess
    case noDoor
    case noManifest
    case refused
    case gone
    case noOriginal
    case slow
    case http(Int)

    var errorDescription: String? {
        switch self {
        case .noAccess: "iOS does not give this app the photos"
        case .noDoor: "door not reachable and no public address known yet"
        case .noManifest: "manifest not readable"
        case .refused: "the door no longer accepts this phone"
        case .gone: "the photo is no longer on the phone"
        case .noOriginal: "the photo has no original file"
        case .slow: "iOS did not hand over the original in time"
        case let .http(code): "HTTP \(code)"
        }
    }
}

/// The backup's decisions, without any phone state.
enum JarvisBackupRules {
    static let nightHour = 2
    static let nightEndHour = 6
    static let nightMinutes = 60.0
    static let weekExtraDays = 6
    static let retrySeconds: TimeInterval = 15 * 60
    static let failuresBeforeProbe = 5
    static let failuresInARowMax = 20
    /// The door refuses a name with this in it: it marks an upload that is still under way.
    private static let partMark = ".jarvis-part-"
    /// The door takes 255 bytes per name; this leaves room for the hash and the extension.
    private static let maxStemBytes = 200
    private static let maxExtensionBytes = 20

    enum AfterFailure: Equatable {
        case goOn
        case probeDoor
        case stop
    }

    /// Five failures in a row ask whether the door is still there; when it is, the files failed, and twenty in a
    /// row end the run.
    static func afterFailure(_ inARow: Int) -> AfterFailure {
        if inARow == self.failuresBeforeProbe { return .probeDoor }
        return inARow >= self.failuresInARowMax ? .stop : .goOn
    }

    /// The door's manifest: {files: [[path, size], ...]}; nil when it is something else.
    static func manifest(_ data: Data) -> [String: Int64]? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? JarvisJSON,
              let files = root["files"] as? [Any]
        else { return nil }
        var sizes: [String: Int64] = [:]
        for case let row as [Any] in files where row.count >= 2 {
            guard let path = row[0] as? String, let size = row[1] as? NSNumber else { continue }
            sizes[path] = size.int64Value
        }
        return sizes
    }

    /// False only when the door still holds the very file this phone sent for the picture as it is now.
    static func needsWork(_ photo: JarvisPhoto, record: JarvisPhotoRecord?, manifest: [String: Int64]) -> Bool {
        guard let record, record.modifiedMs == photo.modifiedMs else { return true }
        return manifest[record.path] != record.size
    }

    /// DCIM/2026-03, counted in UTC: a phone that travels must not give the same picture another folder.
    static func folder(_ createdMs: Int64?) -> String {
        guard let createdMs else { return "DCIM/undated" }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let parts = calendar.dateComponents(
            [.year, .month],
            from: Date(timeIntervalSince1970: Double(createdMs) / 1000))
        return String(format: "DCIM/%04d-%02d", parts.year ?? 0, parts.month ?? 0)
    }

    /// The name in two parts that the door accepts: no slash, no control character, not too long.
    static func nameParts(_ raw: String) -> (stem: String, ext: String) {
        var scalars = String.UnicodeScalarView()
        for scalar in raw.unicodeScalars {
            let bad = scalar.value < 32 || scalar.value == 127 || scalar == "/" || scalar == "\\"
            scalars.append(bad ? "_" : scalar)
        }
        let name = String(scalars).replacingOccurrences(of: self.partMark, with: "_jarvis-part_")
        var stem = name
        var ext = ""
        if let dot = name.lastIndex(of: "."), dot != name.startIndex,
           name[dot...].utf8.count <= self.maxExtensionBytes
        {
            stem = String(name[..<dot])
            ext = String(name[dot...])
        }
        while stem.utf8.count > self.maxStemBytes {
            stem.removeLast()
        }
        if stem.allSatisfy({ $0 == "." }) { stem = "photo" }
        return (stem, ext)
    }

    /// Where the picture goes. The place it already has stays. A new one gets its own name, and a short hash of
    /// its identifier when that name belongs to another picture: cameras start again at IMG_0001, and a file the
    /// door holds is never overwritten by a different picture.
    static func path(
        for photo: JarvisPhoto,
        name: String,
        size: Int64,
        recorded: String?,
        taken: Set<String>,
        manifest: [String: Int64]) -> String
    {
        if let recorded { return recorded }
        let folder = self.folder(photo.createdMs)
        let parts = self.nameParts(name)
        let plain = "\(folder)/\(parts.stem)\(parts.ext)"
        if !taken.contains(plain), manifest[plain] == nil || manifest[plain] == size { return plain }
        return "\(folder)/\(parts.stem)-\(self.shortHash(photo.id))\(parts.ext)"
    }

    static func shortHash(_ id: String) -> String {
        SHA256.hash(data: Data(id.utf8)).prefix(4).map { String(format: "%02x", $0) }.joined()
    }

    /// The PUT's address. Everything but letters, digits and -._~/ is escaped: a "+" left as it is reaches the
    /// door as a space.
    static func uploadTarget(_ path: String, mtimeMs: Int64) -> String {
        var plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
        plain.insert(charactersIn: "0123456789-._~/")
        let escaped = path.addingPercentEncoding(withAllowedCharacters: plain) ?? ""
        return "/door/backup/file?path=\(escaped)&mtime=\(mtimeMs)"
    }

    /// The public address the door names, which forwards /door/backup/ only; anything else is not one.
    static func publicOrigin(_ whoami: Data) -> String? {
        let root = try? JSONSerialization.jsonObject(with: whoami) as? JarvisJSON
        guard let origin = root?["publicOrigin"] as? String,
              origin.range(of: "^https://[A-Za-z0-9.-]+$", options: .regularExpression) != nil
        else { return nil }
        return origin
    }

    /// The next 02:00 on the phone's clock strictly after `from`, plus `extraDays`.
    static func nextNight(_ from: Date, extraDays: Int = 0, calendar: Calendar = .current) -> Date {
        let night = calendar.nextDate(
            after: from,
            matching: DateComponents(hour: self.nightHour, minute: 0, second: 0),
            matchingPolicy: .nextTime) ?? from.addingTimeInterval(24 * 3600)
        return calendar.date(byAdding: .day, value: extraDays, to: night) ?? night
    }

    /// Caught up: a week on. Cut short by iOS at night, or no door: soon again. Pictures left: the next night.
    static func nextDue(_ run: JarvisBackupRun, cutShort: Bool, ended: Date, calendar: Calendar = .current) -> Date {
        if run.caughtUp { return self.nextNight(ended, extraDays: self.weekExtraDays, calendar: calendar) }
        let night = (self.nightHour..<self.nightEndHour).contains(calendar.component(.hour, from: ended))
        if run.couldNotStart || (cutShort && night) { return ended.addingTimeInterval(self.retrySeconds) }
        return self.nextNight(ended, calendar: calendar)
    }

    static func minutes(_ asked: Double) -> Double {
        asked.isFinite ? min(max(asked, 1), 120) : 10
    }

    static func access(_ status: PHAuthorizationStatus) -> String {
        switch status {
        case .authorized: "all"
        case .limited: "selected only"
        default: "none"
        }
    }

    static func stamp(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }

    /// One plain sentence for the settings screen. `next` is a date, ready to read.
    static func sentence(
        enabled: Bool,
        paired: Bool,
        access: PHAuthorizationStatus,
        nightAllowed: Bool,
        current: JarvisBackupRun?,
        last: JarvisBackupRun?,
        next: String?) -> String
    {
        if !paired { return "This needs a phone paired with a door." }
        if !enabled { return "Off. No photo leaves this phone." }
        switch access {
        case .authorized, .limited: break
        case .notDetermined: return "Waiting for your answer about the photos."
        default: return "iOS does not give this app your photos. Allow it in Settings, Photos."
        }
        if let current {
            guard let left = current.remaining else { return "Looking for photos to send." }
            return "Sending photos: \(current.uploaded) sent, \(left) left."
        }
        var text = "No run yet."
        if let last {
            if last.caughtUp {
                text = "All \(last.phonePictures ?? 0) photos are with the door."
            } else if let left = last.remaining {
                text = "\(last.uploaded) photos sent in the last run, \(left) left."
            } else {
                text = "The last run could not start: \(last.lastError ?? "no reason given")."
            }
        }
        if access == .limited { text += " Only the photos you selected count." }
        if !nightAllowed {
            return text + " iOS allows no night run: turn on Background App Refresh for this app."
        }
        if let next { text += " Next run: \(next) or later, when the phone is idle." }
        return text
    }
}

/// Resumes a waiting task once: with the answer, or with the cancellation, whichever comes first.
private final class JarvisFirstAnswer: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: CheckedContinuation<Void, any Error>?
    private var answer: Result<Void, any Error>?

    func wait(_ continuation: CheckedContinuation<Void, any Error>) {
        self.lock.lock()
        let answer = self.answer
        if answer == nil { self.waiting = continuation }
        self.lock.unlock()
        if let answer { continuation.resume(with: answer) }
    }

    func give(_ error: (any Error)?) {
        let answer: Result<Void, any Error> = if let error { .failure(error) } else { .success(()) }
        self.lock.lock()
        let waiting = self.waiting
        let isFirst = self.answer == nil
        if isFirst { self.answer = answer }
        self.waiting = nil
        self.lock.unlock()
        if isFirst { waiting?.resume(with: answer) }
    }
}

/// The photo library, read off the main thread. Only plain values leave these functions.
enum JarvisPhotoLibrary {
    static func options() -> PHFetchOptions {
        let options = PHFetchOptions()
        // Without this only one picture of each burst exists for the app.
        options.includeAllBurstAssets = true
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        return options
    }

    /// Every image, newest first.
    static func photos() -> [JarvisPhoto] {
        let found = PHAsset.fetchAssets(with: .image, options: self.options())
        var photos: [JarvisPhoto] = []
        photos.reserveCapacity(found.count)
        for start in stride(from: 0, to: found.count, by: 500) {
            autoreleasepool {
                for index in start..<min(start + 500, found.count) {
                    let asset = found.object(at: index)
                    photos.append(JarvisPhoto(
                        id: asset.localIdentifier,
                        modifiedMs: asset.modificationDate.map(JarvisTrailRules.ms) ?? 0,
                        createdMs: asset.creationDate.map(JarvisTrailRules.ms)))
                }
            }
        }
        return photos
    }

    /// Writes the original to `file`, from iCloud when the phone keeps only a small copy, and answers its name.
    /// iOS cannot stop a write it has begun: a cancelled one is left behind, and the next run clears its file.
    static func writeOriginal(_ id: String, to file: URL) async throws -> String {
        try Task.checkCancellation()
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: self.options()).firstObject else {
            throw JarvisBackupError.gone
        }
        let resources = PHAssetResource.assetResources(for: asset)
        guard let original = resources.first(where: { $0.type == .photo })
            ?? resources.first(where: { $0.type == .fullSizePhoto })
        else { throw JarvisBackupError.noOriginal }
        let name = original.originalFilename
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        let first = JarvisFirstAnswer()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                first.wait(continuation)
                PHAssetResourceManager.default().writeData(for: original, toFile: file, options: options) { error in
                    first.give(error)
                }
            }
        } onCancel: {
            first.give(CancellationError())
        }
        return name
    }
}

/// One run, off the main thread. It never holds a picture in memory: the original goes to a file, the file to the
/// door, and then the file is deleted.
actor JarvisBackupRunner {
    private static let exportSeconds = 180.0

    private let deadline: Date
    private let ledger: URL
    private let publicOrigin: String?
    private let folder = URL.temporaryDirectory.appending(path: "jarvis-photobackup", directoryHint: .isDirectory)
    private let progress: @MainActor @Sendable (JarvisBackupRun) -> Void
    private let learned: @MainActor @Sendable (String?) -> Void
    private let session: URLSession
    private var run: JarvisBackupRun
    private var records: [String: JarvisPhotoRecord] = [:]
    private var taken = Set<String>()
    private var manifest: [String: Int64] = [:]

    init(
        reason: String,
        minutes: Double,
        ledger: URL,
        publicOrigin: String?,
        progress: @escaping @MainActor @Sendable (JarvisBackupRun) -> Void,
        learned: @escaping @MainActor @Sendable (String?) -> Void)
    {
        let now = Date.now
        self.deadline = now.addingTimeInterval(minutes * 60)
        self.ledger = ledger
        self.publicOrigin = publicOrigin
        self.progress = progress
        self.learned = learned
        self.run = JarvisBackupRun(
            reason: reason,
            startedAt: JarvisBackupRules.stamp(now),
            budgetMinutes: Int(minutes))
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60
        config.httpShouldSetCookies = false
        self.session = URLSession(configuration: config)
    }

    func go() async -> JarvisBackupRun {
        // Also clears what a run that iOS ended left behind.
        try? FileManager.default.removeItem(at: self.folder)
        do {
            try FileManager.default.createDirectory(at: self.folder, withIntermediateDirectories: true)
            self.run.stop = try await self.work()
        } catch {
            if Task.isCancelled {
                self.run.stop = "stopped"
            } else {
                self.run.stop = "error: \(error.localizedDescription)"
                self.run.lastError = error.localizedDescription
            }
        }
        try? FileManager.default.removeItem(at: self.folder)
        self.session.invalidateAndCancel()
        self.run.endedAt = JarvisBackupRules.stamp(.now)
        self.run.phase = self.run.caughtUp ? "weekly" : "nightly"
        return self.run
    }

    /// Answers why the run ended.
    private func work() async throws -> String {
        let access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard access == .authorized || access == .limited else { throw JarvisBackupError.noAccess }
        let origin = try await self.route()
        guard let request = await JarvisDoor.shared.doorRequest("/door/backup/manifest", origin: origin),
              let data = await JarvisDoor.shared.send(request),
              let manifest = JarvisBackupRules.manifest(data)
        else { throw JarvisBackupError.noManifest }
        self.manifest = manifest
        self.loadRecords()
        try Task.checkCancellation()

        let photos = JarvisPhotoLibrary.photos()
        let todo = photos.filter {
            JarvisBackupRules.needsWork($0, record: self.records[$0.id], manifest: manifest)
        }
        self.run.phonePictures = photos.count
        self.run.alreadyOnPi = photos.count - todo.count
        self.run.pendingAtStart = todo.count
        self.run.remaining = todo.count
        await self.progress(self.run)

        var inARow = 0
        for (index, photo) in todo.enumerated() {
            try Task.checkCancellation()
            if Date.now >= self.deadline { return "time budget used" }
            do {
                if let bytes = try await self.backUp(photo, to: origin) {
                    self.run.uploaded += 1
                    self.run.bytes += bytes
                } else {
                    self.run.alreadyOnPi = (self.run.alreadyOnPi ?? 0) + 1
                }
                inARow = 0
            } catch JarvisBackupError.gone {
                // Deleted since the list was made: nothing is owed for it.
                inARow = 0
            } catch {
                if Task.isCancelled { throw CancellationError() }
                inARow += 1
                self.run.failed += 1
                let label = self.records[photo.id]?.path ?? JarvisBackupRules.folder(photo.createdMs)
                self.run.lastError = "\(label): \(error.localizedDescription)"
                if error as? JarvisBackupError == .refused { return "the door no longer accepts this phone" }
                switch JarvisBackupRules.afterFailure(inARow) {
                case .goOn:
                    break
                case .probeDoor:
                    let answers = await self.doorAnswers(origin)
                    if !answers { return "door lost after \(inARow) failures in a row" }
                case .stop:
                    return "every upload failing"
                }
            }
            // Failed ones stay in the count: the door does not have them.
            self.run.remaining = todo.count - index - 1 + self.run.failed
            await self.progress(self.run)
        }
        return "done"
    }

    /// Tailscale first; there the door also says which public address forwards the backup. Without Tailscale, the
    /// public address it named last.
    private func route() async throws -> String {
        let door = await JarvisDoor.shared
        if let origin = await door.answeringOrigin() {
            if let request = await door.doorRequest("/door/whoami", origin: origin),
               let data = await door.send(request)
            {
                await self.learned(JarvisBackupRules.publicOrigin(data))
            }
            self.run.route = "tailscale"
            return origin
        }
        guard let origin = self.publicOrigin else { throw JarvisBackupError.noDoor }
        self.run.route = "public"
        return origin
    }

    /// One picture. Answers the bytes sent, or nil when the door already had this very file.
    private func backUp(_ photo: JarvisPhoto, to origin: String) async throws -> Int64? {
        let file = self.folder.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let name = try await AsyncTimeout.withTimeout(
            seconds: Self.exportSeconds,
            onTimeout: { JarvisBackupError.slow },
            operation: { try await JarvisPhotoLibrary.writeOriginal(photo.id, to: file) })
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        guard let size = (attributes[.size] as? NSNumber)?.int64Value, size > 0 else {
            throw JarvisBackupError.noOriginal
        }
        let path = JarvisBackupRules.path(
            for: photo,
            name: name,
            size: size,
            recorded: self.records[photo.id]?.path,
            taken: self.taken,
            manifest: self.manifest)
        let isThere = self.manifest[path] == size
        if !isThere {
            try await self.put(file, path: path, mtimeMs: photo.createdMs ?? photo.modifiedMs, origin: origin)
            self.manifest[path] = size
        }
        self.keep(JarvisPhotoRecord(id: photo.id, modifiedMs: photo.modifiedMs, size: size, path: path))
        return isThere ? nil : size
    }

    /// The length comes from the file itself; the door refuses a body that is longer or shorter.
    private func put(_ file: URL, path: String, mtimeMs: Int64, origin: String) async throws {
        let target = JarvisBackupRules.uploadTarget(path, mtimeMs: mtimeMs)
        // nil: the pairing was forgotten while the run went on.
        guard var request = await JarvisDoor.shared.doorRequest(target, method: "PUT", origin: origin) else {
            throw JarvisBackupError.refused
        }
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 60
        let (_, response) = try await self.session.upload(for: request, fromFile: file)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 || code == 403 { throw JarvisBackupError.refused }
        guard (200..<300).contains(code) else { throw JarvisBackupError.http(code) }
    }

    /// One probe on the run's own route. The public address forwards /door/backup/ only, so this is a HEAD there,
    /// which the door answers with 404; a 5xx comes from a front end without the door.
    private func doorAnswers(_ origin: String) async -> Bool {
        guard var request = await JarvisDoor.shared.doorRequest(
            "/door/backup/manifest",
            method: "HEAD",
            origin: origin)
        else { return false }
        request.timeoutInterval = 10
        guard let (_, response) = try? await self.session.data(for: request),
              let code = (response as? HTTPURLResponse)?.statusCode
        else { return false }
        return code < 500
    }

    private func loadRecords() {
        let lines = JarvisPrivateFiles.lines(self.ledger)
        for record in lines.compactMap(JarvisPhotoRecord.init(line:)) {
            self.records[record.id] = record
        }
        self.taken = Set(self.records.values.map(\.path))
        // The newest line of a picture counts; the file is written anew once the old lines outweigh the rest.
        if lines.count > self.records.count * 2 + 500 {
            try? JarvisPrivateFiles.write(self.records.values.map(\.line), to: self.ledger)
        }
    }

    private func keep(_ record: JarvisPhotoRecord) {
        guard self.records[record.id] != record else { return }
        self.records[record.id] = record
        self.taken.insert(record.path)
        // A line that cannot be written costs one more look at this picture in the next run, nothing else.
        try? JarvisPrivateFiles.append(record.line, to: self.ledger)
    }
}

@MainActor
@Observable
final class JarvisPhotoBackup {
    static let shared = JarvisPhotoBackup()
    static let taskIdentifier = "ai.tinkerclaw.jarvis.photobackup"

    private enum Key {
        static let enabled = "jarvis.photobackup.enabled"
        static let nextDue = "jarvis.photobackup.nextDueAt"
        static let last = "jarvis.photobackup.lastRun"
        static let publicOrigin = "jarvis.photobackup.publicOrigin"
    }

    /// Only the person's own switch changes this; no config value and no remote command does.
    private(set) var enabled: Bool
    private var access: PHAuthorizationStatus
    private var nightAllowed = true
    private var nextDue: Date?
    private var current: JarvisBackupRun?
    private var last: JarvisBackupRun?

    private let defaults: UserDefaults
    private let ledger: URL
    private let logger = Logger(subsystem: "ai.openclaw.ios", category: "JarvisPhotoBackup")
    private let network = NWPathMonitor()
    @ObservationIgnored private var onWifi: Bool?
    @ObservationIgnored private var watch: JarvisPairingWatch?
    @ObservationIgnored private var askedToRegister = false
    @ObservationIgnored private var registered = false
    @ObservationIgnored private var running: Task<Void, Never>?
    /// Why the run under way was told to end; nil while nothing told it.
    @ObservationIgnored private var stopReason: String?

    init(
        defaults: UserDefaults = .standard,
        ledger: URL = JarvisPrivateFiles.folder().appending(path: "photobackup.tsv"))
    {
        self.defaults = defaults
        self.ledger = ledger
        self.enabled = defaults.bool(forKey: Key.enabled)
        self.access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        self.nextDue = defaults.object(forKey: Key.nextDue) as? Date
        self.last = defaults.data(forKey: Key.last).flatMap {
            try? JSONDecoder().decode(JarvisBackupRun.self, from: $0)
        }
    }

    var statusLine: String {
        JarvisBackupRules.sentence(
            enabled: self.enabled,
            paired: JarvisDoor.shared.isDoor,
            access: self.access,
            nightAllowed: self.nightAllowed,
            current: self.current,
            last: self.last,
            next: self.nextDue?.formatted(date: .abbreviated, time: .shortened))
    }

    /// The Android keys, plus `enabled`. `force` and the sleep states of Android have no meaning here.
    func status() -> JarvisJSON {
        self.access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        func orNull(_ value: Any?) -> Any {
            value ?? NSNull()
        }
        return [
            "enabled": self.enabled,
            "running": self.running != nil,
            "current": orNull(self.current?.json),
            "last": orNull(self.last?.json),
            "nextDueAt": orNull(self.enabled ? self.nextDue.map(JarvisBackupRules.stamp) : nil),
            "onWifi": orNull(self.onWifi),
            "publicOrigin": orNull(self.defaults.string(forKey: Key.publicOrigin)),
            "access": JarvisBackupRules.access(self.access),
        ]
    }

    /// Does nothing on a phone without a door, so a later pairing cannot start a backup nobody asked for.
    func setEnabled(_ on: Bool) {
        guard on else {
            self.switchOff()
            return
        }
        guard JarvisDoor.shared.isDoor else { return }
        self.defaults.set(true, forKey: Key.enabled)
        self.enabled = true
        self.observe()
        Task { @MainActor [weak self] in
            let access = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
            self?.access = access
            self?.schedule()
        }
    }

    /// Once, before didFinishLaunching ends: iOS closes an app that registers the same task twice or too late.
    func registerBackgroundTask() {
        guard !self.askedToRegister else { return }
        self.askedToRegister = true
        self.observe()
        // The main queue, so the handler runs where this class lives.
        self.registered = BGTaskScheduler.shared.register(
            forTaskWithIdentifier: Self.taskIdentifier,
            using: DispatchQueue.main)
        { [weak self] task in
            guard let self, let night = task as? BGProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self.runNight(night)
        }
        self.schedule()
    }

    /// Hands iOS the next run, or takes it back when there is nothing to run. Safe to call at any time.
    func schedule() {
        let scheduler = BGTaskScheduler.shared
        self.access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard self.enabled, JarvisDoor.shared.isDoor, self.access == .authorized || self.access == .limited else {
            scheduler.cancel(taskRequestWithIdentifier: Self.taskIdentifier)
            return
        }
        self.watchNetwork()
        let now = Date.now
        let due = self.nextDue ?? JarvisBackupRules.nextNight(now)
        if self.nextDue == nil { self.setNextDue(due) }
        let request = BGProcessingTaskRequest(identifier: Self.taskIdentifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        request.earliestBeginDate = max(due, now.addingTimeInterval(60))
        self.nightAllowed = self.registered
        guard self.registered else {
            self.logger.error("photo backup not scheduled: the Info.plist does not name the task")
            return
        }
        do {
            try scheduler.submit(request)
        } catch {
            // Background App Refresh is off for this app, or this is the simulator, which has no night runs.
            self.nightAllowed = false
            self.logger.error("photo backup not scheduled: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Starts a run unless one is going. False also when the person has not switched the backup on.
    func runNow(minutes: Double, reason: String) -> Bool {
        self.begin(minutes: minutes, reason: reason, isNight: false)
    }

    // MARK: - Running

    private func begin(minutes: Double, reason: String, isNight: Bool) -> Bool {
        guard self.enabled, self.running == nil, JarvisDoor.shared.isDoor else { return false }
        let runner = JarvisBackupRunner(
            reason: reason,
            minutes: JarvisBackupRules.minutes(minutes),
            ledger: self.ledger,
            publicOrigin: self.defaults.string(forKey: Key.publicOrigin),
            progress: { [weak self] run in
                guard let self, self.running != nil else { return }
                self.current = run
            },
            learned: { [weak self] origin in
                guard let self, self.enabled else { return }
                self.defaults.set(origin, forKey: Key.publicOrigin)
            })
        // A run started on the screen gets half a minute more when the person leaves the app. A night run has its
        // own time from iOS, which this would only shorten.
        let grace: JarvisGrace? = isNight ? nil : JarvisGrace("jarvis-photobackup") { [weak self] in
            self?.stop("iOS ended the app's time")
        }
        self.stopReason = nil
        self.running = Task { @MainActor [weak self] in
            let run = await runner.go()
            self?.finish(run)
            grace?.end()
        }
        return true
    }

    private func runNight(_ task: BGProcessingTask) {
        // The next request goes in first: a run that iOS ends without a word still has a successor.
        self.schedule()
        _ = self.begin(minutes: JarvisBackupRules.nightMinutes, reason: "night", isNight: true)
        guard let running = self.running else {
            task.setTaskCompleted(success: true)
            return
        }
        // @Sendable: iOS calls this on a thread of its own.
        task.expirationHandler = { @Sendable [weak self] in
            Task { @MainActor [weak self] in
                self?.stop("iOS ended the app's time")
            }
        }
        Task { @MainActor in
            await running.value
            task.setTaskCompleted(success: true)
        }
    }

    private func stop(_ why: String) {
        guard let running = self.running else { return }
        if self.stopReason == nil { self.stopReason = why }
        running.cancel()
    }

    private func finish(_ result: JarvisBackupRun) {
        var run = result
        let cutShort = self.stopReason != nil
        if let why = self.stopReason { run.stop = why }
        self.stopReason = nil
        self.running = nil
        self.current = nil
        // Switched off while it ran: nothing is kept of it, and no next run.
        guard self.enabled else { return }
        self.last = run
        self.defaults.set(try? JSONEncoder().encode(run), forKey: Key.last)
        self.setNextDue(JarvisBackupRules.nextDue(run, cutShort: cutShort, ended: .now))
        self.schedule()
        self.logger.info(
            "photo backup ended uploaded=\(run.uploaded, privacy: .public) failed=\(run.failed, privacy: .public)")
    }

    private func setNextDue(_ date: Date) {
        self.nextDue = date
        self.defaults.set(date, forKey: Key.nextDue)
    }

    private func observe() {
        guard self.watch == nil else { return }
        self.watch = JarvisPairingWatch { [weak self] in
            self?.forget()
        }
    }

    /// Only for `onWifi` in the status: a run takes any network, as on Android.
    private func watchNetwork() {
        guard self.network.pathUpdateHandler == nil else { return }
        self.network.pathUpdateHandler = { @Sendable [weak self] path in
            let onWifi = path.status == .satisfied && path.usesInterfaceType(.wifi) && !path.isExpensive
            Task { @MainActor [weak self] in
                self?.onWifi = onWifi
            }
        }
        self.network.start(queue: .main)
    }

    private func switchOff() {
        self.defaults.set(false, forKey: Key.enabled)
        self.defaults.removeObject(forKey: Key.nextDue)
        self.enabled = false
        self.nextDue = nil
        self.stop("switched off")
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskIdentifier)
    }

    /// The pairing is over: the switch goes off, and what this phone knew of that door goes with it.
    private func forget() {
        let running = self.running
        self.switchOff()
        self.last = nil
        self.defaults.removeObject(forKey: Key.last)
        self.defaults.removeObject(forKey: Key.publicOrigin)
        let ledger = self.ledger
        Task {
            // The run writes to this file until it has ended.
            await running?.value
            try? FileManager.default.removeItem(at: ledger)
        }
    }
}
