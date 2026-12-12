import XCTest

@testable import BatvisionSyncCore

/// Same cases as PlayingTest.kt.
final class PlayingTests: XCTestCase {
  private var now = Date(timeIntervalSince1970: 0)

  private func playing() -> Playing { Playing(hold: 1, clock: { [unowned self] in self.now }) }

  func testAnItemThePlayerNeverOpenedIsNotInUse() {
    XCTAssertFalse(playing().inUse("episode-1"))
  }

  func testAnItemOpenedOrReportedOnStaysInUseForTheHoldThenGoes() {
    let p = playing()
    p.touch("episode-1")
    now = Date(timeIntervalSince1970: 0.9)
    XCTAssertTrue(p.inUse("episode-1"))
    // Progress reported: the hold starts again.
    p.touch("episode-1")
    now = Date(timeIntervalSince1970: 1.8)
    XCTAssertTrue(p.inUse("episode-1"))
    now = Date(timeIntervalSince1970: 1.9)
    XCTAssertFalse(p.inUse("episode-1"))
    XCTAssertFalse(p.inUse("episode-2"))
  }
}
