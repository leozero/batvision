package fr.batvision.sync

import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ProgressUploadTest {
  private fun record(id: Long) = PendingProgress("movie", id, 1_000, false, 1)

  private val bad = record(666)
  private val good = record(7)
  private val sent = mutableListOf<Long>()
  private val done = mutableListOf<PendingProgress>()

  private fun post(failure: (List<PendingProgress>) -> Exception?) = { batch: List<PendingProgress> ->
    failure(batch)?.let { throw it }
    sent += batch.map { it.id }
    Unit
  }

  @Test
  fun `a batch the server takes is done in one call`() {
    val dropped = ProgressUpload.send(listOf(bad, good), post { null }) { done += it }
    assertEquals(emptyList<PendingProgress>(), dropped)
    assertEquals(listOf(666L, 7L), sent)
    assertEquals(listOf(bad, good), done)
  }

  @Test
  fun `a record the server refuses is dropped, the others are sent`() {
    val refuse = post { batch -> if (bad in batch) HttpError(422, "bad record") else null }
    val dropped = ProgressUpload.send(listOf(bad, good), refuse) { done += it }
    assertEquals(listOf(bad), dropped)
    assertEquals(listOf(7L), sent)
    assertEquals(listOf(bad, good), done)
  }

  @Test
  fun `the server out of reach keeps every record`() {
    val down = post { Unreachable(IOException("down")) }
    assertThrows(Unreachable::class.java) { ProgressUpload.send(listOf(bad, good), down) { done += it } }
    assertEquals(emptyList<PendingProgress>(), done)
  }

  @Test
  fun `a server error or a signed out device keeps every record`() {
    for (status in listOf(500, 401, 429)) {
      assertThrows(HttpError::class.java) {
        ProgressUpload.send(listOf(bad, good), post { HttpError(status, "no") }) { done += it }
      }
    }
    assertEquals(emptyList<PendingProgress>(), done)
  }

  @Test
  fun `the network failing midway keeps what wasn't sent`() {
    val refuse = post { batch -> if (batch.size > 1) HttpError(400, "bad") else if (good in batch) Unreachable(IOException("down")) else null }
    assertThrows(Unreachable::class.java) { ProgressUpload.send(listOf(bad, good), refuse) { done += it } }
    assertEquals(listOf(bad), done)
  }
}
