import AuthenticationServices
import Foundation
import UIKit
import WebKit

/// Google sign-in for the hosted agent. Google refuses to sign people in inside an app's own web view, so the
/// sign-in runs in the system's browser sheet. The site then hands the finished session back to this app on the
/// tinkerclaw:// address, which that sheet delivers to this app only.
@MainActor
final class JarvisSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = JarvisSignIn()
    nonisolated static let callbackScheme = "tinkerclaw"
    nonisolated static let cookiePrefix = "_oauth2_proxy"

    private var session: ASWebAuthenticationSession?

    nonisolated static func startURL(origin: String) -> URL? {
        var parts = URLComponents(string: origin)
        parts?.path = "/oauth2/start"
        parts?.queryItems = [URLQueryItem(name: "rd", value: "\(origin)/welcome/app")]
        return parts?.url
    }

    /// tinkerclaw://signed-in?s=<base64url of [["name", "value"], ...]>; only the sign-in's own cookies count.
    nonisolated static func cookies(from callback: URL, origin: String) -> [HTTPCookie] {
        guard callback.scheme == self.callbackScheme, callback.host == "signed-in",
              let host = JarvisAddress.host(of: origin),
              let raw = URLComponents(url: callback, resolvingAgainstBaseURL: false)?
              .queryItems?.first(where: { $0.name == "s" })?.value
        else { return [] }
        var base64 = raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64),
              let pairs = try? JSONDecoder().decode([[String]].self, from: data)
        else { return [] }
        return pairs.compactMap { pair in
            guard pair.count == 2, pair[0].hasPrefix(self.cookiePrefix), !pair[1].isEmpty else { return nil }
            return HTTPCookie(properties: [
                .name: pair[0],
                .value: pair[1],
                .domain: host,
                .path: "/",
                .secure: "TRUE",
                .expires: Date().addingTimeInterval(7 * 86400),
                HTTPCookiePropertyKey("HttpOnly"): "TRUE",
            ])
        }
    }

    /// True when the phone now has a session; false when the person closed the sheet.
    func run(origin: String) async throws -> Bool {
        guard let url = Self.startURL(origin: origin) else { return false }
        let callback: URL? = try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: Self.callbackScheme) { url, error in
                if let error, (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume(returning: url)
                }
            }
            session.presentationContextProvider = self
            self.session = session
            // When start() answers false the completion is not called.
            if !session.start() {
                continuation.resume(throwing: JarvisPairError(message: "The sign-in sheet did not open."))
            }
        }
        self.session = nil
        guard let callback else { return false }
        let cookies = Self.cookies(from: callback, origin: origin)
        guard !cookies.isEmpty else { throw JarvisPairError(message: "The site did not hand the sign-in back.") }
        for cookie in cookies {
            await WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie)
        }
        return true
    }

    func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
        JarvisShare.topController()?.view.window ?? ASPresentationAnchor()
    }
}
