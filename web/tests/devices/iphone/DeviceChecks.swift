import XCTest

/// Real touches in the simulated iPhone's Safari; started by ../iphone.spec.ts.
final class DeviceChecks: XCTestCase {
  private let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
  private var page: XCUIElementQuery { safari.webViews }
  private var slider: XCUIElement { page.sliders["Playback progress"] }

  override func setUp() {
    continueAfterFailure = false
    safari.activate()
  }

  func testTimeline() {
    signIn()
    openPage()
    wait(for: slider)
    for part in [0.7, 0.25] {
      let track = safari.frame.width
      let y = slider.frame.midY
      let finger = track * part
      point(slider.frame.midX, y).press(forDuration: 0.1, thenDragTo: point(finger, y))
      sleep(2)
      XCTAssertEqual(slider.frame.midX, finger, accuracy: 12)
    }
  }

  func testTapOutside() {
    signIn()
    openPage()
    let menu = page.otherElements["User menu"].firstMatch
    // Its panel is short, so the page stays visible around it.
    let person = page.buttons.matching(NSPredicate(format: "label CONTAINS 'catalog-admin@besedy.test'")).firstMatch
    let link = page.links["Bookmarks"].firstMatch
    let panel = page.otherElements.matching(NSPredicate(format: "label ENDSWITH 'web dialog'")).firstMatch
    for opener in [menu, person] {
      wait(for: person)
      // Where the panel leaves the page visible, so the tap could reach a link.
      let outside = point(link.frame.midX, link.frame.midY)
      opener.tap()
      wait(for: panel)
      sleep(1)
      XCTAssertGreaterThan(panel.frame.minY, outside.screenPoint.y)
      outside.tap()
      XCTAssertTrue(panel.waitForNonExistence(timeout: 5), "the tap did not close the panel")
      sleep(1)
      XCTAssertTrue(person.exists, "the tap opened what lies behind the panel")
    }
  }

  /// iOS ignores a volume set by a page, so only `muted` silences the audio. The
  /// page says what it is; see openServerShowingMute in ../iphone.spec.ts.
  func testMute() {
    signIn()
    openPage()
    let play = page.buttons["Play"]
    wait(for: play)
    play.tap()
    wait(for: page.staticTexts["audio.muted is false"])
    page.buttons["Mute"].tap()
    wait(for: page.staticTexts["audio.muted is true"])
    page.buttons["Unmute"].tap()
    wait(for: page.staticTexts["audio.muted is false"])
  }

  /// The page stays open and visible, so only the player itself can notice.
  func testMediaProcessLoss() {
    signIn()
    openPage()
    wait(for: slider)
    sleep(3)
    XCTAssertEqual(seconds(), 300, accuracy: 1)
    XCUIDevice.shared.press(.home)
    sleep(2)
    safari.activate()
    wait(for: slider)
    endMediaProcess()
    sleep(4)
    XCTAssertEqual(seconds(), 300, accuracy: 1)
    page.buttons["Play"].tap()
    sleep(4)
    XCTAssertEqual(seconds(), 304, accuracy: 3)

    // While it plays, WebKit resumes by itself.
    let before = seconds()
    endMediaProcess()
    sleep(8)
    XCTAssertEqual(seconds() - before, 6, accuracy: 4)
  }

  func testDownload() {
    signIn()
    openPage()
    let download = page.buttons["Download for offline listening"]
    wait(for: download)
    download.tap()
    let done = page.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Downloaded'")).firstMatch
    XCTAssertTrue(done.waitForExistence(timeout: 60), "the download did not finish")
    // The app then stores its offline pages, out of sight.
    sleep(8)
  }

  func testPlay() {
    openPage()
    let play = page.buttons["Play"]
    wait(for: play)
    play.tap()
    sleep(3)
    let before = seconds()
    sleep(4)
    XCTAssertEqual(seconds() - before, 4, accuracy: 2)
  }

  /// Any account of the test data may listen; only some may manage access.
  private func signIn() {
    open("SIGN_IN_URL")
    let button = page.buttons["Sign in with Mock OAuth"]
    // An earlier check may have left the phone signed in.
    guard button.waitForExistence(timeout: 8) else { return }
    button.tap()
    let account = page.buttons["Catalog admin"]
    wait(for: account)
    account.tap()
    wait(for: page.otherElements["User menu"].firstMatch)
  }

  private func open(_ name: String) {
    let address = ProcessInfo.processInfo.environment[name]!
    XCUIDevice.shared.system.open(URL(string: address)!)
  }

  private func endMediaProcess() {
    let address = ProcessInfo.processInfo.environment["KILL_URL"]!
    let answered = expectation(description: "the media process ended")
    URLSession.shared.dataTask(with: URL(string: address)!) { _, response, _ in
      XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
      answered.fulfill()
    }.resume()
    wait(for: [answered], timeout: 10)
  }

  private func openPage() { open("PAGE_URL") }

  private func wait(for element: XCUIElement) {
    XCTAssertTrue(element.waitForExistence(timeout: 20), "\(element) is missing")
  }

  private func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
    safari.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
  }

  private func seconds() -> Double { Double(slider.value as! String)! }
}
