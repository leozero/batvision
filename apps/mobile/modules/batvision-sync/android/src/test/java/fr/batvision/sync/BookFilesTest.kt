package fr.batvision.sync

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

/** Taking a book's files out of its archive (D132). */
class BookFilesTest {
  private val root: File = Files.createTempDirectory("bv-book").toFile()
  private val archive = File(root, "book")
  private val folder = File(root, "content")
  private val text = ByteArray(200_000) { (it % 251).toByte() }

  @After fun cleanUp() {
    root.deleteRecursively()
  }

  private fun deflate(bytes: ByteArray): ByteArray {
    val out = ByteArrayOutputStream()
    DeflaterOutputStream(out, Deflater(9, true)).use { it.write(bytes) }
    return out.toByteArray()
  }

  /** `junk` first, as the archive's own headers. */
  private fun write(vararg parts: ByteArray) = archive.writeBytes(ByteArray(7) + parts.fold(ByteArray(0)) { a, b -> a + b })

  @Test
  fun `stored and compressed files come out whole`() {
    val packed = deflate(text)
    write(byteArrayOf(1, 2, 3), packed, byteArrayOf(9))
    val files = BookFiles.parse(
      JSONArray(
        """[{"path":"a/p1.jpg","name":"0.jpg","start":7,"packed":3,"size":3,"deflated":false},
            {"path":"../../x","name":"1.xhtml","start":10,"packed":${packed.size},"size":200000,"deflated":true},
            {"path":"empty","name":"2","start":0,"packed":0,"size":0,"deflated":false}]""",
      ),
    )
    // Left by a run that was stopped.
    folder.mkdirs()
    File(folder, "old").writeText("old")
    BookFiles.unpack(archive, files, folder)
    assertEquals(listOf("0.jpg", "1.xhtml", "2"), folder.list()!!.sorted())
    assertArrayEquals(byteArrayOf(1, 2, 3), File(folder, "0.jpg").readBytes())
    assertArrayEquals(text, File(folder, "1.xhtml").readBytes())
  }

  @Test
  fun `a file that isn't what was announced leaves no book`() {
    val packed = deflate(text)
    write(packed)
    val good = PackedFile("0.jpg", 7, packed.size.toLong(), 200_000, true)
    val bad = listOf(
      good.copy(size = 100),
      good.copy(size = 200_001),
      good.copy(packed = good.packed - 50),
      good.copy(start = 9),
      good.copy(packed = 1_000_000, size = 1_000_000, deflated = false),
      good.copy(name = "../../0.jpg"),
      good.copy(name = ".."),
      good.copy(size = 1L shl 40),
    )
    for (file in bad) {
      assertThrows(file.toString(), IOException::class.java) { BookFiles.unpack(archive, listOf(good.copy(name = "9"), file), folder) }
      assertFalse(folder.exists())
    }
  }
}
