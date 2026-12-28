// First run: camera-first pairing gate. Scan the QR from the Mac's
// Settings → Remote Access, or paste the link. Settings presents it again
// to add another Mac.

import SwiftUI

struct PairingView: View {
    @AppEnvironment private var app
    /// Set when adding a Mac from Settings: the page gets a close button
    /// and hands back once paired.
    var onDone: (() -> Void)?
    @State private var scanning = false
    @State private var scanned: String?
    @State private var pending: PairingLink?
    @State private var pasting = false
    @State private var pasted = ""
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image(AppIconStore.shared.current.displayAssetName)
                .resizable()
                .frame(width: 88, height: 88)
                .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                .padding(.bottom, 28)
            Text(onDone == nil ? "Alma" : "Add a Device")
                .font(.system(size: 34, weight: .bold))
            Text(onDone == nil ? "Your computer's agent, in your pocket." : "Switch between your devices from the title of your chats.")
                .font(.body)
                .foregroundStyle(.secondary)
                .padding(.top, 6)
            Spacer()
            VStack(spacing: 12) {
                Button {
                    scanning = true
                } label: {
                    Label("Scan QR code", systemImage: "qrcode.viewfinder")
                        .font(.body.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                }
                .buttonStyle(.borderedProminent).foregroundStyle(Theme.Palette.primaryForeground)
                .buttonBorderShape(.roundedRectangle(radius: 14))
                Button("Paste a pairing link") { pasting = true }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
            }
            .padding(.horizontal, 24)
            Text("On your computer, open Alma → Settings → Remote Access.")
                .font(.footnote)
                .foregroundStyle(.tertiary)
                .multilineTextAlignment(.center)
                .padding(.top, 18)
                .padding(.bottom, 24)
        }
        .frame(maxWidth: .infinity)
        .overlay(alignment: .topTrailing) {
            if let onDone {
                Button(action: onDone) {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 30, height: 30)
                        .background(Circle().fill(Color.primary.opacity(0.07)))
                }
                .accessibilityLabel("Close")
                .padding(16)
            }
        }
        .background(Theme.Surface.background)
        .fullScreenCover(isPresented: $scanning, onDismiss: {
            // Present the trust alert only after the camera has gone away.
            if let code = scanned { scanned = nil; apply(code) }
        }) {
            QRScannerView(onCode: { code in scanned = code; scanning = false }, onCancel: { scanning = false })
        }
        .alert("Paste pairing link", isPresented: $pasting) {
            TextField("alma://connect?…", text: $pasted)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Connect") { apply(pasted); pasted = "" }
            Button("Cancel", role: .cancel) { pasted = "" }
        }
        .pairingFailure($error)
        .pairingConfirmation($pending) { link, certificate in
            connect(link, confirming: certificate)
        }
    }

    private func apply(_ raw: String) {
        guard let link = PairingLink.parse(raw) else {
            error = String(localized: "That isn't an Alma pairing link.")
            Haptics.notify(.error)
            return
        }
        if link.relayCertificate != nil { pending = link; return }
        connect(link, confirming: nil)
    }

    private func connect(_ link: PairingLink, confirming certificate: RelayCertificate?) {
        do {
            try app.pair(with: link, confirming: certificate)
            Haptics.notify(.success)
            onDone?()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

extension View {
    func pairingFailure(_ reason: Binding<String?>) -> some View {
        let showing = Binding(get: { reason.wrappedValue != nil }, set: { if !$0 { reason.wrappedValue = nil } })
        return alert("Couldn't pair", isPresented: showing, presenting: reason.wrappedValue) { _ in
            Button("OK", role: .cancel) {}
        } message: { Text(verbatim: $0) }
    }

    /// The button uses the exact link presented, even if another deep link
    /// arrives while the user compares the fingerprint with their computer.
    func pairingConfirmation(_ pending: Binding<PairingLink?>, onConfirm: @escaping (PairingLink, RelayCertificate?) -> Void) -> some View {
        let title: LocalizedStringKey = pending.wrappedValue?.relayCertificate == nil ? "Connect Alma to this computer?" : "Trust this relay certificate?"
        let showing = Binding(get: { pending.wrappedValue != nil }, set: { if !$0 { pending.wrappedValue = nil } })
        return alert(title, isPresented: showing, presenting: pending.wrappedValue) { link in
            if let pin = link.relayCertificate {
                Button("Trust and Connect") { onConfirm(link, pin) }
            } else {
                Button("Connect") { onConfirm(link, nil) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { link in
            if let pin = link.relayCertificate {
                let warning = String(localized: "Check this address and SHA-256 fingerprint on your computer. Trust only if both match. This applies only to this encrypted pairing.")
                let lines = stride(from: 0, to: 64, by: 16).map { String(pin.sha256.dropFirst($0).prefix(16)) }
                Text(verbatim: "\(warning)\n\n\(pin.address)\n\n\(lines.joined(separator: "\n"))")
            } else {
                Text(verbatim: "\(link.host)\n\(link.e2e ? String(localized: "End-to-end encrypted.") : String(localized: "Not end-to-end encrypted."))")
            }
        }
    }
}
