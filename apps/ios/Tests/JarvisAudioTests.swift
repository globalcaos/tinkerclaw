import AVFoundation
import Foundation
import Testing
@testable import OpenClaw

// MARK: - Voices and speed

struct JarvisSpeechTests {
    private static let daniel = JarvisVoice(
        identifier: "com.apple.voice.compact.en-GB.Daniel",
        name: "Daniel",
        language: "en-GB",
        quality: 1,
        male: true,
        systemDefault: true)
    private static let malcolm = JarvisVoice(
        identifier: "com.apple.voice.premium.en-GB.Malcolm",
        name: "Malcolm (Premium)",
        language: "en-GB",
        quality: 3)
    private static let serena = JarvisVoice(
        identifier: "com.apple.voice.premium.en-GB.Serena",
        name: "Serena (Premium)",
        language: "en-GB",
        quality: 3)
    private static let rocko = JarvisVoice(
        identifier: "com.apple.eloquence.en-GB.Rocko",
        name: "Rocko",
        language: "en-GB",
        quality: 1,
        male: true)
    private static let samantha = JarvisVoice(
        identifier: "com.apple.voice.compact.en-US.Samantha",
        name: "Samantha",
        language: "en-US")
    private static let montse = JarvisVoice(
        identifier: "com.apple.voice.compact.ca-ES.Montserrat",
        name: "Montse",
        language: "ca-ES")
    private static let bells = JarvisVoice(
        identifier: "com.apple.speech.synthesis.voice.Bells",
        name: "Bells",
        language: "en-GB",
        quality: 3,
        novelty: true)

    @Test func `normal speed is Apple's default and faster is always faster`() {
        #expect(JarvisSpeechRate.utteranceRate(1) == AVSpeechUtteranceDefaultSpeechRate)
        let rates = stride(from: 0.5, through: 2.5, by: 0.05).map(JarvisSpeechRate.utteranceRate)
        #expect(zip(rates, rates.dropFirst()).allSatisfy { $0 < $1 })
        #expect(rates.allSatisfy { $0 > AVSpeechUtteranceMinimumSpeechRate && $0 < AVSpeechUtteranceMaximumSpeechRate })
        #expect(JarvisSpeechRate.utteranceRate(9) == JarvisSpeechRate.utteranceRate(2.5))
        #expect(JarvisSpeechRate.utteranceRate(0) == JarvisSpeechRate.utteranceRate(0.5))
        #expect(JarvisSpeechRate.utteranceRate(.nan) == AVSpeechUtteranceDefaultSpeechRate)
    }

    @Test func `a male British voice wins over a better female one, and quality decides between men`() {
        #expect(JarvisVoice.best(for: "en-GB", in: [Self.serena, Self.daniel, Self.samantha]) == Self.daniel)
        #expect(JarvisVoice.best(for: "en", in: [Self.samantha, Self.daniel]) == Self.daniel)
        // Known by name: Apple does not always fill in the gender.
        #expect(JarvisVoice.best(for: "en-GB", in: [Self.daniel, Self.malcolm, Self.serena]) == Self.malcolm)
    }

    @Test func `robotic voices come last and toy voices never`() {
        #expect(JarvisVoice.best(for: "en-GB", in: [Self.rocko, Self.serena, Self.bells]) == Self.serena)
        #expect(JarvisVoice.best(for: "en-GB", in: [Self.rocko]) == Self.rocko)
        #expect(JarvisVoice.best(for: "en-GB", in: [Self.bells]) == nil)
    }

    @Test func `other languages get their own country first, then any`() {
        let all = [Self.daniel, Self.samantha, Self.montse]
        #expect(JarvisVoice.best(for: "en-US", in: all) == Self.samantha)
        #expect(JarvisVoice.best(for: "ca", in: all) == Self.montse)
        #expect(JarvisVoice.best(for: "fr-FR", in: all) == nil)
    }

    @Test func `the page finds its voice by name and the name leads back to it`() throws {
        let voices = [Self.samantha, Self.serena, Self.daniel]
        let wanted = try #require(JarvisVoice.jarvis(in: voices))
        let names = try voices.map { try #require($0.row(wanted: $0 == wanted)["name"] as? String) }
        // The page's own test for the voice: /-x-gbd-/
        #expect(names.filter { $0.contains("-x-gbd-") } == ["ios-x-gbd-\(Self.daniel.identifier)"])
        #expect(names[0] == "ios-x-sam-\(Self.samantha.identifier)")
        #expect(names.map(JarvisVoice.identifier(fromPageName:)) == voices.map(\.identifier))
        #expect(JarvisVoice.identifier(fromPageName: "en-gb-x-gbd-local") == nil)
        #expect(JarvisVoice.identifier(fromPageName: "ios-x-gbd-") == nil)
    }

    @Test func `without a British man no voice is offered as the wanted one`() {
        #expect(JarvisVoice.jarvis(in: [Self.serena, Self.samantha]) == nil)
        let odd = JarvisVoice(identifier: "x", name: "Gbd", language: "en-US")
        #expect(odd.pageName(wanted: false) == "ios-x-gbx-x")
        #expect(JarvisVoice(identifier: "y", name: "Ü", language: "de-DE").pageName(wanted: false) == "ios-x-uxx-y")
    }

    @Test func `a voice row has the fields the page reads`() {
        let row = Self.malcolm.row(wanted: true)
        #expect(row["locale"] as? String == "en-GB")
        #expect(row["network"] as? Bool == false)
        #expect(row["installed"] as? Bool == true)
        #expect(row["quality"] as? Int == 500)
        #expect(JSONSerialization.isValidJSONObject(row))
    }

    @Test func `only text with something to pronounce goes to the engine`() {
        #expect(JarvisSpeaker.isSpeakable("Bon dia."))
        #expect(JarvisSpeaker.isSpeakable("— 4 —"))
        #expect(!JarvisSpeaker.isSpeakable("* * *"))
        #expect(!JarvisSpeaker.isSpeakable(""))
    }

    @Test func `the line's speed makes up for the pitch drop, only with the effects`() throws {
        let numbers = try JarvisVoiceFxTests.frozen()
        #expect(JarvisSay.engineRate(speed: nil, numbers: numbers, fx: true) == 1.3 / 0.92)
        #expect(JarvisSay.engineRate(speed: nil, numbers: numbers, fx: false) == 1.3)
        #expect(JarvisSay.engineRate(speed: 1, numbers: numbers, fx: false) == 1)
        #expect(JarvisSay.engineRate(speed: nil, numbers: nil, fx: true) == 1)
    }

    /// Prints what the phone's voice really does with each speed, to correct JarvisSpeechRate.scalePerDoubling.
    /// Run it with TEST_RUNNER_JARVIS_MEASURE_SPEECH=1 in front of xcodebuild test.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["JARVIS_MEASURE_SPEECH"] != nil))
    @MainActor func `measure the real speech speeds`() async throws {
        let voice = JarvisSpeech.pickVoice(language: "en-GB")
        let text = "The quick brown fox jumps over the lazy dog, and then it walks slowly home along the river."
        func seconds(_ speed: Double) async throws -> Double {
            let made = await JarvisSpeech.render(text: text, rate: speed, voice: voice)
            let sound = try #require(made)
            let loud = sound.samples.indices.filter { abs(sound.samples[$0]) > 0.01 }
            let first = try #require(loud.first)
            let last = try #require(loud.last)
            return Double(last - first) / Double(sound.sampleRate)
        }
        let normal = try await seconds(1)
        for speed in [0.8, 1.1, 1.25, 1.3 / 0.92, 1.6, 2] {
            let real = try await normal / seconds(speed)
            print("speech speed: asked \(speed), got \(real) (\(voice?.identifier ?? "no voice"))")
        }
    }
}

// MARK: - Sound and session

struct JarvisSoundTests {
    @Test func `the WAV is 16-bit mono with the right header and clipped samples`() {
        let wav = [UInt8](JarvisSound(samples: [0, 0.5, -0.5, 2, -2, .nan], sampleRate: 22050).wav)
        #expect(wav.count == 44 + 12)
        #expect(String(decoding: wav[0..<4], as: UTF8.self) == "RIFF")
        #expect(String(decoding: wav[8..<16], as: UTF8.self) == "WAVEfmt ")
        #expect(String(decoding: wav[36..<40], as: UTF8.self) == "data")
        func int(_ at: Int, _ count: Int) -> Int {
            (0..<count).reduce(0) { $0 | Int(wav[at + $1]) << (8 * $1) }
        }
        #expect(int(4, 4) == wav.count - 8)
        #expect(int(16, 4) == 16)
        #expect(int(20, 2) == 1)
        #expect(int(22, 2) == 1)
        #expect(int(24, 4) == 22050)
        #expect(int(28, 4) == 44100)
        #expect(int(32, 2) == 2)
        #expect(int(34, 2) == 16)
        #expect(int(40, 4) == 12)
        let samples = (0..<6).map { Int16(truncatingIfNeeded: int(44 + 2 * $0, 2)) }
        #expect(samples == [0, 16383, -16383, 32767, -32767, 0])
    }

    @Test func `a line ends with the empty piece, or with two quiet seconds`() {
        let tape = JarvisTape(now: 100)
        #expect(tape.state(now: 110) == .running)
        tape.add([0.1, 0.2], sampleRate: 22050, now: 111)
        #expect(tape.state(now: 112) == .running)
        #expect(tape.state(now: 113.5) == .done)
        tape.add([0.3], sampleRate: 22050, now: 113.6)
        tape.add([], sampleRate: 0, now: 113.7)
        #expect(tape.state(now: 113.7) == .done)
        #expect(tape.sound == JarvisSound(samples: [0.1, 0.2, 0.3], sampleRate: 22050))
    }

    @Test func `an engine that gives nothing is a failure, not a wait`() {
        let silent = JarvisTape(now: 0)
        #expect(silent.state(now: 16) == .failed)
        let empty = JarvisTape(now: 0)
        empty.add([], sampleRate: 0, now: 1)
        #expect(empty.state(now: 1) == .failed)
    }

    @Test func `the microphone's settings win over the reading's, and those over a line's`() {
        #expect(JarvisAudio.lead(of: []) == nil)
        #expect(JarvisAudio.lead(of: [.line, .say]) == .say)
        #expect(JarvisAudio.lead(of: [.say, .reader, .line]) == .reader)
        #expect(JarvisAudio.lead(of: Set(JarvisAudio.Use.allCases)) == .recorder)
    }

    @Test func `interruptions are read from the notification's numbers`() {
        let began = AVAudioSession.InterruptionType.began.rawValue
        let ended = AVAudioSession.InterruptionType.ended.rawValue
        let resume = AVAudioSession.InterruptionOptions.shouldResume.rawValue
        #expect(JarvisInterruption(type: began, options: nil) == .began)
        #expect(JarvisInterruption(type: ended, options: resume) == .ended(shouldResume: true))
        #expect(JarvisInterruption(type: ended, options: nil) == .ended(shouldResume: false))
        #expect(JarvisInterruption(type: nil, options: nil) == nil)
    }
}

// MARK: - The reader

struct JarvisReadingListTests {
    /// Three paragraphs: 0 (a title), 1 (two sentences), 2 (one sentence).
    private static let json = #"""
    {"q":"17-1","doc":"d1","title":"A paper","rate":1.25,"lang":"en-GB","more":true,"items":[
      ["Title",1,"head",0,1,0,-1],["First.",1,"",1,1,1,-1],["Second.",1,"para",1,1,2,4],["  ",2,"",2,2,0,-1],
      ["Third.",2,"",2,2,1,-1]]}
    """#

    private func list() throws -> JarvisReadingList {
        try #require(JarvisReadingList(json: Self.json))
    }

    @Test func `the page's list is read as the page wrote it`() throws {
        let list = try self.list()
        #expect([list.queue, list.doc, list.title, list.lang] == ["17-1", "d1", "A paper", "en-GB"])
        #expect(list.rate == 1.25)
        #expect(list.more)
        #expect(list.items.map(\.text) == ["Title", "First.", "Second.", "Third."]) // the blank one is dropped
        let second = JarvisReadingList.Item(
            text: "Second.", page: 1, pause: "para", para: 1, listPage: 1, listIdx: 2, from: 4)
        #expect(list.items[2] == second)
        #expect(JarvisReadingList(json: "not json") == nil)
        #expect(JarvisReadingList(json: #"{"rate":"fast"}"#)?.rate == 1)
    }

    @Test func `more of the list is added, a part of another list is not`() throws {
        var list = try self.list()
        let other = list.append(json: #"{"q":"17-2","items":[["No.",3,"",3,3,0,-1]],"more":false}"#)
        #expect(!other)
        #expect(list.items.count == 4)
        let same = list.append(json: #"{"q":"17-1","items":[["Fourth.",3,"",3,3,0,-1]],"more":false}"#)
        #expect(same)
        #expect(list.items.last?.text == "Fourth.")
        #expect(!list.more)
    }

    @Test func `at the end the last sentence is still the one shown`() throws {
        var list = try self.list()
        list.at = 4
        #expect(list.current == nil)
        #expect(list.shown?.text == "Third.")
        #expect(JarvisReadingList().shown == nil)
    }

    @Test func `pauses follow the page's table and the speed`() throws {
        var list = try self.list()
        list.rate = 1
        #expect(abs(list.pauseAfter - 1.15) < 1e-9)
        list.at = 1
        #expect(list.pauseAfter == 0)
        list.at = 2
        #expect(abs(list.pauseAfter - 0.425) < 1e-9)
        list.rate = 2
        #expect(abs(list.pauseAfter - 0.2125) < 1e-9)
    }

    @Test func `next and previous move by paragraph`() throws {
        var list = try self.list()
        #expect(list.paragraph(1) == 1)
        #expect(list.paragraph(-1) == 0)
        list.at = 2
        #expect(list.paragraph(1) == 3)
        #expect(list.paragraph(-1) == 1) // in the middle: the start of this one
        list.at = 1
        #expect(list.paragraph(-1) == 0) // at its start: the one before
        list.at = 3
        #expect(list.paragraph(1) == nil)
        #expect(list.paragraph(-1) == 1)
        #expect(JarvisReadingList().paragraph(1) == nil)
    }

    @Test func `speeds step through the page's menu and print as JavaScript prints them`() throws {
        #expect(JarvisReadingList.step(1, 1) == 1.1)
        #expect(JarvisReadingList.step(1.1, -1) == 1)
        #expect(JarvisReadingList.step(2, 1) == 2)
        #expect(JarvisReadingList.step(0.8, -1) == 0.8)
        #expect(JarvisReadingList.step(1.3, 1) == 1.4) // 1.25 is the nearest
        #expect(JarvisReadingList.keptRate(Double(Float(1.1))) == 1.1)
        #expect(JarvisReadingList.keptRate(9) == 2.5)
        var list = try self.list()
        let labels = JarvisReadingList.speeds.map { speed in
            list.rate = speed
            return list.rateLabel
        }
        #expect(labels == ["0.8", "0.9", "1", "1.1", "1.25", "1.4", "1.6", "1.8", "2"])
        #expect(list.pageLine == "Page 1 · 2×")
    }

    @Test func `a report names the sentence as the page's list does`() throws {
        var list = try self.list()
        list.at = 2
        let report = list.report(state: "at", playing: true, message: "", place: [:])
        let expected: NSDictionary = [
            "ev": "reader", "state": "at", "q": "17-1", "doc": "d1", "page": 1, "idx": 2, "from": 4,
            "active": true, "playing": true, "rate": "1.25",
        ]
        #expect(expected.isEqual(to: report))
        list.at = 1
        let error = list.report(state: "error", playing: false, message: "no sound", place: [:])
        #expect(error["from"] == nil)
        #expect(error["message"] as? String == "no sound")
    }

    @Test func `with no list in memory the kept place answers, without a speed`() throws {
        var list = try self.list()
        list.at = 2
        let place = try #require(list.place(now: Date(timeIntervalSince1970: 1000)))
        let report = JarvisReadingList().report(state: "state", playing: false, message: "", place: place)
        let expected: NSDictionary = [
            "ev": "reader", "state": "state", "doc": "d1", "page": 1, "idx": 2, "ts": 1_000_000,
            "active": false, "playing": false,
        ]
        #expect(expected.isEqual(to: report))
        let nothing = JarvisReadingList().report(state: "state", playing: false, message: "", place: [:])
        #expect(nothing["doc"] == nil)
        #expect(nothing["active"] as? Bool == false)
    }

    @Test func `the kept list and place come back after the app was dropped`() throws {
        var list = try self.list()
        list.at = 3
        list.rate = 1.6
        let place = try #require(list.place(now: Date()))
        let parts = [
            Self.json.replacingOccurrences(of: "\n", with: " "),
            #"{"q":"other","items":[["No.",3,"",3,3,0,-1]],"more":true}"#,
            #"{"q":"17-1","items":[["Fourth.",3,"",3,3,0,-1]],"more":true}"#,
        ]
        let back = try #require(JarvisReadingList(lines: parts, place: place))
        #expect(back.items.map(\.text) == ["Title", "First.", "Second.", "Third.", "Fourth."])
        #expect(back.at == 3)
        #expect(back.rate == 1.6)
        #expect(!back.more) // nobody is going to send the rest
        #expect(JarvisReadingList(lines: parts, place: ["q": "older", "at": 3])?.at == 0)
        #expect(JarvisReadingList(lines: parts, place: ["q": "17-1", "at": 99])?.at == 4)
        #expect(JarvisReadingList(lines: [], place: place) == nil)
    }

    @Test func `the file starts anew with a new list and grows with its parts`() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = JarvisReaderFile(url: folder.appendingPathComponent("queue.jsonl"))
        #expect(file.lines().isEmpty)
        file.save("old", fresh: true)
        file.save("{\"a\":\n1}", fresh: true)
        file.save("second", fresh: false)
        #expect(file.lines() == ["{\"a\": 1}", "second"])
    }
}

// MARK: - The recorder

struct JarvisRecorderTests {
    @Test func `pieces join without padding and cover the file once`() {
        #expect(JarvisRecorder.chunkBytes == 192 * 1024)
        #expect(JarvisRecorder.chunkBytes % 3 == 0)
        let size = 2 * JarvisRecorder.chunkBytes + 5
        let pieces = JarvisRecorder.chunks(of: size)
        #expect(pieces.map(\.count) == [JarvisRecorder.chunkBytes, JarvisRecorder.chunkBytes, 5])
        #expect(pieces.last?.upperBound == size)
        #expect(JarvisRecorder.chunks(of: JarvisRecorder.chunkBytes).count == 1)
        #expect(JarvisRecorder.chunks(of: 0).isEmpty)
    }

    @Test func `a full recording stays under the page's cap with its index`() {
        #expect(JarvisRecorder.maxBytes == 17 * 1024 * 1024)
        #expect(!JarvisRecorder.isFull(16 * 1024 * 1024))
        #expect(JarvisRecorder.isFull(JarvisRecorder.maxBytes - JarvisRecorder.indexBytes))
        // One 4-byte index entry for each AAC packet of 1024 samples, for as long as the cap lasts.
        let seconds = Double(JarvisRecorder.maxBytes) * 8 / 24000
        #expect(seconds > 90 * 60)
        #expect(4 * seconds * 24000 / 1024 < Double(JarvisRecorder.indexBytes))
    }

    @Test func `it records what iOS can: mono AAC`() {
        #expect(JarvisRecorder.settings[AVFormatIDKey] as? Int == Int(kAudioFormatMPEG4AAC))
        #expect(JarvisRecorder.settings[AVNumberOfChannelsKey] as? Int == 1)
        #expect(JarvisRecorder.mime == "audio/mp4")
    }
}

// MARK: - The metallic voice

struct JarvisVoiceFxTests {
    /// The numbers as they were on 2026-12-02, only to compare this port with the page's own code. Nobody hears
    /// them: the app plays with voice-fx.json, and tuning that file must not turn these tests red.
    static func frozen() throws -> JarvisVoiceFx.Numbers {
        try JarvisVoiceFx.parse(Data(Self.frozenJSON.utf8))
    }

    private static let frozenJSON = #"""
    {"format":1,"speech":{"speed":1.3,"playbackRate":0.92},"pitch":{"minHz":70,"maxHz":300},
    "intonation":{"k":3.0,"ratioMin":0.4,"ratioMax":2.5},
    "fork":{"level":0.32,"partials":[[1,1],[2.756,0.7],[5.404,0.5],[8.933,0.35]],
    "vowel":[[700,1,25],[1100,0.7,30],[2600,0.45,45]],"barMix":1.5,"layerBase":0.14,"layerLow":0.175,
    "layerHigh":0.035,"barOctave":2,"step":4,"forkIntonation":2,"octave":1,"gridHz":110,"forkMinHz":40,
    "forkMaxHz":1200,"ringMs":30,"fadeMs":3,"attackMs":3,"nyquist":0.45,"vowelMaxHz":4500,"buzz":0.05,
    "vowelGain":0.7,"norm":3.06},
    "chain":{"comb":[[0,0.8],[4,0.2],[9,0]],
    "flanger":{"delayMs":2,"depthMs":2,"rateHz":0.5,"feedback":0.25,"wet":0.3},"echo":[[0,0.8],[10,0]],
    "highpass":{"hz":300,"q":1},"treble":{"hz":3000,"gainDb":7},
    "chorus":{"dry":0.5,"delayMs":20,"depthMs":2,"rateHz":0.25,"wet":0},
    "tremolo":{"base":0.95,"depth":0.05,"rateHz":60},"gain":1.6,
    "limiter":{"thresholdDb":-3,"ratio":20,"kneeDb":30,"attackS":0.003,"releaseS":0.25}}}
    """#

    private static let rate = 16000

    /// A voice-like glide from 100 to 200 Hz with three harmonics, one second.
    private static func glide() -> [Float] {
        var phase = 0.0
        return (0..<Self.rate).map { i in
            let hz = 100 * pow(2, Double(i) / Double(Self.rate))
            phase += 2 * Double.pi * hz / Double(Self.rate)
            let sum = sin(phase) + 0.5 * sin(2 * phase) + 0.3 * sin(3 * phase)
            return Float(0.3 * sum)
        }
    }

    private static func rms(_ x: [Float]) -> Double {
        (x.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(x.count)).squareRoot()
    }

    /// Five samples and the loudness against the numbers the page's TypeScript (and the Android chain) gave for the
    /// same glide.
    private static func matches(_ x: [Float], _ expected: [Float], rms: Double) -> Bool {
        let at = [2000, 5003, 8000, 11007, 14000]
        return x.count == Self.rate
            && zip(at, expected).allSatisfy { abs(x[$0] - $1) < 0.001 }
            && abs(Self.rms(x) - rms) < 0.0005
    }

    @Test func `the app carries the one copy of the numbers`() throws {
        let numbers = try #require(JarvisVoiceFx.bundled)
        #expect(numbers.format == 1)
        #expect(numbers.speech.playbackRate > 0)
    }

    @Test func `a file that lacks a number is refused`() {
        let short = Self.frozenJSON.replacingOccurrences(of: #""norm":3.06"#, with: #""other":3.06"#)
        #expect(throws: (any Error).self) { try JarvisVoiceFx.parse(Data(short.utf8)) }
        let row = Self.frozenJSON.replacingOccurrences(of: "[9,0]", with: "[9]")
        #expect(throws: (any Error).self) { try JarvisVoiceFx.parse(Data(row.utf8)) }
    }

    @Test func `pitch is tracked as on the page`() throws {
        let numbers = try Self.frozen()
        let f0 = JarvisVoiceFx.trackPitch(
            Self.glide(), sampleRate: Self.rate, hop: 160, win: 640, pitch: numbers.pitch)
        #expect(f0.count == 94)
        #expect(abs(f0[10] - 108.844) < 0.01)
        #expect(abs(f0[40] - 134.454) < 0.01)
        #expect(abs(f0[70] - 164.948) < 0.01)
    }

    @Test func `intonation and fork match the page`() throws {
        let numbers = try Self.frozen()
        let sung = JarvisVoiceFx.exaggerateIntonation(
            Self.glide(), sampleRate: Self.rate, k: numbers.intonation.k, numbers: numbers)
        #expect(Self.matches(sung, [0.02567, 0.07712, -0.10741, -0.15659, 0.07774], rms: 0.193436))
        let fork = JarvisVoiceFx.singingFork(
            sung, sampleRate: Self.rate, level: numbers.fork.level, numbers: numbers)
        #expect(Self.matches(fork, [0.00027, -0.00823, -0.08172, -0.00221, -0.04594], rms: 0.027656))
    }

    @Test func `the whole voice matches the Android one`() async throws {
        let numbers = try Self.frozen()
        let voice = await JarvisVoiceFx.processed(Self.glide(), sampleRate: Self.rate, numbers: numbers)
        #expect(Self.matches(voice, [-0.03198, 0.09292, 0.01245, 0.02998, -0.14574], rms: 0.066453))
    }

    /// The tuned file turns the 9 ms tap, the 10 ms echo and the wet chorus off; they are on here so a later tuning
    /// that uses them finds them working.
    @Test func `the parts of the chain that are off today work too`() throws {
        var chain = try Self.frozen().chain
        chain.comb[2][1] = 0.15
        chain.echo[1][1] = 0.25
        chain.chorus.wet = 0.3
        let voice = JarvisVoiceFx.chain(Self.glide(), rate: Double(Self.rate), numbers: chain)
        #expect(Self.matches(voice, [0.04911, 0.07234, -0.15382, 0.02313, -0.15748], rms: 0.091394))
    }

    @Test func `silence and very short sounds come back as they were`() throws {
        let numbers = try Self.frozen()
        #expect(JarvisVoiceFx.process([], sampleRate: Self.rate, numbers: numbers).isEmpty)
        let quiet = [Float](repeating: 0, count: 4000)
        #expect(JarvisVoiceFx.process(quiet, sampleRate: Self.rate, numbers: numbers) == quiet)
        let x = Self.glide()
        #expect(JarvisVoiceFx.exaggerateIntonation(x, sampleRate: Self.rate, k: 1, numbers: numbers) == x)
    }
}
