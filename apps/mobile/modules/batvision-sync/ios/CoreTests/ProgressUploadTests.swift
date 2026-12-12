import XCTest

@testable import BatvisionSyncCore

/// Same cases as ProgressUploadTest.kt.
final class ProgressUploadTests: XCTestCase {
  private struct Refused: Error { let status: Int }
  private struct Down: Error {}

  private let refusal: (Error) -> Bool = { error in
    if let e = error as? Refused { return ProgressUpload.refused(status: e.status) }
    return false
  }

  func testRefusedStatuses() {
    XCTAssertTrue(ProgressUpload.refused(status: 400))
    XCTAssertTrue(ProgressUpload.refused(status: 422))
    for status in [200, 401, 403, 408, 429, 500] { XCTAssertFalse(ProgressUpload.refused(status: status)) }
  }

  func testABatchTheServerTakesIsDoneInOneCall() async throws {
    var posts: [[Int]] = []
    var done: [Int] = []
    let dropped = try await ProgressUpload.send(
      [666, 7], post: { posts.append($0) }, done: { done += $0 }, isRefusal: refusal)
    XCTAssertEqual(dropped, [])
    XCTAssertEqual(posts, [[666, 7]])
    XCTAssertEqual(done, [666, 7])
  }

  func testARecordTheServerRefusesIsDroppedTheOthersAreSent() async throws {
    var sent: [Int] = []
    var done: [Int] = []
    let dropped = try await ProgressUpload.send(
      [666, 7],
      post: { batch in
        if batch.contains(666) { throw Refused(status: 422) }
        sent += batch
      },
      done: { done += $0 }, isRefusal: refusal)
    XCTAssertEqual(dropped, [666])
    XCTAssertEqual(sent, [7])
    XCTAssertEqual(done, [666, 7])
  }

  func testTheServerOutOfReachOrFailingKeepsEveryRecord() async {
    for failure in [Down() as Error, Refused(status: 500), Refused(status: 401)] {
      var done: [Int] = []
      do {
        _ = try await ProgressUpload.send(
          [666, 7], post: { _ in throw failure }, done: { done += $0 }, isRefusal: refusal)
        XCTFail("should throw")
      } catch {}
      XCTAssertEqual(done, [])
    }
  }

  func testTheNetworkFailingMidwayKeepsWhatWasntSent() async {
    var done: [Int] = []
    do {
      _ = try await ProgressUpload.send(
        [666, 7],
        post: { batch in
          if batch.count > 1 { throw Refused(status: 400) }
          if batch == [7] { throw Down() }
        },
        done: { done += $0 }, isRefusal: refusal)
      XCTFail("should throw")
    } catch {}
    XCTAssertEqual(done, [666])
  }
}
