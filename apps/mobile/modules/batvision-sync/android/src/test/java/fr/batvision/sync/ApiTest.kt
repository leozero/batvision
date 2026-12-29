package fr.batvision.sync

import java.io.IOException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test

class ApiTest {
  @Test
  fun `a connection lost while reading is the server out of reach`() {
    val cause = IOException("unexpected end of stream")
    val e = assertThrows(Unreachable::class.java) { reading<Int> { throw cause } }
    assertSame(cause, e.cause)
    assertEquals(3, reading { 3 })
  }

  @Test
  fun `other errors while reading stay what they are`() {
    assertThrows(IllegalStateException::class.java) { reading<Int> { error("not the network") } }
  }

  @Test
  fun `a plan item of a kind this version doesn't know is skipped`() {
    fun item(kind: String) = JSONObject().put("kind", kind).put("id", 3).put("profile", "max").put("status", "ready")
    assertNull(Api.parseEntry(item("trailer")))
    assertEquals("episode-3", Api.parseEntry(item("episode"))?.key)
    assertEquals(2.5, Api.parseEntry(item("book").put("number", 2.5))?.number)
  }
}
