package fr.batvision.sync

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayingTest {
  private var now = 0L
  private val playing = Playing(holdMs = 1_000, clock = { now })

  @Test
  fun `an item the player never opened is not in use`() {
    assertFalse(playing.inUse("episode-1"))
  }

  @Test
  fun `an item opened or reported on stays in use for the hold, then goes`() {
    playing.touch("episode-1")
    now = 900
    assertTrue(playing.inUse("episode-1"))
    // Progress reported: the hold starts again.
    playing.touch("episode-1")
    now = 1_800
    assertTrue(playing.inUse("episode-1"))
    now = 1_900
    assertFalse(playing.inUse("episode-1"))
    assertFalse(playing.inUse("episode-2"))
  }
}
