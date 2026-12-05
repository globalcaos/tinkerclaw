import SwiftUI
import UIKit

enum JarvisLook {
    /// The same wood tones as the Tinker page and the Android app.
    static let woodUIColor = UIColor(red: 0x1C / 255, green: 0x14 / 255, blue: 0x0F / 255, alpha: 1)
    static let wood = Color(uiColor: woodUIColor)
    static let card = Color(red: 0x2A / 255, green: 0x1F / 255, blue: 0x17 / 255)
    static let cream = Color(red: 0xF3 / 255, green: 0xE6 / 255, blue: 0xCF / 255)
    static let soft = Color(red: 0xCB / 255, green: 0xBB / 255, blue: 0xA4 / 255)
    static let amber = Color(red: 0xE8 / 255, green: 0xB8 / 255, blue: 0x6D / 255)
}

/// The app's home: the agent's page, with the native screens over it.
struct JarvisHome: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.scenePhase) private var scenePhase
    @State private var door = JarvisDoor.shared
    @State private var navigator = JarvisNavigator.shared
    @State private var web = JarvisWeb(page: .tinker)

    var body: some View {
        ZStack {
            JarvisLook.wood.ignoresSafeArea()
            if self.door.kind == nil {
                JarvisWelcome()
            } else {
                JarvisWebContainer(web: self.web)
                    .opacity(self.web.state == .online ? 1 : 0)
                self.status
            }
        }
        .gatewayTrustPromptAlert()
        .deepLinkAgentPromptAlert()
        .execApprovalPromptDialog()
        .preferredColorScheme(.dark)
        .fullScreenCover(item: self.$navigator.overlay) { screen in
            JarvisOverlay(screen: screen)
        }
        .task {
            // One sound session for the whole app: Voice Wake lets go of the microphone while we speak or record.
            let voiceWake = self.appModel.voiceWake
            var suspended = false
            JarvisAudio.shared.onBusy = { busy in
                if busy {
                    suspended = voiceWake.suspendForExternalAudioCapture()
                } else {
                    voiceWake.resumeAfterExternalAudioCapture(wasSuspended: suspended)
                    suspended = false
                }
            }
            self.web.onPageReady = {
                Task { await JarvisNodeLink.connect(page: self.web.webView, controller: self.gatewayController) }
            }
        }
        .task(id: "\(self.door.generation) \(self.door.kind?.rawValue ?? "")") {
            await self.web.open()
        }
        .task(id: self.retrying) {
            // Offline: try again every 15 seconds while the app is in front.
            while self.retrying, !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if !Task.isCancelled { await self.web.open() }
            }
        }
        .onChange(of: self.navigator.offers) { _, _ in self.web.loadTappedPage() }
        .onChange(of: self.scenePhase) { _, phase in
            guard phase == .active, case .offline = self.web.state else { return }
            Task { await self.web.open() }
        }
    }

    private var retrying: Bool {
        guard self.scenePhase == .active, case .offline = self.web.state else { return false }
        return true
    }

    @ViewBuilder private var status: some View {
        switch self.web.state {
        case .resolving:
            ProgressView().tint(JarvisLook.amber)
        case .online:
            if !self.web.shown { ProgressView().tint(JarvisLook.amber) }
        case .signedOut:
            JarvisCard(title: "Sign in to your agent", detail: "Use the Google account that was invited.") {
                Button("Sign in with Google") { Task { await self.web.signIn() } }
                    .buttonStyle(.borderedProminent)
                    .foregroundStyle(JarvisLook.wood)
                Button("Settings") { self.navigator.overlay = .settings }
            }
        case let .offline(detail):
            JarvisCard(title: "Your agent is not reachable", detail: detail) {
                Button("Try again") { Task { await self.web.open(force: true) } }
                    .buttonStyle(.borderedProminent)
                    .foregroundStyle(JarvisLook.wood)
                if self.door.isDoor {
                    Button("Trip") { self.navigator.overlay = .trip }
                }
                Button("Settings") { self.navigator.overlay = .settings }
            }
        }
    }
}

struct JarvisCard<Actions: View>: View {
    let title: String
    let detail: String
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(self.title).font(.title3.weight(.semibold)).foregroundStyle(JarvisLook.cream)
            Text(self.detail).font(.callout).foregroundStyle(JarvisLook.soft)
            self.actions.tint(JarvisLook.amber).foregroundStyle(JarvisLook.cream)
        }
        .padding(20)
        .frame(maxWidth: 420, alignment: .leading)
        .background(JarvisLook.card, in: RoundedRectangle(cornerRadius: 18))
        .padding(20)
    }
}

/// First start: which agent does this phone belong to?
struct JarvisWelcome: View {
    @State private var pairing = false

    var body: some View {
        JarvisCard(title: "Welcome", detail: "Choose the agent this phone belongs to.") {
            Button("My agent on agent.example.com") { JarvisDoor.shared.useHosted() }
                .buttonStyle(.borderedProminent)
                .foregroundStyle(JarvisLook.wood)
            Button("Pair with a private door…") { self.pairing = true }
        }
        .sheet(isPresented: self.$pairing) {
            NavigationStack { JarvisPairView() }
        }
    }
}

/// Pairing with a phone door: paste the jarvis://pair link. Tapping the link does the same.
struct JarvisPairView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                TextField("jarvis://pair?…", text: self.$link)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                PasteButton(payloadType: String.self) { strings in
                    let text = strings.first ?? ""
                    Task { @MainActor in self.link = text }
                }
                Button("Pair") { self.pair() }.disabled(self.link.isEmpty)
            } footer: {
                Text("The owner of the agent makes this link. The phone needs Tailscale on the same network.")
            }
            if let error { Text(error).foregroundStyle(.red) }
        }
        .navigationTitle("Pair this phone")
        .toolbar { Button("Close") { self.dismiss() } }
    }

    private func pair() {
        do {
            try JarvisDoor.shared.pair(JarvisAddress.parsePairLink(self.link))
            JarvisNavigator.shared.overlay = nil
            self.dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// A native screen over the page.
struct JarvisOverlay: View {
    let screen: JarvisScreen
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        switch self.screen {
        case .trip: JarvisPageScreen(title: "✈ Trip", page: .trip)
        case .terminal: JarvisPageScreen(title: "⌨ Terminal", page: .terminal)
        case .connect: NavigationStack { JarvisPairView() }
        case .settings, .tinker: NavigationStack { JarvisSettings() }
        case .voice: self.closable(VoiceTab())
        case .screen: self.closable(RootCanvas())
        }
    }

    private func closable(_ content: some View) -> some View {
        VStack(spacing: 0) {
            HStack {
                Button("Close") { self.dismiss() }
                Spacer()
            }
            .padding(.horizontal)
            .padding(.vertical, 8)
            .background(JarvisLook.wood)
            content
        }
        .background(JarvisLook.wood)
    }
}

/// The trip page or the terminal: pages of a paired door.
struct JarvisPageScreen: View {
    let title: String
    @Environment(\.dismiss) private var dismiss
    @State private var web: JarvisWeb

    init(title: String, page: JarvisWeb.Page) {
        self.title = title
        self._web = State(initialValue: JarvisWeb(page: page))
    }

    var body: some View {
        NavigationStack {
            ZStack {
                JarvisLook.wood.ignoresSafeArea()
                if JarvisDoor.shared.isDoor {
                    JarvisWebContainer(web: self.web)
                    if case let .offline(detail) = self.web.state, self.web.note?.hasPrefix("Offline copy") != true {
                        JarvisCard(title: "Not reachable", detail: detail) {
                            Button("Try again") { Task { await self.web.open(force: true) } }
                        }
                    }
                } else {
                    JarvisCard(title: self.title, detail: "This page only exists on a private door.") { EmptyView() }
                }
            }
            .navigationTitle(self.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { self.dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("Reload", systemImage: "arrow.clockwise") { Task { await self.web.open(force: true) } }
                }
            }
            .safeAreaInset(edge: .top) {
                if let note = self.web.note {
                    Text(note).font(.caption).foregroundStyle(JarvisLook.amber)
                }
            }
        }
        .task { if JarvisDoor.shared.isDoor { await self.web.open() } }
        .onDisappear { self.web.close() }
    }
}

struct JarvisSettings: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var door = JarvisDoor.shared
    @State private var trail = JarvisTrail.shared
    @State private var backup = JarvisPhotoBackup.shared
    @State private var confirmForget = false

    var body: some View {
        Form {
            Section("Agent") {
                LabeledContent("Address", value: self.door.origin ?? self.door.candidates.first ?? "none")
                LabeledContent("Native link", value: self.appModel.gatewayStatusText)
                NavigationLink("Pair with a private door") { JarvisPairView() }
                Button("Sign out and forget this agent", role: .destructive) { self.confirmForget = true }
            }
            Section {
                Toggle("Location trail", isOn: Binding(
                    get: { self.trail.enabled }, set: { self.trail.setEnabled($0) }))
                Text(self.trail.statusLine).font(.footnote).foregroundStyle(.secondary)
                Toggle("Photo backup", isOn: Binding(
                    get: { self.backup.enabled }, set: { self.backup.setEnabled($0) }))
                Text(self.backup.statusLine).font(.footnote).foregroundStyle(.secondary)
            } header: {
                Text("Background")
            } footer: {
                Text(self.door.isDoor
                    ? "Both are off until you switch them on here. They send your places and photos to the paired door, "
                    + "over Wi-Fi or mobile data. Switching the trail off deletes positions not sent yet."
                    : "Both need a private door, so they do nothing with an agent on agent.example.com.")
            }
            .disabled(!self.door.isDoor)
            Section("More") {
                NavigationLink("Camera, voice, location and link settings") { SettingsTab() }
            }
        }
        .navigationTitle("Settings")
        .toolbar { Button("Close") { self.dismiss() } }
        .confirmationDialog("Forget this agent?", isPresented: self.$confirmForget, titleVisibility: .visible) {
            Button("Sign out and forget", role: .destructive) {
                self.trail.setEnabled(false)
                self.backup.setEnabled(false)
                JarvisNodeLink.disconnect(appModel: self.appModel)
                Task {
                    await self.door.forget()
                    JarvisNavigator.shared.overlay = nil
                }
            }
        }
    }
}
