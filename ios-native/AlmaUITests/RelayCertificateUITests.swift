import XCTest

final class RelayCertificateUITests: XCTestCase {
    @MainActor
    func testDeepLinkRequiresExplicitTrustAndCanBeCancelled() throws {
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["ALMA_DEV_NO_SAFE_MODE"] = "1"
        app.launch()
        let fingerprint = String(repeating: "0123456789abcdef", count: 4)
        let url = try XCTUnwrap(URL(string: "alma://connect?u=https://192.0.2.7:8443&k=private-test-code&e2e=1&relayCertSha256=\(fingerprint)"))
        app.open(url)
        let alert = app.alerts["Trust this relay certificate?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        let text = alert.staticTexts.allElementsBoundByIndex.map(\.label).joined().filter { !$0.isWhitespace }
        XCTAssertTrue(text.contains("192.0.2.7:8443"))
        XCTAssertTrue(text.contains(fingerprint))
        XCTAssertFalse(text.contains("private-test-code"))
        XCTAssertTrue(alert.buttons["Trust and Connect"].exists)
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
    }
}
