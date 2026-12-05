import Accelerate
import Foundation

/// Jarvis's phone voice without the Tinker page (JarvisVoiceFx.kt): the same processing as
/// tinker-ui/src/voice-intonation.ts and the Web Audio chain in voice-in-browser.ts, so a line spoken by the
/// app sounds like one spoken by the page. The pitch drop is not here: the player plays at `playbackRate`.
///
/// No tuning number lives in this file. They all come from voice-fx.json, the one copy the page, the Android
/// app and this app share; they were tuned by ear, so they change there and never here. Every field is
/// required: a file that lacks one gives no effects at all, instead of a number guessed in code.
enum JarvisVoiceFx {
    struct Numbers: Decodable, Sendable {
        var format: Int
        var speech: Speech
        var pitch: Pitch
        var intonation: Intonation
        var fork: Fork
        var chain: Chain
    }

    struct Speech: Decodable, Sendable {
        var speed: Double
        var playbackRate: Double
    }

    struct Pitch: Decodable, Sendable {
        var minHz: Double
        var maxHz: Double
    }

    struct Intonation: Decodable, Sendable {
        var k: Double
        var ratioMin: Double
        var ratioMax: Double
    }

    struct Fork: Decodable, Sendable {
        var level: Double
        /// [multiple of the note, loudness]
        var partials: [[Double]]
        /// [formant Hz, loudness, width Hz]
        var vowel: [[Double]]
        var barMix: Double
        var layerBase: Double
        var layerLow: Double
        var layerHigh: Double
        var barOctave: Double
        var step: Double
        var forkIntonation: Double
        var octave: Double
        var gridHz: Double
        var forkMinHz: Double
        var forkMaxHz: Double
        var ringMs: Double
        var fadeMs: Double
        var attackMs: Double
        var nyquist: Double
        var vowelMaxHz: Double
        var buzz: Double
        var vowelGain: Double
        var norm: Double
    }

    struct Chain: Decodable, Sendable {
        /// [delay ms, gain]
        var comb: [[Double]]
        var flanger: Flanger
        /// [delay ms, gain]
        var echo: [[Double]]
        var highpass: Highpass
        var treble: Treble
        var chorus: Chorus
        var tremolo: Tremolo
        var gain: Double
        var limiter: Limiter
    }

    struct Flanger: Decodable, Sendable {
        var delayMs: Double
        var depthMs: Double
        var rateHz: Double
        var feedback: Double
        var wet: Double
    }

    struct Highpass: Decodable, Sendable {
        var hz: Double
        var q: Double
    }

    struct Treble: Decodable, Sendable {
        var hz: Double
        var gainDb: Double
    }

    struct Chorus: Decodable, Sendable {
        var dry: Double
        var delayMs: Double
        var depthMs: Double
        var rateHz: Double
        var wet: Double
    }

    struct Tremolo: Decodable, Sendable {
        var base: Double
        var depth: Double
        var rateHz: Double
    }

    struct Limiter: Decodable, Sendable {
        var thresholdDb: Double
        var ratio: Double
        var kneeDb: Double
        var attackS: Double
        var releaseS: Double
    }

    /// The app's own copy of voice-fx.json; nil when the file is missing or lacks a number.
    static let bundled: Numbers? = {
        guard let url = Bundle.main.url(forResource: "voice-fx", withExtension: "json"),
              let data = try? Data(contentsOf: url)
        else { return nil }
        return try? Self.parse(data)
    }()

    static func parse(_ data: Data) throws -> Numbers {
        let numbers = try JSONDecoder().decode(Numbers.self, from: data)
        let pairs = numbers.fork.partials + numbers.chain.comb + numbers.chain.echo
        guard pairs.allSatisfy({ $0.count >= 2 }), numbers.fork.vowel.allSatisfy({ $0.count >= 3 }) else {
            throw JarvisVerbError("voice-fx.json: a row is too short")
        }
        return numbers
    }

    /// `process` away from the main thread: a ten-second line is a few hundred million multiplications.
    static func processed(_ x: [Float], sampleRate: Int, numbers: Numbers) async -> [Float] {
        await Task.detached(priority: .userInitiated) {
            Self.process(x, sampleRate: sampleRate, numbers: numbers)
        }.value
    }

    /// Intonation, fork and chain at the speech engine's rate; the result is meant to play at that rate x
    /// playbackRate.
    static func process(_ x: [Float], sampleRate: Int, numbers: Numbers) -> [Float] {
        let sung = Self.exaggerateIntonation(x, sampleRate: sampleRate, k: numbers.intonation.k, numbers: numbers)
        let fork = Self.singingFork(sung, sampleRate: sampleRate, level: numbers.fork.level, numbers: numbers)
        let mixed = zip(sung, fork).map { $0 + $1 }
        // After playbackRate a sample lasts 1 / (sampleRate x rate) s: the chain's times are in that clock.
        return Self.chain(mixed, rate: Double(sampleRate) * numbers.speech.playbackRate, numbers: numbers.chain)
    }

    /// JavaScript's Math.round (halves go up), so frames and delays fall on the page's own samples.
    private static func round(_ value: Double) -> Int {
        Int((value + 0.5).rounded(.down))
    }

    // MARK: - Pitch

    /// Pitch per 10 ms frame (Hz), 0 = unvoiced.
    static func trackPitch(_ x: [Float], sampleRate: Int, hop: Int, win: Int, pitch: Pitch) -> [Float] {
        let rate = Double(sampleRate)
        let minLag = Int((rate / pitch.maxHz).rounded(.down))
        let maxLag = Int((rate / pitch.minHz).rounded(.up))
        let frames = max(0, (x.count - win - maxLag) / hop)
        guard frames > 0, minLag > 0, minLag <= maxLag else { return [] }

        // Running sum of squares: the energy of any window is one subtraction.
        let wave = x.map(Double.init)
        var power = [Double](repeating: 0, count: wave.count + 1)
        for i in wave.indices {
            power[i + 1] = power[i] + wave[i] * wave[i]
        }
        let rms = (power[wave.count] / Double(max(1, wave.count))).squareRoot()
        let floorEnergy = Double(win) * (0.1 * rms) * (0.1 * rms)

        var f0 = [Float](repeating: 0, count: frames)
        wave.withUnsafeBufferPointer { samples in
            guard let base = samples.baseAddress else { return }
            for frame in 0..<frames {
                let start = frame * hop
                let e0 = power[start + win] - power[start]
                if e0 < floorEnergy { continue }
                var best = 0.0
                var bestLag = 0
                for lag in minLag...maxLag {
                    var dot = 0.0
                    vDSP_dotprD(base + start, 1, base + start + lag, 1, &dot, vDSP_Length(win))
                    let e1 = max(0, power[start + lag + win] - power[start + lag])
                    let r = dot / (e0 * e1 + 1e-12).squareRoot()
                    if r > best {
                        best = r
                        bestLag = lag
                    }
                }
                if best > 0.6 { f0[frame] = Float(rate / Double(bestLag)) }
            }
        }

        // A 5-frame median removes single-frame octave slips.
        var out = [Float](repeating: 0, count: frames)
        for frame in 0..<frames where f0[frame] != 0 {
            let near = f0[max(0, frame - 2)...min(frames - 1, frame + 2)].filter { $0 > 0 }.sorted()
            out[frame] = near[near.count / 2]
        }
        return out
    }

    private static func logMean(_ f0: [Float]) -> (mean: Double, voiced: Int) {
        let voiced = f0.filter { $0 > 0 }
        guard !voiced.isEmpty else { return (0, 0) }
        return (voiced.reduce(0.0) { $0 + log(Double($1)) } / Double(voiced.count), voiced.count)
    }

    // MARK: - Intonation

    /// Pitch contour widened by k around the line's mean (TD-PSOLA); timing unchanged.
    static func exaggerateIntonation(_ x: [Float], sampleRate: Int, k: Double, numbers: Numbers) -> [Float] {
        let hop = Self.round(Double(sampleRate) * 0.01)
        let win = Self.round(Double(sampleRate) * 0.04)
        let f0 = Self.trackPitch(x, sampleRate: sampleRate, hop: hop, win: win, pitch: numbers.pitch)
        let (logMean, voiced) = Self.logMean(f0)
        if voiced < 5 || k == 1 { return x }
        let halfWin = Double(win) / 2
        let limits = numbers.intonation

        // As on the page: the frame of a fractional time, win / 2 not rounded.
        func frame(_ t: Double) -> Int {
            min(f0.count - 1, max(0, Self.round((t - halfWin) / Double(hop))))
        }
        func period(_ fi: Int) -> Double {
            f0[fi] > 0 ? Double(sampleRate) / Double(f0[fi]) : Double(hop)
        }
        func ratio(_ fi: Int) -> Double {
            guard f0[fi] > 0 else { return 1 }
            let widened = exp((k - 1) * (log(Double(f0[fi])) - logMean))
            return min(limits.ratioMax, max(limits.ratioMin, widened))
        }

        // Analysis marks: one per pitch period (one per hop when unvoiced).
        var marks: [Int] = []
        var t = 0.0
        while t < Double(x.count) {
            marks.append(Self.round(t))
            t += period(frame(t))
        }
        var out = [Float](repeating: 0, count: x.count)
        var weight = [Float](repeating: 0, count: x.count)
        var j = 0
        var ts = 0.0
        while ts < Double(x.count) {
            while j + 1 < marks.count, abs(Double(marks[j + 1]) - ts) <= abs(Double(marks[j]) - ts) {
                j += 1
            }
            let from = marks[j]
            let fi = frame(Double(from))
            let p = period(fi)
            let half = max(2, Self.round(p))
            let to = Self.round(ts)
            for n in -half...half {
                let src = from + n
                let dst = to + n
                if src < 0 || src >= x.count || dst < 0 || dst >= x.count { continue }
                let w = Float(0.5 + 0.5 * cos(Double.pi * Double(n) / Double(half)))
                out[dst] += x[src] * w
                weight[dst] += w
            }
            ts += p / ratio(fi)
        }
        for i in out.indices {
            out[i] /= max(weight[i], 1)
        }
        return out
    }

    // MARK: - The singing fork

    private static func vowelAmps(note: Double, rate: Double, fork: Fork) -> [Double] {
        let top = min(fork.vowelMaxHz, rate * fork.nyquist)
        var amps: [Double] = []
        var k = 1.0
        while k * note < top {
            let hz = k * note
            var gain = fork.buzz / k // a little of the plain buzz so low notes still sound
            for formant in fork.vowel {
                let away = (hz - formant[0]) / formant[2]
                gain += formant[1] * exp(-(away * away))
            }
            amps.append(gain)
            k += 1
        }
        let rms = amps.reduce(0.0) { $0 + $1 * $1 / 2 }.squareRoot()
        let scale = fork.vowelGain / (rms > 0 ? rms : 1)
        return amps.map { $0 * scale }
    }

    /// One note of the fork: struck-metal partials over a quiet sung vowel in three octaves.
    private struct Note {
        let note: Double
        var env = 0.0
        private var phase: [Double]
        private var vowelPhase = 0.0
        private let base: [Double]
        private let low: [Double]
        private let high: [Double]

        init(note: Double, rate: Double, fork: Fork) {
            self.note = note
            self.phase = [Double](repeating: 0, count: fork.partials.count)
            self.base = note > 0 ? JarvisVoiceFx.vowelAmps(note: note, rate: rate, fork: fork) : []
            self.low = note > 0 ? JarvisVoiceFx.vowelAmps(note: 2 * note, rate: rate, fork: fork) : []
            self.high = note > 0 ? JarvisVoiceFx.vowelAmps(note: 4 * note, rate: rate, fork: fork) : []
        }

        mutating func sing(rate: Double, fork: Fork) -> Double {
            let turn = 2 * Double.pi / rate
            var bar = 0.0
            for (p, partial) in fork.partials.enumerated() {
                let hz = fork.barOctave * self.note * partial[0]
                if hz >= rate * fork.nyquist { continue }
                self.phase[p] += turn * hz
                bar += partial[1] * sin(self.phase[p])
            }
            self.vowelPhase += turn * self.note
            var sum = bar * fork.barMix
            sum += fork.layerBase * Self.layer(self.base, phase: self.vowelPhase)
            sum += fork.layerLow * Self.layer(self.low, phase: 2 * self.vowelPhase)
            sum += fork.layerHigh * Self.layer(self.high, phase: 4 * self.vowelPhase)
            return self.env * sum
        }

        private static func layer(_ amps: [Double], phase: Double) -> Double {
            var sum = 0.0
            for k in amps.indices {
                sum += amps[k] * sin(Double(k + 1) * phase)
            }
            return sum
        }
    }

    /// The fork track to add to `x` (same length); `level` is its loudness relative to the voice.
    static func singingFork(_ x: [Float], sampleRate: Int, level: Double, numbers: Numbers) -> [Float] {
        let fork = numbers.fork
        let rate = Double(sampleRate)
        let hop = Self.round(rate * 0.01)
        let win = Self.round(rate * 0.04)
        let f0 = Self.trackPitch(x, sampleRate: sampleRate, hop: hop, win: win, pitch: numbers.pitch)
        var out = [Float](repeating: 0, count: x.count)
        if f0.isEmpty || level <= 0 { return out }
        let logMean = Self.logMean(f0).mean
        let energy: [Double] = f0.indices.map { fi in
            let sum = x[(fi * hop)..<(fi * hop + win)].reduce(0.0) { $0 + Double($1) * Double($1) }
            return (sum / Double(win)).squareRoot()
        }
        let ring = exp(-1 / (fork.ringMs / 1000 * rate))
        let fade = exp(-1 / (fork.fadeMs / 1000 * rate))
        let attack = 1 - exp(-1 / (fork.attackMs / 1000 * rate))
        let loudness = level / fork.norm
        let halfWin = Double(win) / 2

        // The fork's own exaggerated pitch, then the grid note nearest it.
        func gridNote(_ hz: Double) -> Double {
            let pushed = exp(logMean + fork.forkIntonation * (log(hz) - logMean))
            let forkHz = min(fork.forkMaxHz, max(fork.forkMinHz, pushed))
            let steps = Self.round(log2(forkHz / fork.gridHz) * 12 / fork.step)
            return fork.octave * fork.gridHz * pow(2, fork.step * Double(steps) / 12)
        }
        let notes = f0.map { $0 > 0 ? gridNote(Double($0)) : 0 }

        var now = Note(note: 0, rate: rate, fork: fork)
        var before = now
        for i in x.indices {
            let fi = min(f0.count - 1, max(0, Self.round((Double(i) - halfWin) / Double(hop))))
            if f0[fi] > 0 {
                if notes[fi] != now.note {
                    before = now
                    now = Note(note: notes[fi], rate: rate, fork: fork)
                }
                let drive = energy[fi]
                now.env = drive > now.env ? now.env + (drive - now.env) * attack : now.env * ring
            } else {
                now.env *= ring
            }
            before.env *= fade
            let sum = now.sing(rate: rate, fork: fork) + before.sing(rate: rate, fork: fork)
            out[i] = Float(loudness * sum)
        }
        return out
    }

    // MARK: - The metallic chain

    /// Web Audio clamps a delay inside a feedback loop to one render quantum (128 frames, at the phone's
    /// 48 kHz). The page's flanger is such a loop, so its delay never goes below this.
    private static let loopMinSeconds = 128.0 / 48000

    private struct Biquad {
        let b0: Double
        let b1: Double
        let b2: Double
        let a1: Double
        let a2: Double
        private var x1 = 0.0
        private var x2 = 0.0
        private var y1 = 0.0
        private var y2 = 0.0

        /// Web Audio's highpass: Q in dB.
        static func highpass(_ numbers: Highpass, rate: Double) -> Biquad {
            let w = 2 * Double.pi * numbers.hz / rate
            let alpha = sin(w) / (2 * pow(10, numbers.q / 20))
            let c = cos(w)
            return Biquad(b0: (1 + c) / 2, b1: -(1 + c), b2: (1 + c) / 2, a0: 1 + alpha, a1: -2 * c, a2: 1 - alpha)
        }

        /// Web Audio's highshelf (slope 1).
        static func highshelf(_ numbers: Treble, rate: Double) -> Biquad {
            let a = pow(10, numbers.gainDb / 40)
            let w = 2 * Double.pi * numbers.hz / rate
            let c = cos(w)
            let alpha = sin(w) / 2 * 2.0.squareRoot()
            let slope = 2 * a.squareRoot() * alpha
            let up = a + 1
            let down = a - 1
            return Biquad(
                b0: a * (up + down * c + slope),
                b1: -2 * a * (down + up * c),
                b2: a * (up + down * c - slope),
                a0: up - down * c + slope,
                a1: 2 * (down - up * c),
                a2: up - down * c - slope)
        }

        private init(b0: Double, b1: Double, b2: Double, a0: Double, a1: Double, a2: Double) {
            self.b0 = b0 / a0
            self.b1 = b1 / a0
            self.b2 = b2 / a0
            self.a1 = a1 / a0
            self.a2 = a2 / a0
        }

        mutating func run(_ v: Double) -> Double {
            let fed = self.b0 * v + self.b1 * self.x1 + self.b2 * self.x2
            let y = fed - self.a1 * self.y1 - self.a2 * self.y2
            self.x2 = self.x1
            self.x1 = v
            self.y2 = self.y1
            self.y1 = y
            return y
        }
    }

    /// Linear read of `line` at a fractional index (only past samples; 0 before the start).
    private static func read(_ line: [Float], at position: Double) -> Double {
        let whole = position.rounded(.down)
        let i = Int(whole)
        if i < 0 || i >= line.count { return 0 }
        let part = position - whole
        let next = i + 1 < line.count ? Double(line[i + 1]) : 0
        return Double(line[i]) * (1 - part) + next * part
    }

    /// Sum of [delay ms, gain] taps, as delayTap() builds them on the page.
    private static func tapped(_ x: [Float], taps: [[Double]], rate: Double) -> [Float] {
        var out = [Float](repeating: 0, count: x.count)
        for tap in taps where tap[1] != 0 {
            let delay = Self.round(tap[0] / 1000 * rate)
            for i in stride(from: delay, to: x.count, by: 1) {
                out[i] += Float(tap[1] * Double(x[i - delay]))
            }
        }
        return out
    }

    /// playMetallic's node graph, sample by sample: comb, flanger, echo, high-pass, treble, chorus, tremolo,
    /// gain, limiter.
    static func chain(_ x: [Float], rate: Double, numbers: Chain) -> [Float] {
        let comb = Self.tapped(x, taps: numbers.comb, rate: rate)

        // Flanger: out = comb + wet x delayed; delayed = delay(comb + feedback x delayed), swept by an LFO.
        let flanger = numbers.flanger
        var loop = [Float](repeating: 0, count: x.count)
        var flanged = [Float](repeating: 0, count: x.count)
        let shortest = Self.loopMinSeconds * rate
        for i in x.indices {
            let sweep = sin(2 * Double.pi * flanger.rateHz * Double(i) / rate)
            let delay = max(shortest, (flanger.delayMs + flanger.depthMs * sweep) / 1000 * rate)
            let delayed = Self.read(loop, at: Double(i) - delay)
            loop[i] = Float(Double(comb[i]) + flanger.feedback * delayed)
            flanged[i] = Float(Double(comb[i]) + flanger.wet * delayed)
        }

        let echo = Self.tapped(flanged, taps: numbers.echo, rate: rate)
        var highpass = Biquad.highpass(numbers.highpass, rate: rate)
        var treble = Biquad.highshelf(numbers.treble, rate: rate)
        var bright = [Float](repeating: 0, count: x.count)
        for i in x.indices {
            bright[i] = Float(treble.run(highpass.run(Double(echo[i]))))
        }

        let chorus = numbers.chorus
        let tremolo = numbers.tremolo
        var out = [Float](repeating: 0, count: x.count)
        for i in x.indices {
            let time = 2 * Double.pi * Double(i) / rate
            var v = chorus.dry * Double(bright[i])
            if chorus.wet != 0 {
                let delay = (chorus.delayMs + chorus.depthMs * sin(chorus.rateHz * time)) / 1000 * rate
                v += chorus.wet * Self.read(bright, at: Double(i) - delay)
            }
            let shake = tremolo.base + tremolo.depth * sin(tremolo.rateHz * time)
            out[i] = Float(v * shake * numbers.gain)
        }
        return Self.limit(out, rate: rate, numbers: numbers.limiter)
    }

    /// DynamicsCompressorNode, approximately: soft knee from threshold to threshold + knee, attack and release
    /// on the gain reduction, and the node's automatic make-up gain ((1 / gain at 0 dBFS)^0.6).
    static func limit(_ x: [Float], rate: Double, numbers: Limiter) -> [Float] {
        func curve(_ db: Double) -> Double {
            let over = db - numbers.thresholdDb
            let knee = numbers.kneeDb
            if over <= 0 { return db }
            if over <= knee { return db + (1 / numbers.ratio - 1) * over * over / (2 * knee) }
            return numbers.thresholdDb + knee / 2 + knee / (2 * numbers.ratio) + (over - knee) / numbers.ratio
        }
        let makeup = pow(10, -curve(0) / 20 * 0.6)
        let attack = exp(-1 / (numbers.attackS * rate))
        let release = exp(-1 / (numbers.releaseS * rate))
        var reduction = 0.0
        return x.map { sample in
            let v = Double(sample)
            let db = v == 0 ? -120 : 20 * log10(abs(v))
            let want = db - curve(db)
            let hold = want > reduction ? attack : release
            reduction = hold * reduction + (1 - hold) * want
            return Float(v * pow(10, -reduction / 20) * makeup)
        }
    }
}
