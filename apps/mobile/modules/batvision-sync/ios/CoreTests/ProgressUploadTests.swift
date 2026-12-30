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

  func testOnlyTheLatestRecordWaitsAndTheOneThatFinishedABook() {
    func page(_ section: Int, _ finished: Bool, _ at: Int64) -> PendingProgress {
      PendingProgress(kind: "book", id: 1, positionMs: 0, played: finished, at: at, section: section, sectionProgress: 0.5)
    }
    func film(_ played: Bool) -> PendingProgress { PendingProgress(kind: "movie", id: 7, positionMs: 1, played: played, at: 1) }
    let read = [page(3, false, 1), page(4, false, 2), page(9, true, 3), page(0, false, 4), page(1, false, 5)]
    let list = read.reduce([film(false)], PendingProgress.merge)
    XCTAssertEqual(list, [film(false), page(9, true, 3), page(1, false, 5)])
    XCTAssertEqual(PendingProgress.merge(list, page(9, true, 6)), [film(false), page(9, true, 6)])
    XCTAssertEqual(PendingProgress.merge([film(true)], film(false)), [film(false)])
    XCTAssertEqual(page(4, false, 2).json["section"] as? Int, 4)
    XCTAssertNil(film(true).json["section"])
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
