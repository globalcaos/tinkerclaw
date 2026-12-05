import AudioToolbox
import AVFoundation
import Foundation
import OSLog

// The phone's own voice (JarvisTts.kt) and the closed-app line (JarvisSay.kt).
//
// The Tinker page and the PDF reader know Google's voices by name: the one they want is the first whose name
// holds "-x-gbd-" (a male British voice). Apple's voices have other names, so each one is listed under a name
// of that shape, "ios-x-<code>-<Apple's identifier>", and the best male British voice gets the code "gbd".

private let speechLog = Logger(subsystem: "ai.openclaw.ios", category: "JarvisSpeech")

// MARK: - Voices

/// What the choice of a voice needs to know, without the engine, so the rules can be tested.
struct JarvisVoice: Equatable, Sendable {
    var identifier: String
    var name: String
    /// BCP-47, "en-GB".
    var language: String
    /// 1 compact, 2 enhanced, 3 premium (AVSpeechSynthesisVoiceQuality).
    var quality = 1
    var male = false
    /// Bells, Zarvox and the like: never chosen, never listed.
    var novelty = false
    /// The voice the phone itself uses for its language.
    var systemDefault = false

    static let wantedCode = "gbd"
    private static let britishMen: Set<String> = ["daniel", "arthur", "oliver", "malcolm", "jamie"]

    var languageCode: String {
        Self.parts(self.language).language
    }

    var isBritishMan: Bool {
        let (language, region) = Self.parts(self.language)
        guard language == "en", region == "GB" else { return false }
        // Older Apple voices do not say which gender they are.
        let first = self.name.lowercased().split(separator: " ").first.map(String.init) ?? ""
        return self.male || Self.britishMen.contains(first)
    }

    /// Apple's robotic Eloquence voices say they are as good as the others. They come last.
    private var isRobotic: Bool {
        self.identifier.contains("eloquence")
    }

    static func parts(_ tag: String) -> (language: String, region: String) {
        let parts = tag.replacingOccurrences(of: "_", with: "-").split(separator: "-").map(String.init)
        let region = parts.dropFirst().last { $0.count == 2 } ?? ""
        return (parts.first?.lowercased() ?? "", region.uppercased())
    }

    /// The best installed voice for a language tag: same country first, then a male British voice, then quality.
    static func best(for tag: String, in voices: [JarvisVoice]) -> JarvisVoice? {
        let wanted = self.parts(tag)
        let sameLanguage = voices.filter { !$0.novelty && $0.languageCode == wanted.language }
        let sameCountry = sameLanguage.filter { self.parts($0.language).region == wanted.region }
        func rank(_ voice: JarvisVoice) -> [Int] {
            [voice.isRobotic ? 0 : 1, voice.isBritishMan ? 1 : 0, voice.quality, voice.systemDefault ? 1 : 0]
        }
        let pool = sameCountry.isEmpty ? sameLanguage : sameCountry
        // The identifier settles a tie, so the same phone always gives the same voice.
        return pool.sorted { $0.identifier < $1.identifier }.max { rank($0).lexicographicallyPrecedes(rank($1)) }
    }

    /// The voice the page gets as "gbd"; nil when the phone has no male British voice (the page then plays the
    /// gateway's own recording of the line).
    static func jarvis(in voices: [JarvisVoice]) -> JarvisVoice? {
        self.best(for: "en-GB", in: voices).flatMap { $0.isBritishMan ? $0 : nil }
    }

    /// The name the page knows the voice by. The reader's menu shows the three letters, so they are the voice's
    /// own ("SAM" for Samantha); only the wanted voice is called gbd.
    func pageName(wanted: Bool) -> String {
        "ios-x-\(wanted ? Self.wantedCode : self.code)-\(self.identifier)"
    }

    private var code: String {
        let plain = self.name.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil)
        let letters = String(plain.lowercased().filter { $0.isASCII && $0.isLetter }.prefix(3))
        let code = letters.padding(toLength: 3, withPad: "x", startingAt: 0)
        return code == Self.wantedCode ? "gbx" : code
    }

    /// Back from a page name to Apple's identifier; nil for any other text.
    static func identifier(fromPageName name: String) -> String? {
        guard let head = name.range(of: "^ios-x-[a-z]{3}-", options: .regularExpression) else { return nil }
        let identifier = String(name[head.upperBound...])
        return identifier.isEmpty ? nil : identifier
    }

    /// One row of the `voices` event. `quality` is on Android's scale (300 normal, 400 high, 500 very high).
    func row(wanted: Bool) -> JarvisJSON {
        [
            "name": self.pageName(wanted: wanted),
            "locale": self.language,
            "quality": 200 + 100 * self.quality,
            "network": false,
            "installed": true,
        ]
    }

    /// The voices on this phone, of one language or all. All of them can take a moment, so `voices()` asks off the
    /// main thread.
    static func installed(speaking wanted: String? = nil) -> [JarvisVoice] {
        var defaults: [String: String] = [:]
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { voice in
            wanted == nil || self.parts(voice.language).language == wanted
        }
        return voices.map { voice in
            let language = voice.language
            if defaults[language] == nil {
                defaults[language] = AVSpeechSynthesisVoice(language: language)?.identifier ?? ""
            }
            return JarvisVoice(
                identifier: voice.identifier,
                name: voice.name,
                language: language,
                quality: voice.quality.rawValue,
                male: voice.gender == .male,
                novelty: voice.voiceTraits.contains(.isNoveltyVoice),
                systemDefault: defaults[language] == voice.identifier)
        }
    }
}

// MARK: - Speed

enum JarvisSpeechRate {
    /// Apple's scale runs from 0 to 1 with 0.5 for normal speech, and it is not linear: it is taken here as
    /// doubling the speed every quarter (0.75 = 2x, 1.0 = 4x). Apple publishes no table; the disabled test
    /// "measure the real speech speeds" prints what the phone really does, and this number follows it.
    static let scalePerDoubling = 0.25

    /// Android's speech rate (1 = normal, 0.5 to 2.5) as AVSpeechUtterance.rate.
    static func utteranceRate(_ speed: Double) -> Float {
        let kept = min(max(speed.isFinite ? speed : 1, 0.5), 2.5)
        let rate = AVSpeechUtteranceDefaultSpeechRate + Float(log2(kept) * self.scalePerDoubling)
        return min(max(rate, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)
    }
}

// MARK: - Sound

/// Mono sound as the speech engine made it.
struct JarvisSound: Equatable, Sendable {
    var samples: [Float]
    var sampleRate: Int

    /// 16-bit PCM mono WAV, clipped at full scale.
    var wav: Data {
        var data = Data(capacity: 44 + self.samples.count * 2)
        func put(_ text: String) {
            data.append(contentsOf: text.utf8)
        }
        func put32(_ value: Int) {
            withUnsafeBytes(of: UInt32(clamping: value).littleEndian) { data.append(contentsOf: $0) }
        }
        func put16(_ value: Int) {
            withUnsafeBytes(of: UInt16(clamping: value).littleEndian) { data.append(contentsOf: $0) }
        }
        let bytes = self.samples.count * 2
        put("RIFF")
        put32(36 + bytes)
        put("WAVEfmt ")
        put32(16)
        put16(1) // PCM
        put16(1) // mono
        put32(self.sampleRate)
        put32(self.sampleRate * 2)
        put16(2)
        put16(16)
        put("data")
        put32(bytes)
        let pcm: [Int16] = self.samples.map { sample in
            let kept: Float = sample.isFinite ? min(max(sample, -1), 1) : 0
            return Int16(kept * 32767).littleEndian
        }
        pcm.withUnsafeBytes { data.append(contentsOf: $0) }
        return data
    }

    static func silence(seconds: Double, sampleRate: Int) -> JarvisSound {
        let count = Int(seconds * Double(sampleRate))
        return JarvisSound(samples: [Float](repeating: 0, count: count), sampleRate: sampleRate)
    }
}

/// Takes the speech engine's buffers on whatever thread they arrive.
final class JarvisTape: @unchecked Sendable {
    enum State: Equatable {
        case running
        case done
        case failed
    }

    private let lock = NSLock()
    private var samples: [Float] = []
    private var sampleRate = 0
    private var ended = false
    private var heardAt: TimeInterval

    init(now: TimeInterval) {
        self.heardAt = now
    }

    func add(_ buffer: AVAudioBuffer) {
        guard let buffer = buffer as? AVAudioPCMBuffer, buffer.frameLength > 0 else {
            self.add([], sampleRate: 0, now: ProcessInfo.processInfo.systemUptime)
            return
        }
        self.add(
            Self.firstChannel(buffer),
            sampleRate: Int(buffer.format.sampleRate),
            now: ProcessInfo.processInfo.systemUptime)
    }

    /// An empty piece is how the engine says the line is over.
    func add(_ piece: [Float], sampleRate: Int, now: TimeInterval) {
        self.lock.withLock {
            self.heardAt = now
            if piece.isEmpty {
                self.ended = true
            } else {
                self.samples.append(contentsOf: piece)
                self.sampleRate = sampleRate
            }
        }
    }

    /// Some voices never send the empty buffer that ends a line. Two quiet seconds after sound is an end too,
    /// and an engine that gives nothing at all in fifteen is a failure, so the page is never left waiting.
    func state(now: TimeInterval) -> State {
        self.lock.withLock {
            let quiet = now - self.heardAt
            if self.samples.isEmpty { return self.ended || quiet > 15 ? .failed : .running }
            return self.ended || quiet > 2 ? .done : .running
        }
    }

    var sound: JarvisSound {
        self.lock.withLock { JarvisSound(samples: self.samples, sampleRate: self.sampleRate) }
    }

    private static func firstChannel(_ buffer: AVAudioPCMBuffer) -> [Float] {
        let count = Int(buffer.frameLength)
        let step = buffer.stride
        if let data = buffer.floatChannelData {
            return (0..<count).map { data[0][$0 * step] }
        }
        if let data = buffer.int16ChannelData {
            return (0..<count).map { Float(data[0][$0 * step]) / 32768 }
        }
        if let data = buffer.int32ChannelData {
            return (0..<count).map { Float(data[0][$0 * step]) / 2_147_483_648 }
        }
        return []
    }
}

// MARK: - The audio session

/// The app has ONE audio session. Whoever makes or records sound takes it here, so a spoken line never pulls the
/// microphone away from a running recording, and other apps get the sound back only when nobody here needs it.
@MainActor
final class JarvisAudio {
    static let shared = JarvisAudio()

    enum Use: Int, CaseIterable, Sendable {
        case line
        case say
        /// The play verb's clip.
        case play
        case reader
        case recorder
    }

    /// true when the first user takes the session, false after the last one has gone: Voice Wake and Talk Mode
    /// set the session up for themselves, so whoever runs them can pause them meanwhile.
    var onBusy: (@MainActor (Bool) -> Void)?

    private var users: Set<Use> = []
    private var closing: Task<Void, Never>?

    /// Whose settings the session gets while several use it: the microphone before everything else.
    nonisolated static func lead(of users: Set<Use>) -> Use? {
        users.max { $0.rawValue < $1.rawValue }
    }

    func take(_ use: Use) throws {
        let wasFree = self.users.isEmpty && self.closing == nil
        self.closing?.cancel()
        self.closing = nil
        if wasFree { self.onBusy?(true) }
        self.users.insert(use)
        do {
            try self.apply()
        } catch {
            self.release(use)
            throw error
        }
    }

    func release(_ use: Use) {
        guard self.users.remove(use) != nil else { return }
        if !self.users.isEmpty {
            try? self.apply()
            return
        }
        // The engine needs a moment to let go of the output, and a reading made sentence by sentence would
        // otherwise make the music of another app jump between every two sentences.
        self.closing = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            self?.close()
        }
    }

    private func close() {
        self.closing = nil
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            speechLog.warning("the audio session did not close: \(error.localizedDescription, privacy: .public)")
        }
        self.onBusy?(false)
    }

    private func apply() throws {
        guard let lead = Self.lead(of: self.users) else { return }
        let session = AVAudioSession.sharedInstance()
        switch lead {
        case .recorder:
            // The phone's own microphone, as on Android; sound still goes to the earbuds.
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
        case .reader:
            // Not mixed with other apps: only such a session gets the lock screen and the headset buttons.
            try session.setCategory(.playback, mode: .spokenAudio, options: [])
        case .line, .say, .play:
            try session.setCategory(.playback, mode: .voicePrompt, options: [.duckOthers])
        }
        try session.setActive(true)
    }
}

/// A call, an alarm or another app took the sound, or gave it back.
enum JarvisInterruption: Equatable, Sendable {
    case began
    case ended(shouldResume: Bool)

    init?(type: UInt?, options: UInt?) {
        switch type.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) {
        case .began:
            self = .began
        case .ended:
            let flags = AVAudioSession.InterruptionOptions(rawValue: options ?? 0)
            self = .ended(shouldResume: flags.contains(.shouldResume))
        default:
            return nil
        }
    }

    @MainActor
    static func observe(_ action: @escaping @MainActor (JarvisInterruption) -> Void) -> any NSObjectProtocol {
        NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: nil)
        { note in
            let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let options = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt
            guard let change = JarvisInterruption(type: type, options: options) else { return }
            Task { @MainActor in action(change) }
        }
    }
}

// MARK: - The page's voice

@MainActor
final class JarvisSpeech {
    private let emit: @MainActor (JarvisJSON) -> Void
    private let speaker = JarvisSpeaker()
    private var renders: Task<Void, Never>?
    private var language: String?
    private var voice: AVSpeechSynthesisVoice?

    init(emit: @escaping @MainActor (JarvisJSON) -> Void) {
        self.emit = emit
    }

    /// Speaks one sentence at once; a newer one cuts it. Its {ev:"tts"} comes when it has been spoken, and none
    /// comes for a sentence that was cut or stopped (as on Android).
    func speak(id: String, text: String, rate: Double, language: String) {
        do {
            try JarvisAudio.shared.take(.line)
        } catch {
            self.report(id: id, state: "error", message: "the phone's sound is busy: \(error.localizedDescription)")
            return
        }
        self.speaker.speak(text, voice: self.voice(for: language), rate: rate) { [weak self] in
            JarvisAudio.shared.release(.line)
            self?.report(id: id, state: "done", message: "")
        }
    }

    /// Renders one sentence to a WAV for the page, which adds the metallic chain and plays it. One at a time, in
    /// the order asked: the page prepares several waiting lines together.
    func synth(id: String, text: String, rate: Double, language: String) {
        let voice = self.voice(for: language)
        let before = self.renders
        let emit = self.emit
        self.renders = Task {
            await before?.value
            var fields: JarvisJSON = ["ev": "tts-audio", "id": id]
            if let sound = await Self.render(text: text, rate: rate, voice: voice) {
                fields["b64"] = await Task.detached { sound.wav.base64EncodedString() }.value
            }
            emit(fields)
        }
    }

    func voices() {
        let emit = self.emit
        Task {
            let voices = await Task.detached(priority: .userInitiated) { JarvisVoice.installed() }.value
            let wanted = JarvisVoice.jarvis(in: voices)
            let list = voices.filter { !$0.novelty }.map { $0.row(wanted: $0 == wanted) }
            emit(["ev": "voices", "list": list])
        }
    }

    func stop() {
        self.speaker.stop()
        JarvisAudio.shared.release(.line)
    }

    private func report(id: String, state: String, message: String) {
        self.emit(["ev": "tts", "id": id, "state": state, "message": message])
    }

    private func voice(for language: String) -> AVSpeechSynthesisVoice? {
        if self.language != language {
            self.language = language
            self.voice = Self.pickVoice(language: language)
        }
        return self.voice
    }

    /// "voice:<name>" is one voice, by the name the page has for it, Apple's identifier or the plain name
    /// ("Daniel"); anything else is a language tag. A voice that is no longer installed falls back to British
    /// English.
    static func pickVoice(language: String) -> AVSpeechSynthesisVoice? {
        var tag = language.trimmingCharacters(in: .whitespacesAndNewlines)
        if tag.hasPrefix("voice:") {
            let name = String(tag.dropFirst("voice:".count))
            let identifier = JarvisVoice.identifier(fromPageName: name) ?? name
            if !identifier.isEmpty {
                if let voice = AVSpeechSynthesisVoice(identifier: identifier) { return voice }
                let named = JarvisVoice.installed().filter { $0.name.caseInsensitiveCompare(name) == .orderedSame }
                if let voice = named.max(by: { $0.quality < $1.quality }) {
                    return AVSpeechSynthesisVoice(identifier: voice.identifier)
                }
            }
            tag = ""
        }
        if tag.isEmpty { tag = "en-GB" }
        let voices = JarvisVoice.installed(speaking: JarvisVoice.parts(tag).language)
        if let best = JarvisVoice.best(for: tag, in: voices) {
            return AVSpeechSynthesisVoice(identifier: best.identifier)
        }
        return AVSpeechSynthesisVoice(language: tag)
    }

    /// The line as sound, without playing it; nil when the engine gives none.
    static func render(text: String, rate: Double, voice: AVSpeechSynthesisVoice?) async -> JarvisSound? {
        guard JarvisSpeaker.isSpeakable(text) else { return nil }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        utterance.rate = JarvisSpeechRate.utteranceRate(rate)
        // An engine of its own: a line being rendered never cuts the one being spoken.
        let engine = AVSpeechSynthesizer()
        let tape = JarvisTape(now: ProcessInfo.processInfo.systemUptime)
        // @Sendable: the buffers arrive on the engine's own thread, and a closure tied to the main actor would
        // stop the app there.
        engine.write(utterance, toBufferCallback: { @Sendable buffer in tape.add(buffer) })
        var state = JarvisTape.State.running
        while state == .running, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(40))
            state = tape.state(now: ProcessInfo.processInfo.systemUptime)
        }
        engine.stopSpeaking(at: .immediate) // also keeps the engine alive until here
        if state != .done {
            speechLog.warning("the speech engine gave no sound")
            return nil
        }
        return tape.sound
    }
}

/// One AVSpeechSynthesizer that speaks one text at a time and says when it has been spoken to the end.
@MainActor
final class JarvisSpeaker: NSObject {
    private let engine = AVSpeechSynthesizer()
    /// Kept while it is spoken: its identity is how a late "finished" of an older text is told apart.
    private var utterance: AVSpeechUtterance?
    private var onDone: (@MainActor () -> Void)?

    override init() {
        super.init()
        self.engine.delegate = self
    }

    /// The engine never answers for a text with nothing to pronounce in it ("…", "***").
    nonisolated static func isSpeakable(_ text: String) -> Bool {
        text.contains { $0.isLetter || $0.isNumber }
    }

    /// `onDone` runs once when the text has been spoken, and never when it was stopped or replaced.
    func speak(
        _ text: String,
        voice: AVSpeechSynthesisVoice?,
        rate: Double,
        onDone: @escaping @MainActor () -> Void)
    {
        self.stop()
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        utterance.rate = JarvisSpeechRate.utteranceRate(rate)
        // An optional silence first (reader.leadSilenceMs, 0 = none), so the output is open before the first word.
        utterance.preUtteranceDelay = JarvisConfig.number("reader.leadSilenceMs", in: 0...1000) / 1000
        self.utterance = utterance
        self.onDone = onDone
        if Self.isSpeakable(text) {
            self.engine.speak(utterance)
        } else {
            let id = ObjectIdentifier(utterance)
            Task { self.finished(id) }
        }
    }

    func stop() {
        self.utterance = nil
        self.onDone = nil
        // Always, not only when isSpeaking: a text handed over a moment ago does not count as speaking yet.
        self.engine.stopSpeaking(at: .immediate)
    }

    private func finished(_ id: ObjectIdentifier) {
        guard let utterance = self.utterance, ObjectIdentifier(utterance) == id else { return }
        let onDone = self.onDone
        self.utterance = nil
        self.onDone = nil
        onDone?()
    }
}

extension JarvisSpeaker: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.finished(id) }
    }
}

// MARK: - The closed-app voice

/// Jarvis speaks on the phone without the page (verb say). The words are chosen on the gateway and are discreet
/// by rule. Works with the app on screen or still running behind the lock screen. iOS gives a closed app no way
/// to start sound: a push that arrives then can only show a notification.
@MainActor
enum JarvisSay {
    /// The line being spoken now.
    private static var line: Task<Void, Never>?

    /// The output eats the first 100 to 300 ms while it wakes: a short silence goes first, as on the page.
    static let leadSeconds = 0.25

    /// Returns when the line has begun to sound, so the caller hears of every failure and does not wait for the line
    /// itself: the gateway would give up on a long one and ask again. Lines that arrive together are spoken one
    /// after the other.
    static func say(text: String, buzz: Bool, speed: Double?, voiceName: String?, fx: Bool) async throws {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw JarvisVerbError("say: text is required") }
        guard let voice = JarvisSpeech.pickVoice(language: voiceName.map { "voice:\($0)" } ?? "en-GB") else {
            throw JarvisVerbError("say: this phone has no voice")
        }
        // The one system vibration that also works with the screen locked; its length is Apple's.
        if buzz { AudioServicesPlaySystemSound(SystemSoundID(kSystemSoundID_Vibrate)) }
        let sound = try await self.make(text, voice: voice, speed: speed, fx: fx)
        while let line = self.line {
            await line.value
            if self.line == line { self.line = nil }
        }
        let player = try self.start(sound)
        self.line = Task { await self.finish(player) }
    }

    /// The engine's speed for a line: only with the effects does the pitch drop slow the line down, so it is
    /// spoken that much faster first.
    nonisolated static func engineRate(speed: Double?, numbers: JarvisVoiceFx.Numbers?, fx: Bool) -> Double {
        let playback = fx ? numbers?.speech.playbackRate ?? 1 : 1
        return (speed ?? numbers?.speech.speed ?? 1) / playback
    }

    private static func make(
        _ text: String,
        voice: AVSpeechSynthesisVoice,
        speed: Double?,
        fx: Bool) async throws -> JarvisSound
    {
        let numbers = JarvisVoiceFx.bundled
        if fx, numbers == nil { speechLog.warning("voice-fx.json is missing or damaged: plain voice") }
        let rate = self.engineRate(speed: speed, numbers: numbers, fx: fx)
        guard var sound = await JarvisSpeech.render(text: text, rate: rate, voice: voice) else {
            throw JarvisVerbError("say: the speech engine gave no sound")
        }
        if fx, let numbers {
            sound.samples = await JarvisVoiceFx.processed(
                sound.samples,
                sampleRate: sound.sampleRate,
                numbers: numbers)
            // Played slower than it was made: that is the pitch drop.
            sound.sampleRate = Int(Double(sound.sampleRate) * numbers.speech.playbackRate)
        }
        let lead = JarvisSound.silence(seconds: Self.leadSeconds, sampleRate: sound.sampleRate)
        sound.samples = lead.samples + sound.samples
        return sound
    }

    private static func start(_ sound: JarvisSound) throws -> AVAudioPlayer {
        // A reading in progress waits and goes on with the same sentence, as it does for a navigation prompt.
        JarvisReader.shared.hold(.say)
        do {
            try JarvisAudio.shared.take(.say)
            let player = try AVAudioPlayer(data: sound.wav)
            guard player.play() else { throw JarvisVerbError("the player did not start") }
            return player
        } catch {
            self.letGo()
            throw JarvisVerbError("say: the phone could not play the line: \(error.localizedDescription)")
        }
    }

    private static func finish(_ player: AVAudioPlayer) async {
        // A call that cuts the line stops the player, and the wait ends with it.
        while player.isPlaying {
            try? await Task.sleep(for: .milliseconds(100))
        }
        player.stop()
        self.letGo()
    }

    private static func letGo() {
        JarvisAudio.shared.release(.say)
        JarvisReader.shared.unhold(.say, resume: true)
    }
}
