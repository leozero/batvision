import Foundation

/// Sends offline progress records (D115). The server refuses the whole batch for one
/// record it can't read, and would at every sync, holding every later record back: on a
/// refusal, the records go one by one and those refused on their own are dropped.
enum ProgressUpload {
  /// A 4xx about the records themselves; not 401 (signed out), 403, 408 or 429.
  static func refused(status: Int) -> Bool {
    (400..<500).contains(status) && ![401, 403, 408, 429].contains(status)
  }

  /// Posts `batch`, calling `done` with the records it's done with (sent or dropped).
  /// Returns the dropped ones. An error `isRefusal` doesn't accept is thrown: what isn't
  /// done stays for the next try.
  static func send<Record>(
    _ batch: [Record],
    post: ([Record]) async throws -> Void,
    done: ([Record]) -> Void,
    isRefusal: (Error) -> Bool
  ) async throws -> [Record] {
    do {
      try await post(batch)
      done(batch)
      return []
    } catch {
      if !isRefusal(error) { throw error }
    }
    var dropped: [Record] = []
    for record in batch {
      do {
        try await post([record])
      } catch {
        if !isRefusal(error) { throw error }
        dropped.append(record)
      }
      done([record])
    }
    return dropped
  }
}
