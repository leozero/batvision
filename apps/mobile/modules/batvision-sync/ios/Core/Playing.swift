import Foundation

/// Downloaded items the player is using (D114): a sync doesn't delete them, so an episode
/// marked watched in its end credits isn't removed while it plays. The player doesn't say
/// when it closes, and a paused one reports nothing: an item counts as used for a while
/// after it was last opened or reported on, and goes at a sync after that.
final class Playing {
  static let holdSeconds: TimeInterval = 3 * 3600

  private let hold: TimeInterval
  private let clock: () -> Date
  private let lock = NSLock()
  private var seen: [String: Date] = [:]

  init(hold: TimeInterval = Playing.holdSeconds, clock: @escaping () -> Date = { Date() }) {
    self.hold = hold
    self.clock = clock
  }

  /// The player opened the item, or reported its position.
  func touch(_ key: String) {
    lock.lock()
    defer { lock.unlock() }
    seen[key] = clock()
  }

  func inUse(_ key: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard let at = seen[key] else { return false }
    if clock().timeIntervalSince(at) < hold { return true }
    seen.removeValue(forKey: key)
    return false
  }
}
