import AVFoundation
import Foundation
import MediaPlayer
import OSLog

// Read-aloud that goes on with the screen locked and answers the headset (JarvisReader.kt). The PDF reader's page
// hands over its whole reading list from the current sentence on (readQueue, then readAppend while it works through
// the rest of the document), and this object reads it by itself:
//   - the audio session keeps the app alive behind the lock screen, where the page is asleep;
//   - the lock screen, the headset and the car have play/pause, and next/previous = the next or previous PARAGRAPH;
//   - every sentence is reported to the page ({ev:"reader"}), which highlights it and saves the place when it is
//     awake; the place is also kept here, so the page catches up after a lock;
//   - the list is kept in a file, so reading can go on after iOS has dropped the app from memory.

private let readerLog = Logger(subsystem: "ai.openclaw.ios", category: "JarvisReader")

// MARK: - The list

/// The reading list and the place in it: every rule of the reader that needs no sound.
struct JarvisReadingList: Equatable, Sendable {
    /// One sentence: its words, the page it is printed on, and where the page's own list holds it.
    struct Item: Equatable, Sendable {
        var text: String
        var page: Int
        var pause: String
        var para: Int
        var listPage: Int
        var listIdx: Int
        var from: Int
    }

    /// The speeds of the page's own menu (reader.js).
    static let speeds: [Double] = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2]

    /// The voice leaves about this long between sentences by itself; a paragraph ends with half of that again and a
    /// title with 2 s in all, both shorter at a higher speed (the page's EXTRA table).
    private static let gap = 0.85

    var queue = ""
    var doc = ""
    var title = ""
    var lang = ""
    var items: [Item] = []
    /// The page is still working through the document and will send more.
    var more = false
    /// May be one past the end while the next part is awaited.
    var at = 0
    var rate = 1.0

    init() {}

    /// {q, doc, title, rate, lang, items: [[text, page, pause, para, listPage, listIdx, from]], more}
    init?(json: String) {
        guard let obj = Self.object(json) else { return nil }
        self.queue = Self.text(obj["q"])
        self.doc = Self.text(obj["doc"])
        self.title = Self.text(obj["title"])
        self.lang = Self.text(obj["lang"])
        self.rate = Self.keptRate(Double(Self.text(obj["rate"])) ?? 1)
        self.items = Self.items(obj["items"])
        self.more = Self.flag(obj["more"])
    }

    /// More of the same list; false for a part of another one.
    mutating func append(json: String) -> Bool {
        guard let obj = Self.object(json), Self.text(obj["q"]) == self.queue else { return false }
        self.items += Self.items(obj["items"])
        self.more = Self.flag(obj["more"])
        return true
    }

    /// The kept list and the kept place, after iOS dropped the app. Nobody will send the rest of it now.
    init?(lines: [String], place: JarvisJSON) {
        guard let first = lines.first, var list = JarvisReadingList(json: first) else { return nil }
        for line in lines.dropFirst() {
            _ = list.append(json: line)
        }
        guard !list.items.isEmpty else { return nil }
        list.more = false
        list.rate = 1
        if Self.text(place["q"]) == list.queue {
            list.at = min(max((place["at"] as? NSNumber)?.intValue ?? 0, 0), list.items.count - 1)
            list.rate = Self.keptRate((place["rate"] as? NSNumber)?.doubleValue ?? 1)
        }
        self = list
    }

    // MARK: Place

    /// The sentence to speak; nil at the end.
    var current: Item? {
        self.items.indices.contains(self.at) ? self.items[self.at] : nil
    }

    /// The sentence to show: the last one while the next part is awaited.
    var shown: Item? {
        self.items.isEmpty ? nil : self.items[min(self.at, self.items.count - 1)]
    }

    /// Silence to add after the current sentence, in seconds.
    var pauseAfter: Double {
        switch self.current?.pause {
        case "para": 0.5 * Self.gap / self.rate
        case "head": (2 - Self.gap) / self.rate
        default: 0
        }
    }

    /// The start of the next paragraph, the start of this one, or (already at its start) of the one before. nil when
    /// there is no next one.
    func paragraph(_ direction: Int) -> Int? {
        guard !self.items.isEmpty else { return nil }
        let here = min(max(self.at, 0), self.items.count - 1)
        func start(of index: Int) -> Int {
            var i = index
            while i > 0, self.items[i - 1].para == self.items[index].para {
                i -= 1
            }
            return i
        }
        if direction > 0 {
            return self.items[here...].firstIndex { $0.para != self.items[here].para }
        }
        let first = start(of: here)
        return here > first || first == 0 ? first : start(of: first - 1)
    }

    // MARK: Speed

    /// Two decimals: the lock screen and the car give a Float, and 1.1 must come back as 1.1.
    static func keptRate(_ rate: Double) -> Double {
        guard rate.isFinite else { return 1 }
        return (min(max(rate, 0.5), 2.5) * 100).rounded() / 100
    }

    /// The next speed of the menu up or down.
    static func step(_ rate: Double, _ direction: Int) -> Double {
        let nearest = self.speeds.indices.min { abs(self.speeds[$0] - rate) < abs(self.speeds[$1] - rate) } ?? 0
        return self.speeds[min(max(nearest + direction, 0), self.speeds.count - 1)]
    }

    /// As JavaScript writes the number ("1", "1.25"): the page compares the text with its own menu.
    var rateLabel: String {
        let text = String(self.rate)
        return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }

    var pageLine: String {
        self.shown.map { "Page \($0.page) · \(self.rateLabel)×" } ?? "\(self.rateLabel)×"
    }

    // MARK: What others get

    /// What is kept on the phone after each sentence.
    func place(now: Date) -> JarvisJSON? {
        guard let item = self.shown else { return nil }
        return [
            "q": self.queue,
            "doc": self.doc,
            "title": self.title,
            "text": String(item.text.prefix(240)),
            "at": self.at,
            "page": item.page,
            "listPage": item.listPage,
            "listIdx": item.listIdx,
            "from": item.from,
            "rate": self.rate,
            "ts": Int(now.timeIntervalSince1970 * 1000),
        ]
    }

    /// The {ev:"reader"} message. With no list in memory it answers from the kept place, and then without a speed:
    /// the page takes any speed it is told, and the kept one may be older than the one picked in its own menu.
    func report(state: String, playing: Bool, message: String, place: JarvisJSON) -> JarvisJSON {
        var fields: JarvisJSON = ["ev": "reader", "state": state, "playing": playing]
        if let item = self.shown {
            fields["q"] = self.queue
            fields["doc"] = self.doc
            fields["page"] = item.listPage
            fields["idx"] = item.listIdx
            if item.from >= 0 { fields["from"] = item.from }
            fields["rate"] = self.rateLabel
            fields["active"] = true
        } else {
            if place["listPage"] != nil {
                fields["doc"] = Self.text(place["doc"])
                fields["page"] = (place["listPage"] as? NSNumber)?.intValue ?? 0
                fields["idx"] = (place["listIdx"] as? NSNumber)?.intValue ?? 0
                fields["ts"] = (place["ts"] as? NSNumber)?.intValue ?? 0
            }
            fields["active"] = false
        }
        if !message.isEmpty { fields["message"] = message }
        return fields
    }

    // MARK: Reading the JSON (a number and its text are the same thing, as on Android)

    private static func object(_ json: String) -> JarvisJSON? {
        (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? JarvisJSON
    }

    private static func text(_ value: Any?) -> String {
        (value as? String) ?? (value as? NSNumber)?.stringValue ?? ""
    }

    private static func flag(_ value: Any?) -> Bool {
        (value as? NSNumber)?.boolValue ?? (value as? String == "true")
    }

    private static func items(_ value: Any?) -> [Item] {
        (value as? [Any] ?? []).compactMap { row in
            guard let row = row as? [Any] else { return nil }
            func text(_ i: Int) -> String {
                row.indices.contains(i) ? Self.text(row[i]) : ""
            }
            let words = text(0)
            guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return Item(
                text: words,
                page: Int(text(1)) ?? 0,
                pause: text(2),
                para: Int(text(3)) ?? 0,
                listPage: Int(text(4)) ?? 0,
                listIdx: Int(text(5)) ?? 0,
                from: Int(text(6)) ?? -1)
        }
    }
}

// MARK: - The file it is kept in

/// One line per part the page sent. Written away from the main thread, in order.
struct JarvisReaderFile: Sendable {
    private static let disk = DispatchQueue(label: "ai.tinkerclaw.jarvis.reader", qos: .utility)
    let url: URL

    static let standard = JarvisReaderFile(
        url: URL.applicationSupportDirectory.appendingPathComponent("jarvis-reader-queue.jsonl"))

    func save(_ json: String, fresh: Bool) {
        let line = Data((json.replacingOccurrences(of: "\n", with: " ") + "\n").utf8)
        let url = self.url
        Self.disk.async {
            do {
                if !fresh, FileManager.default.fileExists(atPath: url.path) {
                    let file = try FileHandle(forWritingTo: url)
                    defer { try? file.close() }
                    try file.seekToEnd()
                    try file.write(contentsOf: line)
                } else {
                    // A new phone has no Application Support folder yet.
                    try FileManager.default.createDirectory(
                        at: url.deletingLastPathComponent(),
                        withIntermediateDirectories: true)
                    try line.write(to: url)
                    var values = URLResourceValues()
                    values.isExcludedFromBackup = true
                    var target = url
                    try target.setResourceValues(values)
                }
            } catch {
                readerLog.warning("keeping the reading list failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Waits for what is still being written.
    func lines() -> [String] {
        let url = self.url
        return Self.disk.sync {
            let data = (try? Data(contentsOf: url)) ?? Data()
            return data.split(separator: UInt8(ascii: "\n")).map { String(decoding: $0, as: UTF8.self) }
        }
    }
}

// MARK: - The reader

@MainActor
final class JarvisReader {
    static let shared = JarvisReader()

    /// Who has asked the reading to wait.
    enum Hold: Sendable {
        case interruption
        case say
        case recorder
    }

    private static let placeKey = "jarvis.reader.place"
    private static let idleStop = Duration.seconds(20 * 60)

    /// Sends one message to the page; set by the bridge of the page that is open. Reading goes on without it.
    var emit: (@MainActor (JarvisJSON) -> Void)?

    private let file = JarvisReaderFile.standard
    private let defaults = UserDefaults.standard
    private lazy var speaker = JarvisSpeaker()
    private var list = JarvisReadingList()
    private var playing = false
    /// The list is read to its end and the page has not sent the next part yet.
    private var waiting = false
    private var holds: Set<Hold> = []
    private var resumeAfterHold = false
    private var voice: AVSpeechSynthesisVoice?
    private var voiceLanguage: String?
    private var nextSentence: Task<Void, Never>?
    private var idle: Task<Void, Never>?
    private var bed: AVAudioPlayer?
    private var observers: [any NSObjectProtocol] = []
    private var buttons: [(command: MPRemoteCommand, target: Any)] = []

    private init() {}

    // MARK: What the page asks for

    /// A new reading list; it starts at once from its first sentence.
    func load(_ json: String) {
        guard let list = JarvisReadingList(json: json) else {
            readerLog.warning("bad reading list")
            return
        }
        self.silence()
        self.resumeAfterHold = false
        self.list = list
        self.file.save(json, fresh: true)
        if list.items.isEmpty, !list.more {
            if self.playing { self.finish() }
            return
        }
        self.start()
    }

    /// More of the same list; `more: false` on the last part.
    func append(_ json: String) {
        guard self.list.append(json: json) else { return }
        self.file.save(json, fresh: false)
        if self.waiting, self.playing { self.speak() }
    }

    /// pause, resume, toggle, next, prev (paragraphs), faster, slower, rate <x>, stop, state.
    func ctl(_ cmd: String, _ arg: String) {
        if self.list.items.isEmpty, ["resume", "toggle", "next", "prev"].contains(cmd) { self.restore() }
        switch cmd {
        case "pause":
            if self.playing || self.resumeAfterHold { self.pause(keepSession: false) }
        case "resume":
            if !self.playing { self.resume() }
        case "toggle":
            if self.playing { self.pause(keepSession: false) } else { self.resume() }
        case "next":
            self.paragraph(1)
        case "prev":
            self.paragraph(-1)
        case "faster":
            self.setRate(JarvisReadingList.step(self.list.rate, 1))
        case "slower":
            self.setRate(JarvisReadingList.step(self.list.rate, -1))
        case "rate":
            if let rate = Double(arg) { self.setRate(rate) }
        case "stop":
            self.stop()
        case "state":
            self.report("state")
        default:
            readerLog.debug("unknown reader command \(cmd.prefix(20), privacy: .public)")
        }
    }

    /// The agent was forgotten: the last document leaves the phone with it.
    func forget() {
        self.stop()
        _ = self.file.lines() // waits for a part that is still being written
        try? FileManager.default.removeItem(at: self.file.url)
        self.defaults.removeObject(forKey: Self.placeKey)
    }

    // MARK: Waiting for someone else's sound

    /// A call, a spoken line or a recording: stop, and go on with the same sentence afterwards.
    func hold(_ by: Hold) {
        self.holds.insert(by)
        guard self.playing else { return }
        self.pause(keepSession: true)
        self.resumeAfterHold = true
    }

    func unhold(_ by: Hold, resume: Bool) {
        guard self.holds.remove(by) != nil, self.resumeAfterHold else { return }
        if !resume {
            // Another app keeps the sound: stay paused and let go of the session.
            self.resumeAfterHold = false
            JarvisAudio.shared.release(.reader)
        } else if self.holds.isEmpty {
            self.resume()
        }
    }

    // MARK: Reading

    private func start() {
        self.playing = true
        self.resumeAfterHold = false
        if self.acquire() { self.speak() }
    }

    private func speak() {
        self.nextSentence?.cancel()
        self.nextSentence = nil
        guard self.playing else { return }
        guard let item = self.list.current else {
            if self.list.more {
                // The page is asleep behind the lock screen and cannot send more, so nothing keeps the app awake
                // for it: it goes on when the phone is opened.
                self.waiting = true
                self.bed?.pause()
                self.update("at")
            } else {
                self.finish()
            }
            return
        }
        self.waiting = false
        self.bed?.play()
        if self.voiceLanguage != self.list.lang {
            self.voiceLanguage = self.list.lang
            self.voice = JarvisSpeech.pickVoice(language: self.list.lang)
        }
        self.speaker.speak(item.text, voice: self.voice, rate: self.list.rate) { [weak self] in
            self?.sentenceDone()
        }
        self.update("at")
    }

    private func sentenceDone() {
        guard self.playing else { return }
        let pause = self.list.pauseAfter
        self.list.at += 1
        guard pause > 0 else {
            self.speak()
            return
        }
        self.nextSentence = Task { [weak self] in
            try? await Task.sleep(for: .seconds(pause))
            guard !Task.isCancelled else { return }
            self?.speak()
        }
    }

    private func pause(keepSession: Bool) {
        self.playing = false
        self.resumeAfterHold = false
        self.silence()
        if !keepSession { JarvisAudio.shared.release(.reader) }
        self.idle?.cancel()
        self.idle = Task { [weak self] in
            try? await Task.sleep(for: Self.idleStop)
            guard !Task.isCancelled, let self, !self.playing else { return }
            self.stop()
        }
        self.update("paused")
    }

    private func resume() {
        guard !self.list.items.isEmpty else { return }
        self.list.at = min(self.list.at, self.list.items.count - 1)
        self.start()
    }

    private func finish() {
        self.playing = false
        self.silence()
        self.list.at = max(self.list.items.count - 1, 0)
        JarvisAudio.shared.release(.reader)
        self.update("ended")
        self.leaveLockScreen()
    }

    private func fail(_ message: String) {
        readerLog.warning("reading stopped: \(message, privacy: .public)")
        self.playing = false
        self.silence()
        JarvisAudio.shared.release(.reader)
        self.update("error", message)
    }

    /// Reading is over: the lock screen is free again and the list leaves memory (its file stays).
    private func stop() {
        self.playing = false
        self.resumeAfterHold = false
        self.silence()
        self.idle?.cancel()
        JarvisAudio.shared.release(.reader)
        self.update("stopped")
        self.leaveLockScreen()
        self.voiceLanguage = nil
        self.list = JarvisReadingList()
    }

    private func paragraph(_ direction: Int) {
        guard let target = self.list.paragraph(direction) else { return }
        self.list.at = target
        if self.playing { self.speak() } else { self.update("paused") }
    }

    private func setRate(_ rate: Double) {
        self.list.rate = JarvisReadingList.keptRate(rate)
        // While reading, the sentence starts again at the new speed, so the change is heard at once.
        if self.playing { self.speak() } else { self.update("paused") }
    }

    /// Cuts the sentence, the pause after it and the silence below them.
    private func silence() {
        self.nextSentence?.cancel()
        self.nextSentence = nil
        self.waiting = false
        self.speaker.stop()
        self.bed?.pause()
    }

    // MARK: The phone's side: session, lock screen, headset

    private func acquire() -> Bool {
        self.idle?.cancel()
        do {
            try JarvisAudio.shared.take(.reader)
        } catch {
            self.fail("the phone's sound is busy: \(error.localizedDescription)")
            return false
        }
        // The sound is ours again, also when an interruption never said that it had ended.
        self.holds.remove(.interruption)
        self.watchSession()
        self.claimButtons()
        // iOS gives the lock screen and the headset to the app whose own session is playing, and puts a locked app to
        // sleep when it goes silent. A second of nothing, repeated under the reading, covers the pauses.
        if self.bed == nil {
            self.bed = try? AVAudioPlayer(data: JarvisSound.silence(seconds: 1, sampleRate: 8000).wav)
            self.bed?.numberOfLoops = -1
        }
        return true
    }

    private func watchSession() {
        guard self.observers.isEmpty else { return }
        self.observers.append(JarvisInterruption.observe { [weak self] change in
            switch change {
            case .began:
                self?.hold(.interruption)
            case let .ended(shouldResume):
                self?.unhold(.interruption, resume: shouldResume)
            }
        })
        self.observers.append(NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: nil)
        { note in
            // Headphones pulled out or the earbuds switched off: stop, never go on through the speaker.
            let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            guard reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
            Task { @MainActor in JarvisReader.shared.ctl("pause", "") }
        })
    }

    private func claimButtons() {
        guard self.buttons.isEmpty else { return }
        let center = MPRemoteCommandCenter.shared()
        center.changePlaybackRateCommand.supportedPlaybackRates = JarvisReadingList.speeds.map { NSNumber(value: $0) }
        self.button(center.playCommand, "resume")
        self.button(center.pauseCommand, "pause")
        self.button(center.togglePlayPauseCommand, "toggle")
        self.button(center.nextTrackCommand, "next")
        self.button(center.previousTrackCommand, "prev")
        self.button(center.stopCommand, "stop")
        self.button(center.changePlaybackRateCommand, "rate")
        // Holding next or previous, on the lock screen or the headset: one speed up or down.
        self.button(center.seekForwardCommand, "faster")
        self.button(center.seekBackwardCommand, "slower")
    }

    private func button(_ command: MPRemoteCommand, _ cmd: String) {
        command.isEnabled = true
        // @Sendable: iOS does not promise the main thread here.
        let target = command.addTarget { @Sendable event in
            var arg = ""
            if let event = event as? MPChangePlaybackRateCommandEvent { arg = String(event.playbackRate) }
            if let event = event as? MPSeekCommandEvent, event.type == .endSeeking { return .success }
            let value = arg
            Task { @MainActor in JarvisReader.shared.ctl(cmd, value) }
            return .success
        }
        self.buttons.append((command, target))
    }

    private func leaveLockScreen() {
        for button in self.buttons {
            button.command.removeTarget(button.target)
        }
        self.buttons = []
        for observer in self.observers {
            NotificationCenter.default.removeObserver(observer)
        }
        self.observers = []
        self.holds.remove(.interruption)
        self.bed = nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    /// New state: the lock screen, the kept place and the page all hear it.
    private func update(_ state: String, _ message: String = "") {
        if !self.buttons.isEmpty {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = [
                MPMediaItemPropertyTitle: self.list.title.isEmpty ? "Reading" : self.list.title,
                MPMediaItemPropertyArtist: self.list.pageLine,
                MPMediaItemPropertyAlbumTitle: "TinkerClaw reader",
                MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
                MPNowPlayingInfoPropertyPlaybackRate: self.playing ? self.list.rate : 0,
            ]
        }
        if let place = self.list.place(now: Date()) { self.defaults.set(place, forKey: Self.placeKey) }
        self.report(state, message)
    }

    private var keptPlace: JarvisJSON {
        self.defaults.dictionary(forKey: Self.placeKey) ?? [:]
    }

    /// Tells the page where the reading is.
    private func report(_ state: String, _ message: String = "") {
        self.emit?(self.list.report(state: state, playing: self.playing, message: message, place: self.keptPlace))
    }

    /// After iOS dropped the app: the kept list and the kept place, so Play goes on where it was.
    private func restore() {
        if let list = JarvisReadingList(lines: self.file.lines(), place: self.keptPlace) { self.list = list }
    }
}
