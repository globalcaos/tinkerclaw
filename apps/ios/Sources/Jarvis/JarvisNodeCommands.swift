import Foundation
import OpenClawKit

/// jarvis.<verb>, jarvis.backup.run and jarvis.backup.status: the same commands the Android app answers.
@MainActor
enum JarvisNodeCommands {
    static let all = JarvisVerbs.names.map { "jarvis.\($0)" } + ["jarvis.backup.run", "jarvis.backup.status"]

    static func handle(_ req: BridgeInvokeRequest) async -> BridgeInvokeResponse {
        do {
            let args = try self.args(req.paramsJSON)
            let name = String(req.command.dropFirst("jarvis.".count))
            let result: JarvisJSON
            switch name {
            case "backup.run":
                let minutes = (args["minutes"] as? NSNumber)?.doubleValue ?? 10
                let started = JarvisPhotoBackup.shared.runNow(minutes: minutes, reason: "agent")
                result = ["started": started].merging(JarvisPhotoBackup.shared.status()) { first, _ in first }
            case "backup.status":
                result = JarvisPhotoBackup.shared.status()
            default:
                result = try await JarvisVerbs.run(name, args)
            }
            let data = try JSONSerialization.data(withJSONObject: result)
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: String(data: data, encoding: .utf8))
        } catch {
            return BridgeInvokeResponse(
                id: req.id,
                ok: false,
                error: OpenClawNodeError(
                    code: .invalidRequest,
                    message: "INVALID_REQUEST: \(error.localizedDescription)"))
        }
    }

    static func args(_ json: String?) throws -> JarvisJSON {
        guard let json, !json.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [:] }
        guard let object = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? JarvisJSON else {
            throw JarvisVerbError("the parameters must be an object")
        }
        return object
    }
}
