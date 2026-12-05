import Foundation
import UIKit
import WebKit

// window.JarvisNative, the page's way into the app (JarvisBridge.kt). WebKit puts the message handler into
// every frame, including the sandboxed ones Tinker renders model-written HTML in, so the native side drops
// any message that is not from the main frame of the agent's own address.

/// One JarvisNative call as the page posts it: {"m": "copyText", "a": ["text"]}.
struct JarvisBridgeCall: Equatable {
    let method: String
    let args: [String?]

    static func parse(_ raw: Any) -> JarvisBridgeCall? {
        guard let text = raw as? String, !text.isEmpty, text.utf16.count <= 1_000_000,
              let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? JarvisJSON,
              let method = object["m"] as? String
        else { return nil }
        guard let rawArgs = object["a"] else { return JarvisBridgeCall(method: method, args: []) }
        guard let list = rawArgs as? [Any] else { return nil }
        return JarvisBridgeCall(method: method, args: list.map { item in
            (item as? String) ?? (item as? NSNumber)?.stringValue
        })
    }

    func arg(_ index: Int) -> String {
        self.args.indices.contains(index) ? self.args[index] ?? "" : ""
    }
}

@MainActor
final class JarvisBridge: NSObject, WKScriptMessageHandler {
    static let handlerName = "jarvisNative"

    weak var webView: WKWebView?
    private lazy var speech = JarvisSpeech(emit: { [weak self] in self?.emit($0) })
    private lazy var recorder = JarvisRecorder(emit: { [weak self] in self?.emit($0) })
    private var speechUsed = false
    private var recorderUsed = false

    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let webView = message.webView, webView === self.webView else { return }
        let origin = JarvisDoor.shared.origin
        let sender = message.frameInfo.securityOrigin
        let port = sender.port > 0 ? ":\(sender.port)" : ""
        guard JarvisAddress.sameOrigin("\(sender.protocol)://\(sender.host)\(port)", origin),
              JarvisAddress.sameOrigin(webView.url?.absoluteString, origin),
              let call = JarvisBridgeCall.parse(message.body)
        else { return }
        self.dispatch(call)
    }

    /// Answers reach the page as a "jarvis-native" event, the same shape as on Android.
    func emit(_ event: JarvisJSON) {
        guard let webView, JarvisAddress.sameOrigin(webView.url?.absoluteString, JarvisDoor.shared.origin) else { return }
        Task {
            _ = try? await webView.callAsyncJavaScript(
                "window.dispatchEvent(new CustomEvent('jarvis-native', { detail: e }));",
                arguments: ["e": event],
                in: nil,
                contentWorld: .page)
        }
    }

    /// The web view is gone. A reading that is under way goes on.
    func close() {
        JarvisReader.shared.emit = nil
        if self.speechUsed { self.speech.stop() }
        if self.recorderUsed { self.recorder.close() }
    }

    private func dispatch(_ call: JarvisBridgeCall) {
        switch call.method {
        case "speak":
            self.speechUsed = true
            self.speech.speak(
                id: call.arg(0), text: call.arg(1), rate: Double(call.arg(2)) ?? 1, language: call.arg(3))
        case "synth":
            self.speechUsed = true
            self.speech.synth(
                id: call.arg(0), text: call.arg(1), rate: Double(call.arg(2)) ?? 1, language: call.arg(3))
        case "stopSpeaking":
            if self.speechUsed { self.speech.stop() }
        case "voices":
            self.speech.voices()
        case "readQueue":
            JarvisReader.shared.emit = { [weak self] in self?.emit($0) }
            JarvisReader.shared.load(call.arg(0))
        case "readAppend":
            JarvisReader.shared.append(call.arg(0))
        case "readCtl":
            JarvisReader.shared.emit = { [weak self] in self?.emit($0) }
            JarvisReader.shared.ctl(call.arg(0), call.arg(1))
        case "recStart":
            self.recorderUsed = true
            self.recorder.start()
        case "recStop":
            if self.recorderUsed { self.recorder.stop() }
        case "openNative":
            if let screen = JarvisScreen.named(call.arg(0)) { JarvisNavigator.shared.open(.screen(screen)) }
        case "copyText":
            UIPasteboard.general.string = call.arg(0)
        case "share":
            if !call.arg(0).isEmpty { JarvisShare.present([call.arg(0)]) }
        case "vibrate":
            let ms = min(max(Int(Double(call.arg(0)) ?? 0), 1), 2000)
            _ = try? JarvisVerbs.buzz(JarvisBuzz(timings: [0, ms]))
        case "sheet":
            // Android answers with its self-update line; on iOS an update comes from Xcode or TestFlight.
            self.emit(["ev": "update", "line": ""])
        case "notify":
            Task { _ = try? await JarvisVerbs.run("notify", ["title": call.arg(0), "body": call.arg(1)]) }
        case "verb":
            self.verb(id: call.arg(0), name: call.arg(1), argsJSON: call.arg(2))
        default:
            break
        }
    }

    private func verb(id: String, name: String, argsJSON: String) {
        Task {
            var event: JarvisJSON = ["ev": "verb", "id": id, "verb": name]
            do {
                let parsed = try? JSONSerialization.jsonObject(with: Data(argsJSON.utf8)) as? JarvisJSON
                event["result"] = try await JarvisVerbs.run(name, parsed ?? [:])
                event["ok"] = true
            } catch {
                event["ok"] = false
                event["error"] = error.localizedDescription
            }
            self.emit(event)
        }
    }

    /// Runs before the page's own scripts: marks the document as the app and builds window.JarvisNative.
    static func documentStartScript(version: String, versionCode: Int) -> String {
        let quoted = (try? JSONSerialization.data(withJSONObject: version, options: .fragmentsAllowed))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "\"\""
        return """
        (function () {
          try {
            window.__JARVIS_APP__ = { platform: "ios", version: \(quoted), versionCode: \(versionCode) };
            var mark = function () {
              if (document.documentElement) document.documentElement.classList.add("jarvis-app");
            };
            mark();
            document.addEventListener("DOMContentLoaded", mark, { once: true });
            if (window.top !== window || window.JarvisNative) return;
            var send = function (m, a) {
              window.webkit.messageHandlers.\(self.handlerName).postMessage(JSON.stringify({ m: m, a: a }));
            };
            var str = function (v) { return v == null ? "" : String(v); };
            var seq = 0;
            var verb = function (name, args) {
              var id = "v" + (++seq);
              send("verb", [id, name, JSON.stringify(args)]);
              return id;
            };
            var api = {
              isApp: function () { return true; },
              appVersion: function () {
                return JSON.stringify({ versionName: \(quoted), versionCode: \(versionCode) });
              },
              openNative: function (screen) { send("openNative", [str(screen)]); },
              copyText: function (text) { send("copyText", [str(text)]); },
              share: function (text) { send("share", [str(text)]); },
              sheet: function (open) { send("sheet", [open ? "1" : "0"]); },
              speak: function (id, text, rate, lang) { send("speak", [str(id), str(text), str(rate), str(lang)]); },
              stopSpeaking: function () { send("stopSpeaking", []); },
              readQueue: function (json) { send("readQueue", [str(json)]); },
              readAppend: function (json) { send("readAppend", [str(json)]); },
              readCtl: function (cmd, arg) { send("readCtl", [str(cmd), str(arg)]); },
              recStart: function () { send("recStart", []); },
              recStop: function () { send("recStop", []); },
              voices: function () { send("voices", []); },
              synth: function (id, text, rate, lang) { send("synth", [str(id), str(text), str(rate), str(lang)]); },
              buzz: function (pattern) {
                return verb("buzz", pattern && typeof pattern === "object" && !Array.isArray(pattern)
                  ? pattern : { pattern: pattern });
              },
              // The page calls vibrate(ms); the verb form takes a list of timings.
              vibrate: function (timings, amplitudes) {
                if (!Array.isArray(timings)) { send("vibrate", [Number(timings) || 0]); return ""; }
                return verb("buzz", { timings: timings, amplitudes: amplitudes == null ? null : amplitudes });
              },
              say: function (text, voice) { return verb("say", { text: str(text), voice: voice || {} }); },
              play: function (url) { return verb("play", { url: str(url) }); },
              notify: function (title, body, tap) {
                return title && typeof title === "object" ? verb("notify", title)
                  : verb("notify", { title: str(title), body: str(body), tap: str(tap) });
              },
              config: function (set, unset) { return verb("config", { set: set || null, unset: unset || [] }); },
              open: function (target) { return verb("open", { target: str(target) }); },
              keepAwake: function (minutes) { return verb("keepAwake", { minutes: Number(minutes) || 0 }); },
              badge: function (count, titles) {
                return verb("badge", { count: Number(count) || 0, titles: titles || [] });
              },
            };
            Object.defineProperty(window, "JarvisNative",
              { value: Object.freeze(api), configurable: false, writable: false });
            if (!window.isSecureContext) {
              var write = function (text) { api.copyText(text); return Promise.resolve(); };
              if (navigator.clipboard) {
                try { navigator.clipboard.writeText = write; } catch (e) {}
              } else {
                Object.defineProperty(navigator, "clipboard", {
                  configurable: true,
                  value: {
                    writeText: write,
                    readText: function () { return Promise.reject(new Error("clipboard read is not available")); },
                  },
                });
              }
            }
          } catch (e) {}
        })();
        """
    }
}

@MainActor
enum JarvisShare {
    static func present(_ items: [Any]) {
        guard let top = self.topController() else { return }
        let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = top.view
        top.present(sheet, animated: true)
    }

    static func topController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var top = scenes.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed {
            top = next
        }
        return top
    }
}
