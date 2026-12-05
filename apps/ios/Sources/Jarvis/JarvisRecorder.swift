import AVFoundation
import Foundation
import OSLog

private let recorderLog = Logger(subsystem: "ai.openclaw.ios", category: "JarvisRecorder")

/// The Tinker record button, recorded by the app (JarvisRecorder.kt): the door is plain http, where a web view has
/// no microphone, so the page asks the app instead. The finished file goes back in base64 pieces ({ev:"rec-chunk"})
/// and the page sends it exactly as a browser recording. Recording goes on with the screen locked.
@MainActor
final class JarvisRecorder {
    /// Same cap as the page (voice-recorder.ts RECORDING_MAX_BYTES): fits the gateway's 25 MB frame.
    nonisolated static let maxBytes = 17 * 1024 * 1024
    /// An .m4a gets its index when it is closed, about 4 bytes for each 43 ms of sound: room for a full recording's.
    nonisolated static let indexBytes = 640 * 1024
    /// Raw bytes per piece. A multiple of 3, so the pieces' base64 joins without padding in between.
    nonisolated static let chunkBytes = 192 * 1024
    /// iOS cannot record Ogg/Opus; the page names this one .m4a.
    nonisolated static let mime = "audio/mp4"

    private let emit: @MainActor (JarvisJSON) -> Void
    private var recorder: AVAudioRecorder?
    private var asking = false
    private var ticker: Task<Void, Never>?
    private var interrupted = false
    private var observer: (any NSObjectProtocol)?

    init(emit: @escaping @MainActor (JarvisJSON) -> Void) {
        self.emit = emit
    }

    // MARK: - Rules

    nonisolated static func isFull(_ bytes: Int) -> Bool {
        bytes >= self.maxBytes - self.indexBytes
    }

    nonisolated static func chunks(of count: Int) -> [Range<Int>] {
        stride(from: 0, to: count, by: self.chunkBytes).map { $0..<min(count, $0 + self.chunkBytes) }
    }

    /// 24 kbit/s is clear for speech and keeps an hour near 11 MB, as in the browser.
    nonisolated static var settings: [String: Any] {
        [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 24000.0,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 24000,
        ]
    }

    // MARK: - Commands

    func start() {
        guard self.recorder == nil, !self.asking else { return }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            self.begin()
        case .undetermined:
            // Allowed now: record at once, he has already pressed the button.
            self.asking = true
            Task {
                let allowed = await AVAudioApplication.requestRecordPermission()
                guard self.asking else { return } // stopped while the question was on screen
                self.asking = false
                if allowed {
                    self.begin()
                } else {
                    self.refused()
                }
            }
        default:
            self.refused()
        }
    }

    func stop() {
        if self.asking {
            self.asking = false
            self.fail("The recording was empty.")
            return
        }
        self.finish(capped: false)
    }

    /// The web view is gone: stop without sending anything.
    func close() {
        self.asking = false
        guard let recorder = self.recorder else { return }
        self.letGo()
        recorder.stop()
        recorder.deleteRecording()
        JarvisAudio.shared.release(.recorder)
        JarvisReader.shared.unhold(.recorder, resume: true)
    }

    // MARK: - Recording

    private func begin() {
        // What the phone is reading aloud would be in the recording.
        JarvisReader.shared.hold(.recorder)
        do {
            try JarvisAudio.shared.take(.recorder)
            // A name of its own: the one before may still be on its way to the page.
            let name = "tinker-recording-\(UUID().uuidString).m4a"
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
            let recorder = try AVAudioRecorder(url: url, settings: Self.settings)
            guard recorder.record() else { throw JarvisVerbError("iOS refused to record") }
            self.recorder = recorder
        } catch {
            recorderLog.warning("recorder start failed: \(error.localizedDescription, privacy: .public)")
            JarvisAudio.shared.release(.recorder)
            JarvisReader.shared.unhold(.recorder, resume: true)
            self.fail("The microphone could not start: \(error.localizedDescription)")
            return
        }
        self.interrupted = false
        self.observer = JarvisInterruption.observe { [weak self] change in self?.interruption(change) }
        self.emit(["ev": "rec", "state": "started"])
        self.ticker = Task { [weak self] in
            while true {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { return }
                self.tick()
            }
        }
    }

    private func tick() {
        guard let recorder = self.recorder else { return }
        let bytes = Self.size(of: recorder.url)
        self.emit(["ev": "rec", "state": "tick", "bytes": bytes])
        if Self.isFull(bytes) {
            self.finish(capped: true)
        } else if !recorder.isRecording, !self.interrupted {
            // iOS ended it by itself (a full disk, a lost microphone): hand over what there is.
            self.finish(capped: false)
        }
    }

    /// A call takes the microphone and iOS stops the recording; afterwards it goes on in the same file.
    private func interruption(_ change: JarvisInterruption) {
        guard let recorder = self.recorder else { return }
        switch change {
        case .began:
            self.interrupted = true
        case .ended:
            self.interrupted = false
            do {
                try JarvisAudio.shared.take(.recorder)
                if !recorder.record() { self.finish(capped: false) }
            } catch {
                self.finish(capped: false)
            }
        }
    }

    private func finish(capped: Bool) {
        guard let recorder = self.recorder else { return }
        self.letGo()
        let durationMs = Int(recorder.currentTime * 1000) // 0 once it is stopped
        let url = recorder.url
        recorder.stop()
        JarvisAudio.shared.release(.recorder)
        JarvisReader.shared.unhold(.recorder, resume: true)
        Task { await self.send(url, durationMs: durationMs, capped: capped) }
    }

    private func letGo() {
        self.recorder = nil
        self.ticker?.cancel()
        self.ticker = nil
        if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
        self.observer = nil
    }

    private func send(_ url: URL, durationMs: Int, capped: Bool) async {
        defer { try? FileManager.default.removeItem(at: url) }
        let data: Data
        do {
            data = try Data(contentsOf: url, options: .mappedIfSafe)
        } catch {
            recorderLog.warning("recorder read failed: \(error.localizedDescription, privacy: .public)")
            self.fail("The recording could not be read: \(error.localizedDescription)")
            return
        }
        let pieces = Self.chunks(of: data.count)
        if pieces.isEmpty || durationMs <= 0 { // a file with no sound in it still has a header
            self.fail("The recording was empty.")
            return
        }
        for (seq, piece) in pieces.enumerated() {
            self.emit([
                "ev": "rec-chunk",
                "seq": seq,
                "total": pieces.count,
                "b64": data.subdata(in: piece).base64EncodedString(),
                "mime": Self.mime,
                "bytes": data.count,
                "durationMs": durationMs,
                "capped": capped,
            ])
            await Task.yield() // a long recording is ninety pieces: the screen stays alive between them
        }
    }

    private func refused() {
        self.fail("Allow the microphone for this app in the phone's Settings, then press record again.")
    }

    private func fail(_ message: String) {
        self.emit(["ev": "rec", "state": "error", "message": message])
    }

    private static func size(of url: URL) -> Int {
        // Asked of the file system each time: a URL keeps the size it answered first.
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attributes?[.size] as? NSNumber)?.intValue ?? 0
    }
}
