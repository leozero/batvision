package fr.batvision.sync

import java.io.File
import java.nio.file.Files
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Moving the downloads between the phone and the SD card (D119). */
class LibraryTest {
  private val root: File = Files.createTempDirectory("bv-library").toFile()
  private val a = File(root, "a").apply { mkdirs() }
  private val b = File(root, "b")

  @After fun cleanUp() {
    root.deleteRecursively()
  }

  private fun video(dir: File, id: Int, bytes: Int = 8) {
    File(dir, "movie-$id").mkdirs()
    File(dir, "movie-$id/$VIDEO").writeBytes(ByteArray(bytes))
    File(dir, "movie-$id/poster.jpg").writeText("p")
  }

  private fun manifest(dir: File, vararg ids: Int) {
    dir.mkdirs()
    val items = ids.map { id ->
      Library.toJson(
        StoredItem(
          "movie-$id", "movie", id.toLong(), true, 10, "max", null, 8, emptyList(), StoredMeta("M$id"),
          0, false, 0, 1,
        ),
      )
    }
    File(dir, "batvision.json").writeText(JSONObject().put("items", JSONArray(items)).toString())
  }

  private fun keys(library: Library) = library.all().map { it.key }.sorted()

  @Test
  fun `a book is there once unpacked, with its position`() {
    val book = StoredItem(
      "book-3", "book", 3, true, null, "max", null, 8, emptyList(), StoredMeta("Akira", number = 2.5),
      0, true, 5, 1, "3-9", section = 12, sectionProgress = 0.25, rightToLeft = true,
    )
    val library = Library(a)
    library.ensureDir("book-3")
    library.put(book)
    assertEquals("no file: forgotten", emptyList<String>(), keys(Library(a)))
    File(a, "book-3/$BOOK").writeText("{}")
    File(a, "book-3/$BOOK_CONTENT").mkdirs()
    File(a, "book-3/$BOOK_CONTENT/0.jpg").writeText("p")
    library.put(book)
    assertEquals(book, Library(a).get("book-3"))
    library.moveTo(b)
    assertTrue(File(b, "book-3/$BOOK_CONTENT/0.jpg").exists())
    assertEquals(book, Library(b).get("book-3"))
  }

  @Test
  fun `moves every item, then the manifest, and reports the bytes`() {
    video(a, 1)
    video(a, 2)
    manifest(a, 1, 2)
    val library = Library(a)
    var last = 0L to 0L
    library.moveTo(b) { done, total -> last = done to total }
    assertEquals(b, library.folder)
    assertEquals(listOf("movie-1", "movie-2"), keys(library))
    assertTrue(File(b, "movie-2/$VIDEO").exists())
    assertTrue(File(b, "batvision.json").exists())
    assertFalse(File(a, "movie-1").exists())
    assertFalse(File(a, "batvision.json").exists())
    assertEquals(18L to 18L, last)
  }

  @Test
  fun `copies to another volume under a temporary name, renamed once whole`() {
    video(a, 1, 300_000)
    b.mkdirs()
    var seen = 0L
    moveDir(File(a, "movie-1"), File(b, "movie-1"), { seen = it }, copy = true)
    assertEquals(300_000L, File(b, "movie-1/$VIDEO").length())
    assertFalse(File(b, "movie-1.moving").exists())
    assertFalse(File(a, "movie-1").exists())
    assertEquals(300_001L, seen)
  }

  @Test
  fun `finds every item after an interrupted move, and finishes it`() {
    // Killed halfway: movie-1 moved, movie-2 half copied, movie-3 copied but not deleted
    // yet. The manifest is still on the phone.
    video(b, 1)
    video(a, 2)
    File(b, "movie-2.moving").mkdirs()
    File(b, "movie-2.moving/$VIDEO").writeBytes(ByteArray(3))
    video(a, 3)
    video(b, 3)
    manifest(a, 1, 2, 3)

    val library = Library(a, listOf(b))
    assertEquals(listOf("movie-1", "movie-2", "movie-3"), keys(library))
    assertEquals(File(b, "movie-1"), library.dir("movie-1"))
    assertEquals(File(a, "movie-2"), library.dir("movie-2"))

    library.moveTo(b)
    assertEquals(listOf("movie-1", "movie-2", "movie-3"), keys(library))
    for (id in 1..3) assertTrue(File(b, "movie-$id/$VIDEO").exists())
    assertFalse(File(b, "movie-2.moving").exists())
    assertFalse(File(a, "movie-3").exists())
    assertFalse(File(a, "batvision.json").exists())
  }

  @Test
  fun `finds the manifest in the new folder when the move stopped just after it`() {
    video(b, 1)
    manifest(b, 1)
    val library = Library(a, listOf(b))
    assertEquals(listOf("movie-1"), keys(library))
    library.moveTo(b)
    assertEquals(listOf("movie-1"), keys(library))
    assertTrue(File(b, "batvision.json").exists())
  }

  @Test
  fun `a stopped move leaves every item whole somewhere`() {
    video(a, 1)
    video(a, 2)
    manifest(a, 1, 2)
    val library = Library(a)
    var moves = 0
    runCatching { library.moveTo(b, ensureActive = { if (++moves > 1) error("stopped") }) }
    // The manifest didn't move: a new start reads it, and finds both items.
    assertEquals(listOf("movie-1", "movie-2"), keys(Library(a, listOf(b))))
  }
}
