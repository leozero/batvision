import Compression
import Foundation

/// A file inside a book's archive, as the server describes it (D132).
struct PackedFile: Equatable {
  var name: String
  var start: Int64
  var packed: Int64
  var size: Int64
  var deflated: Bool
}

struct BookError: LocalizedError, Equatable {
  let message: String
  var errorDescription: String? { message }
}

/// Takes a book's pages (CBZ) or files (EPUB) out of its archive, like BookFiles.kt. The
/// server says where each one is and what to call it: this knows nothing of zip archives,
/// and never sees their names.
enum BookFiles {
  /// Same limit as the server's.
  private static let maxBytes: Int64 = 128 * 1024 * 1024
  private static let chunk = 64 * 1024

  static func parse(_ files: [[String: Any]]) throws -> [PackedFile] {
    try files.map { o in
      guard let name = JSONValue.string(o, "name"), let start = JSONValue.int64(o, "start"),
        let packed = JSONValue.int64(o, "packed"), let size = JSONValue.int64(o, "size")
      else { throw BookError(message: "a file of the book isn't described") }
      return PackedFile(name: name, start: start, packed: packed, size: size, deflated: JSONValue.bool(o, "deflated"))
    }
  }

  /// `folder` ends up with every file, or isn't there. `check` throws to stop.
  static func unpack(_ archive: URL, _ files: [PackedFile], to folder: URL, check: () throws -> Void = {}) throws {
    let manager = FileManager.default
    let part = folder.deletingLastPathComponent().appendingPathComponent(folder.lastPathComponent + ".part", isDirectory: true)
    try? manager.removeItem(at: part)
    try? manager.removeItem(at: folder)
    try manager.createDirectory(at: part, withIntermediateDirectories: true)
    let source = try FileHandle(forReadingFrom: archive)
    defer { try? source.close() }
    for file in files {
      try check()
      guard file.name.range(of: #"\A[0-9]+(\.[a-z0-9]{1,5})?\z"#, options: .regularExpression) != nil else {
        throw BookError(message: "bad file name in the book: \(file.name)")
      }
      guard (0...maxBytes).contains(file.size), (0...maxBytes).contains(file.packed), file.start >= 0 else {
        throw BookError(message: "\(file.name) is too big")
      }
      try source.seek(toOffset: UInt64(file.start))
      try extract(source, file, to: part.appendingPathComponent(file.name))
    }
    try manager.moveItem(at: part, to: folder)
  }

  private static func extract(_ source: FileHandle, _ file: PackedFile, to url: URL) throws {
    guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
      throw BookError(message: "can't write \(file.name)")
    }
    let output = try FileHandle(forWritingTo: url)
    defer { try? output.close() }
    var written: Int64 = 0
    func write(_ data: Data) throws {
      written += Int64(data.count)
      if written > file.size { throw BookError(message: "\(file.name): not the announced size") }
      try output.write(contentsOf: data)
    }
    // `.zlib` is what zip calls "deflate", without a header.
    let inflater = file.deflated
      ? try OutputFilter(.decompress, using: .zlib) { data in if let data { try write(data) } }
      : nil
    var left = file.packed
    while left > 0 {
      try autoreleasepool {
        guard let data = try source.read(upToCount: Int(min(left, Int64(chunk)))), !data.isEmpty else {
          throw BookError(message: "the book is cut short")
        }
        left -= Int64(data.count)
        if let inflater { try inflater.write(data) } else { try write(data) }
      }
    }
    try inflater?.finalize()
    if written != file.size { throw BookError(message: "\(file.name): not the announced size") }
  }
}
