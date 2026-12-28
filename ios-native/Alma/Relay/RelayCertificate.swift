import CryptoKit
import Foundation
import Security

/// A single leaf certificate for one encrypted pairing. It never enters the
/// system's trust store and is never used for the LAN side of a tunnel.
struct RelayCertificate: Equatable, Sendable {
    let host: String
    let port: Int
    let sha256: String

    init?(origin: URL, sha256: String) {
        guard origin.scheme?.lowercased() == "https",
              origin.user == nil, origin.password == nil, origin.query == nil, origin.fragment == nil,
              let host = origin.host, !host.isEmpty, !host.contains("%"),
              (1...65535).contains(origin.port ?? 443),
              sha256.utf8.count == 64,
              sha256.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        let normalizedHost = Self.normalized(host)
        // Both official relay addresses always use system trust, on every port.
        let dnsName = normalizedHost.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard dnsName != "relay.alma.now", dnsName != "alma-relay.yetoneful.workers.dev" else { return nil }
        self.host = normalizedHost
        port = origin.port ?? 443
        self.sha256 = sha256
    }

    // URL and URLProtectionSpace may disagree about brackets around IPv6.
    private static func normalized(_ host: String) -> String {
        let value = host.lowercased()
        return value.hasPrefix("[") && value.hasSuffix("]") ? String(value.dropFirst().dropLast()) : value
    }

    var address: String { host.contains(":") ? "[\(host)]:\(port)" : "\(host):\(port)" }

    func matches(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "wss",
              url.user == nil, url.password == nil, let name = url.host else { return false }
        return Self.normalized(name) == host && (url.port ?? 443) == port
    }

    func accepts(_ trust: SecTrust, host name: String, port: Int) -> Bool {
        guard Self.normalized(name) == host, port == self.port,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first else { return false }
        let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
        // Change only this challenge's anchor. Apple's server SSL policy
        // still validates the leaf's SAN, lifetime and permitted usage.
        let policy = SecPolicyCreateSSL(true, host as CFString)
        guard digest.map({ String(format: "%02x", $0) }).joined() == sha256,
              SecTrustSetPolicies(trust, policy) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess else { return false }
        return SecTrustEvaluateWithError(trust, nil)
    }

    static func session(configuration: URLSessionConfiguration, url: URL, certificate: RelayCertificate?) throws -> URLSession {
        guard let certificate else { return URLSession(configuration: configuration) }
        guard certificate.matches(url) else { throw URLError(.secureConnectionFailed) }
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration, delegate: PinnedRelayDelegate(certificate), delegateQueue: nil)
    }
}

private final class PinnedRelayDelegate: NSObject, URLSessionTaskDelegate {
    private let certificate: RelayCertificate
    init(_ certificate: RelayCertificate) { self.certificate = certificate }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = space.serverTrust, certificate.accepts(trust, host: space.host, port: space.port) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    // Never forward a relay routing token through a redirect.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
