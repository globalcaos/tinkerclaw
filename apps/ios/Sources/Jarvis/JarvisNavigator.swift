import Foundation
import Observation
import UIKit

/// The page a tap asked for, kept until the web view can show it (a cold start has no address yet). One that
/// waited more than ten minutes is dropped, so an old tap cannot redirect a later, unrelated open.
struct JarvisPendingPage: Equatable {
    static let maxAge: TimeInterval = 600
    private(set) var path: String?
    private var offeredAt = Date.distantPast

    mutating func offer(_ path: String, now: Date = Date()) {
        self.path = path
        self.offeredAt = now
    }

    mutating func take(now: Date = Date()) -> String? {
        defer { self.path = nil }
        let age = now.timeIntervalSince(self.offeredAt)
        return (0...Self.maxAge).contains(age) ? self.path : nil
    }
}

/// What is on screen: the agent's page, or one native screen over it.
@MainActor
@Observable
final class JarvisNavigator {
    static let shared = JarvisNavigator()

    var overlay: JarvisScreen?
    /// Goes up with every tapped page, so a page that is already up hears of it.
    private(set) var offers = 0
    @ObservationIgnored private var pending = JarvisPendingPage()

    func open(_ target: JarvisOpenTarget) {
        let door = JarvisDoor.shared
        switch target.resolved(origins: door.candidates + [door.origin].compactMap(\.self)) {
        case .screen(.tinker):
            self.overlay = nil
        case let .screen(screen):
            self.overlay = screen
        case let .page(path):
            self.overlay = nil
            self.pending.offer(path)
            self.offers += 1
        case let .browser(text):
            if let url = URL(string: text) { UIApplication.shared.open(url) }
        }
    }

    func takePage() -> String? {
        self.pending.take()
    }
}
