package fr.batvision.sync

import java.util.concurrent.ConcurrentHashMap

/**
 * Downloaded items the player is using (D114): a sync doesn't delete them, so an episode
 * marked watched in its end credits isn't removed while it plays. The player doesn't say
 * when it closes, and a paused one reports nothing: an item counts as used for a while
 * after it was last opened or reported on, and goes at a sync after that.
 */
class Playing(private val holdMs: Long = HOLD_MS, private val clock: () -> Long = System::currentTimeMillis) {
  private val seen = ConcurrentHashMap<String, Long>()

  /** The player opened the item, or reported its position. */
  fun touch(key: String) {
    seen[key] = clock()
  }

  fun inUse(key: String): Boolean {
    val at = seen[key] ?: return false
    if (clock() - at < holdMs) return true
    seen.remove(key, at)
    return false
  }

  companion object {
    const val HOLD_MS = 3 * 3_600_000L
  }
}
