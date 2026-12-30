import Foundation

/// An offline progress record, as `POST /api/progress/batch` takes it.
struct PendingProgress: Codable, Equatable {
  let kind: String
  let id: Int64
  let positionMs: Int64
  let played: Bool
  let at: Int64
  /// Books (D132): the page or document, and how far in it.
  var section: Int? = nil
  var sectionProgress: Double? = nil

  var json: [String: Any] {
    var o: [String: Any] = ["kind": kind, "id": id, "position_ms": positionMs, "played": played, "at": at]
    if let section { o["section"] = section }
    if let sectionProgress { o["section_progress"] = sectionProgress }
    return o
  }

  /// Keeps only the latest record per item; and, for a book, the one that finished it:
  /// opened again since, it would no longer count as read.
  static func merge(_ list: [PendingProgress], _ p: PendingProgress) -> [PendingProgress] {
    list.filter { !($0.kind == p.kind && $0.id == p.id && !(p.kind == "book" && $0.played && !p.played)) } + [p]
  }
}
