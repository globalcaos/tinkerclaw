import Foundation

/// Key-values the app reads instead of numbers baked into the code (JarvisConfig.kt). Two layers, the later
/// one wins: the defaults here, then overrides set with the `config` verb. iOS has no content pack: Apple
/// does not allow an app to download code, so the pack's scripts stay on Android.
@MainActor
enum JarvisConfig {
    static let verbsVersion = 2
    private static let key = "jarvis.config.overrides"
    private static let maxOverrideBytes = 16000

    static let defaults: JarvisJSON = [
        "buzz.long": 450, "buzz.short": 150, "buzz.gap": 120,
        "reader.leadSilenceMs": 0,
        "notify.importance": "default",
        "trail.periodMs": 600_000,
    ]

    static var overrides: JarvisJSON {
        guard let data = UserDefaults.standard.data(forKey: key) else { return [:] }
        return (try? JSONSerialization.jsonObject(with: data) as? JarvisJSON) ?? [:]
    }

    static var values: JarvisJSON {
        self.defaults.merging(self.overrides) { _, new in new }
    }

    /// A number from the merged values, kept inside the range.
    static func number(_ key: String, in range: ClosedRange<Double>) -> Double {
        let value = (self.values[key] as? NSNumber)?.doubleValue
            ?? (self.defaults[key] as? NSNumber)?.doubleValue ?? range.lowerBound
        return min(max(value, range.lowerBound), range.upperBound)
    }

    static func string(_ key: String) -> String? {
        self.values[key] as? String
    }

    /// {set?: {key: value|null}, unset?: [key]}; answers the merged values and the overrides.
    static func run(_ args: JarvisJSON) throws -> JarvisJSON {
        var next = self.overrides
        if let set = args["set"], !(set is NSNull) {
            guard let set = set as? JarvisJSON else { throw JarvisVerbError("config: set must be an object") }
            for (name, value) in set {
                guard name.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", options: .regularExpression) != nil else {
                    throw JarvisVerbError("config: bad key \(name.prefix(70))")
                }
                next[name] = value is NSNull ? nil : value
            }
        }
        for name in args["unset"] as? [String] ?? [] {
            next[name] = nil
        }
        let data = try JSONSerialization.data(withJSONObject: next)
        guard data.count <= self.maxOverrideBytes else { throw JarvisVerbError("config: too many overrides") }
        UserDefaults.standard.set(data, forKey: self.key)
        return ["values": self.values, "overrides": self.overrides, "verbs": self.verbsVersion]
    }
}

/// Bad input to a phone verb; the callers turn it into their own error shape.
struct JarvisVerbError: LocalizedError, Equatable {
    let message: String
    init(_ message: String) {
        self.message = message
    }

    var errorDescription: String? {
        self.message
    }
}
