import XCTest

@testable import BatvisionSyncCore

/// Same cases as BookFilesTest.kt.
final class BookFilesTests: XCTestCase {
  private var root: URL!
  private var archive: URL { root.appendingPathComponent("book") }
  private var folder: URL { root.appendingPathComponent("content") }
  private let text = Data((0..<200_000).map { UInt8($0 % 251) })

  override func setUpWithError() throws {
    root = FileManager.default.temporaryDirectory.appendingPathComponent("batvision-book-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

  private func deflate(_ data: Data) throws -> Data { try (data as NSData).compressed(using: .zlib) as Data }

  /// Something first, as the archive's own headers.
  private func write(_ parts: Data...) throws {
    try parts.reduce(Data(count: 7), +).write(to: archive)
  }

  func testStoredAndCompressedFilesComeOutWhole() throws {
    let packed = try deflate(text)
    try write(Data([1, 2, 3]), packed, Data([9]))
    let files = try BookFiles.parse([
      ["path": "a/p1.jpg", "name": "0.jpg", "start": 7, "packed": 3, "size": 3, "deflated": false],
      ["path": "../../x", "name": "1.xhtml", "start": 10, "packed": packed.count, "size": 200_000, "deflated": true],
      ["path": "empty", "name": "2", "start": 0, "packed": 0, "size": 0, "deflated": false],
    ])
    // Left by a run that was stopped.
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("old".utf8).write(to: folder.appendingPathComponent("old"))
    try BookFiles.unpack(archive, files, to: folder)
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted(), ["0.jpg", "1.xhtml", "2"])
    XCTAssertEqual(try Data(contentsOf: folder.appendingPathComponent("0.jpg")), Data([1, 2, 3]))
    XCTAssertEqual(try Data(contentsOf: folder.appendingPathComponent("1.xhtml")), text)
  }

  func testAFileThatIsntWhatWasAnnouncedLeavesNoBook() throws {
    let packed = try deflate(text)
    try write(packed)
    let good = PackedFile(name: "0.jpg", start: 7, packed: Int64(packed.count), size: 200_000, deflated: true)
    var first = good
    first.name = "9"
    let changes: [(inout PackedFile) -> Void] = [
      { $0.size = 100 },
      { $0.size = 200_001 },
      { $0.packed -= 50 },
      { $0.start = 9 },
      { $0.packed = 1_000_000; $0.size = 1_000_000; $0.deflated = false },
      { $0.name = "../../0.jpg" },
      { $0.name = ".." },
      { $0.name = "0.jpg\n" },
      { $0.size = 1 << 40 },
    ]
    for (i, change) in changes.enumerated() {
      var bad = good
      change(&bad)
      XCTAssertThrowsError(try BookFiles.unpack(archive, [first, bad], to: folder), "case \(i)")
      XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
    }
  }

  func testStopsWhenAsked() throws {
    struct Stop: Error {}
    try write(Data([1]))
    let file = PackedFile(name: "0", start: 7, packed: 1, size: 1, deflated: false)
    XCTAssertThrowsError(try BookFiles.unpack(archive, [file], to: folder) { throw Stop() })
  }
}
