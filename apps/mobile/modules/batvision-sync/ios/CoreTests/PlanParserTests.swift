import XCTest

@testable import BatvisionSyncCore

final class PlanParserTests: XCTestCase {
  private func item(_ kind: String) -> [String: Any] {
    ["kind": kind, "id": 3, "profile": "max", "status": "ready"]
  }

  func testAKnownKindIsRead() {
    XCTAssertEqual(PlanParser.entry(item("episode"))?.key, "episode-3")
    XCTAssertEqual(PlanParser.entry(item("movie"))?.key, "movie-3")
    XCTAssertEqual(PlanParser.entry(item("book").merging(["number": 2.5]) { a, _ in a })?.number, 2.5)
  }

  /// A newer server may list other kinds: their key would stop the app at `Library.dir`.
  func testAKindThisVersionDoesntKnowIsSkipped() {
    XCTAssertNil(PlanParser.entry(item("trailer")))
  }
}
