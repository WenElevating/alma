import Security
import XCTest
@testable import Alma

final class RelayCertificateTests: XCTestCase {
    private let origin = "https://192.0.2.7:8443/relay"
    private let fingerprint = "a1b258bae4ac0c9decaacd607c2a3c2d0cf4b867016d42b0740e3055aedc912e"
    private var link: String { "alma://connect?u=\(origin)&k=test-key&e2e=1" }

    func testOfficialRelayAddressesAlwaysRequireSystemTrust() throws {
        for host in ["relay.alma.now", "alma-relay.yetoneful.workers.dev"] {
            for authority in [host, host.uppercased(), host + ".", host.uppercased() + ".:8443"] {
                let raw = link.replacingOccurrences(of: origin, with: "https://\(authority)/relay")
                XCTAssertNil(try XCTUnwrap(PairingLink.parse(raw)).relayCertificate)
                XCTAssertNil(PairingLink.parse(raw + "&relayCertSha256=\(fingerprint)"), authority)
            }
        }
        let custom = link.replacingOccurrences(of: origin, with: "https://relay.alma.now.example")
        XCTAssertNotNil(PairingLink.parse(custom + "&relayCertSha256=\(fingerprint)")?.relayCertificate)
    }

    func testInvalidCertificateCannotSilentlyBecomeAnOrdinaryPairing() throws {
        XCTAssertNil(try XCTUnwrap(PairingLink.parse(link)).relayCertificate)
        let pin = "&relayCertSha256=\(fingerprint)"
        let pinned = try XCTUnwrap(PairingLink.parse(link + pin))
        XCTAssertEqual(pinned.relayCertificate?.address, "192.0.2.7:8443")
        XCTAssertEqual(pinned.relayCertificate?.sha256, fingerprint)
        for invalid in [
            link + pin + pin, link + pin + "&e2e=0", link + pin + "&k=other", link + pin + "&u=https://other.example",
            link + "&relayCertSha256", link + "&relayCertSha256=", link + pin + "0", link + String(pin.dropLast()),
            link + "&relayCertSha256=" + fingerprint.uppercased(), link + String(pin.dropLast()) + "g",
            link.replacingOccurrences(of: "https:", with: "http:") + pin,
            link.replacingOccurrences(of: origin, with: "https:///relay") + pin,
            link.replacingOccurrences(of: origin, with: "https://user@relay.example") + pin,
            link.replacingOccurrences(of: origin, with: "https://relay.example:65536") + pin,
            link.replacingOccurrences(of: "e2e=1", with: "e2e=0") + pin,
            link.replacingOccurrences(of: "test-key", with: "") + pin
        ] { XCTAssertNil(PairingLink.parse(invalid), invalid) }
    }

    func testTrustRequiresConsentAndIsForgottenWithThisPairing() throws {
        let raw = link.replacingOccurrences(of: "test-key", with: UUID().uuidString)
        let pinned = try XCTUnwrap(PairingLink.parse(raw + "&relayCertSha256=" + fingerprint))
        let pin = try XCTUnwrap(pinned.relayCertificate)
        XCTAssertThrowsError(try PairingStore.save(pinned))
        let wrong = try XCTUnwrap(RelayCertificate(origin: pinned.target, sha256: String(repeating: "0", count: 64)))
        XCTAssertThrowsError(try PairingStore.save(pinned, confirming: wrong))
        var moved = PairingLink(target: URL(string: "https://192.0.2.8:8443")!, e2e: true, code: pinned.code)
        moved.relayCertificate = pin
        XCTAssertThrowsError(try PairingStore.save(moved, confirming: pin))
        XCTAssertFalse(PairingStore.loadAll().contains { $0.link == pinned })
        let id = try PairingStore.save(pinned, confirming: pin).id
        defer { PairingStore.remove(id) }
        XCTAssertEqual(PairingStore.loadAll().first { $0.id == id }?.link, pinned)
        let rotated = try XCTUnwrap(PairingLink.parse(raw + "&relayCertSha256=" + wrong.sha256))
        XCTAssertThrowsError(try PairingStore.save(rotated, confirming: pin))
        XCTAssertEqual(PairingStore.loadAll().first { $0.id == id }?.link, pinned)
        XCTAssertEqual(try PairingStore.save(rotated, confirming: wrong).id, id)
        XCTAssertEqual(PairingStore.loadAll().first { $0.id == id }?.link, rotated)
        PairingStore.remove(id)
        XCTAssertFalse(PairingStore.loadAll().contains { $0.id == id })
    }

    func testOldLinkCannotRemoveTrustBeforeForgettingTheDevice() throws {
        let raw = link.replacingOccurrences(of: "test-key", with: UUID().uuidString)
        let ordinary = try XCTUnwrap(PairingLink.parse(raw))
        let pinned = try XCTUnwrap(PairingLink.parse(raw + "&relayCertSha256=" + fingerprint))
        let saved = try PairingStore.save(pinned, confirming: pinned.relayCertificate)
        defer { PairingStore.remove(saved.id) }
        XCTAssertThrowsError(try PairingStore.save(ordinary)) { error in
            XCTAssertTrue(error is PairingStore.MissingRelayCertificate)
        }
        XCTAssertEqual(PairingStore.loadAll().first { $0.id == saved.id }?.link, pinned)
        PairingStore.remove(saved.id)
        let fresh = try PairingStore.save(ordinary)
        defer { PairingStore.remove(fresh.id) }
        XCTAssertNil(fresh.link.relayCertificate)
    }

    func testOnlyHTTPSAndWSSOnConfirmedOrigin() throws {
        let pairing = try XCTUnwrap(PairingLink.parse(link + "&relayCertSha256=" + fingerprint))
        let pin = try XCTUnwrap(pairing.relayCertificate)
        XCTAssertTrue(pin.matches(try XCTUnwrap(PairingPresenceProbe.url(for: pairing))))
        XCTAssertTrue(pin.matches(URL(string: "wss://192.0.2.7:8443/relay/c/test")!))
        for other in ["https://192.0.2.7", "https://192.0.2.8:8443", "ws://192.0.2.7:8443", "http://192.0.2.7:8443"] {
            XCTAssertFalse(pin.matches(URL(string: other)!))
            XCTAssertThrowsError(try RelayCertificate.session(configuration: .ephemeral, url: URL(string: other)!, certificate: pin))
        }
    }

    func testPinnedSessionDoesNotForwardTheRoutingToken() throws {
        let url = try XCTUnwrap(URL(string: origin + "/c/test/__alma_presence__"))
        let pin = try XCTUnwrap(RelayCertificate(origin: url, sha256: fingerprint))
        let session = try RelayCertificate.session(configuration: .ephemeral, url: url, certificate: pin)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: url)
        let other = URL(string: "https://elsewhere.example/c/test")!
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 302, httpVersion: nil, headerFields: ["Location": other.absoluteString]))
        let delegate = try XCTUnwrap(session.delegate as? URLSessionTaskDelegate)
        let answered = expectation(description: "refuse redirect")
        delegate.urlSession?(session, task: task, willPerformHTTPRedirection: response, newRequest: URLRequest(url: other)) { next in
            XCTAssertNil(next)
            answered.fulfill()
        }
        wait(for: [answered], timeout: 1)
    }

    func testPinnedLeafStillRequiresCorrectSANTimeAndFingerprint() throws {
        // Self-signed test leaf, IP SAN 192.0.2.7, valid during 2025 only.
        let der = try XCTUnwrap(Data(base64Encoded: """
        MIIBTTCB86ADAgECAgEBMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCTE5Mi4wLjIuNzAeFw0yNTAxMDEw
        MDAwMDBaFw0yNjAxMDEwMDAwMDBaMBQxEjAQBgNVBAMMCTE5Mi4wLjIuNzBZMBMGByqGSM49AgEGCCqG
        SM49AwEHA0IABBkAdiWj3DPA/sOphYk4NEwwCxSbJ3wDicduLnAhFpV8kA3vneNLqqIAEsZq0fJ6o6EZ
        TVA6/+0YHOueYt4t2jujNjA0MA8GA1UdEQQIMAaHBMAAAgcwEwYDVR0lBAwwCgYIKwYBBQUHAwEwDAYD
        VR0TAQH/BAIwADAKBggqhkjOPQQDAgNJADBGAiEAreGLOOG5JNfNN9qPHvMZtfILnnMilsaqy0v2GBjd
        YXACIQDiIUvFkN2n9tJ6rDTk1EUQUDaIBs+eexbmNssOqnYYJg==
        """, options: .ignoreUnknownCharacters))
        let leaf = try XCTUnwrap(SecCertificateCreateWithData(nil, der as CFData))
        func check(_ host: String = "192.0.2.7", port: Int = 8443, time: TimeInterval = 1_750_000_000, hash: String? = nil) throws -> Bool {
            let pin = try XCTUnwrap(RelayCertificate(origin: URL(string: "https://\(host):8443")!, sha256: hash ?? fingerprint))
            var result: SecTrust?
            XCTAssertEqual(SecTrustCreateWithCertificates(leaf, SecPolicyCreateBasicX509(), &result), errSecSuccess)
            let trust = try XCTUnwrap(result)
            XCTAssertEqual(SecTrustSetVerifyDate(trust, Date(timeIntervalSince1970: time) as CFDate), errSecSuccess)
            return pin.accepts(trust, host: host, port: port)
        }
        XCTAssertTrue(try check())
        XCTAssertFalse(try check("192.0.2.8"))
        XCTAssertFalse(try check(port: 443))
        XCTAssertFalse(try check(time: 1_700_000_000))
        XCTAssertFalse(try check(time: 1_800_000_000))
        XCTAssertFalse(try check(hash: String(repeating: "0", count: 64)))
    }
}
