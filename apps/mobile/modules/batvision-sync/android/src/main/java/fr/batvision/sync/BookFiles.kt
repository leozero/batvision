package fr.batvision.sync

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream
import org.json.JSONArray

/** A file inside a book's archive, as the server describes it (D132). */
data class PackedFile(val name: String, val start: Long, val packed: Long, val size: Long, val deflated: Boolean)

/**
 * Takes a book's pages (CBZ) or files (EPUB) out of its archive. The server says where each
 * one is and what to call it: this knows nothing of zip archives, and never sees their names.
 */
object BookFiles {
  /** Same limit as the server's. */
  private const val MAX_BYTES = 128L * 1024 * 1024
  private val NAME = Regex("^\\d+(\\.[a-z0-9]{1,5})?$")

  fun parse(files: JSONArray): List<PackedFile> = (0 until files.length()).map { files.getJSONObject(it) }.map {
    PackedFile(it.getString("name"), it.getLong("start"), it.getLong("packed"), it.getLong("size"), it.getBoolean("deflated"))
  }

  /** `folder` ends up with every file, or isn't there. `ensureActive` throws to stop. */
  fun unpack(archive: File, files: List<PackedFile>, folder: File, ensureActive: () -> Unit = {}) {
    val part = File(folder.parentFile, folder.name + ".part")
    part.deleteRecursively()
    folder.deleteRecursively()
    if (!part.mkdirs()) throw IOException("can't create $part")
    RandomAccessFile(archive, "r").use { source ->
      for (file in files) {
        ensureActive()
        if (!NAME.matches(file.name)) throw IOException("bad file name in the book: ${file.name}")
        if (file.size !in 0..MAX_BYTES || file.packed !in 0..MAX_BYTES) throw IOException("${file.name} is too big")
        source.seek(file.start)
        extract(Section(source, file.packed), file, File(part, file.name))
      }
    }
    if (!part.renameTo(folder)) throw IOException("can't rename $part")
  }

  private fun extract(packed: InputStream, file: PackedFile, to: File) {
    val inflater = Inflater(true)
    try {
      val input = if (file.deflated) InflaterInputStream(packed, inflater, 64 * 1024) else packed
      var written = 0L
      to.outputStream().use { output ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
          val n = input.read(buffer)
          if (n < 0) break
          written += n
          if (written > file.size) break
          output.write(buffer, 0, n)
        }
      }
      if (written != file.size) throw IOException("${file.name}: not the announced size")
    } finally {
      inflater.end()
    }
  }

  /** The next `left` bytes of a file. */
  private class Section(private val file: RandomAccessFile, private var left: Long) : InputStream() {
    override fun read(): Int {
      val one = ByteArray(1)
      return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
      if (length == 0) return 0
      if (left <= 0) return -1
      val n = file.read(buffer, offset, minOf(left, length.toLong()).toInt())
      if (n < 0) throw IOException("the book is cut short")
      left -= n
      return n
    }
  }
}
