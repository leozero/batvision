package fr.batvision.sync

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject

const val VIDEO = "video.mp4"
const val PARTIAL = "video.mp4.part"
/** A book, unpacked: what the server says of it, written once its files are all there (D132). */
const val BOOK = "book.json"
/** Its pages or files. */
const val BOOK_CONTENT = "content"
private const val MANIFEST = "batvision.json"
private val KEY = Regex("^(movie|episode|book)-\\d+$")
/** An item being copied into the new folder: renamed to its key once whole (D119). */
private const val MOVING_SUFFIX = ".moving"

data class StoredSubtitle(val file: String, val language: String?, val kind: String)

/** What the offline library shows; images are file names next to the video. */
data class StoredMeta(
  val title: String,
  val episodeTitle: String? = null,
  val seriesId: Long? = null,
  val seasonNumber: Int? = null,
  val episodeNumber: Int? = null,
  val year: Int? = null,
  val overview: String? = null,
  val poster: String? = null,
  val backdrop: String? = null,
  val still: String? = null,
  val durationMs: Long? = null,
  /** A comic's volume; its own title, or an ebook's author, is in `episodeTitle`. */
  val number: Double? = null,
)

data class StoredItem(
  val key: String,
  val kind: String,
  val id: Long,
  val complete: Boolean,
  val variantId: Long?,
  val profile: String,
  val audioLanguage: String?,
  /** Final size (complete) or expected size (partial). */
  val sizeBytes: Long,
  val subtitles: List<StoredSubtitle>,
  val meta: StoredMeta,
  val positionMs: Long,
  val played: Boolean,
  /** Unix seconds of the last local or server position update. */
  val positionAt: Long,
  val downloadedAt: Long?,
  /** The plan's `content_id` of the file this was downloaded from. */
  val contentId: String? = null,
  /** Books: the page or document, and how far in it. `played` says it was read once. */
  val section: Int = 0,
  val sectionProgress: Double = 0.0,
  val rightToLeft: Boolean = false,
) {
  /** The file that says the item is there. */
  val mainFile get() = if (!complete) PARTIAL else if (kind == "book") BOOK else VIDEO
}

/** What's downloaded, in `<folder>/batvision.json`, one sub-folder per item (as on desktop). */
class Library(folder: File, elsewhere: List<File> = emptyList()) {
  @Volatile var folder: File = folder
    private set
  /** Other folders that may hold some of the items: an interrupted move (D119) left them
   * there, and they're found there until the move is over. */
  @Volatile var elsewhere: List<File> = elsewhere
  private val items = LinkedHashMap<String, StoredItem>()
  /** The items are written in a manifest (here, or where a move left it). */
  private var known = false

  init {
    load()
  }

  @Synchronized
  private fun load() {
    items.clear()
    // The manifest goes last in a move, but an interrupted one may have left it in the
    // new folder only (D119).
    val file = (listOf(folder) + elsewhere).map { File(it, MANIFEST) }.firstOrNull { it.exists() }
    known = file != null
    if (file != null) {
      runCatching {
        val array = JSONObject(file.readText()).getJSONArray("items")
        for (i in 0 until array.length()) {
          val item = fromJson(array.getJSONObject(i))
          items[item.key] = item
        }
      }
    }
    // Forget items whose files are gone.
    items.values.removeAll { !File(dir(it.key), it.mainFile).exists() }
  }

  @Synchronized
  private fun save() {
    folder.mkdirs()
    val tmp = File(folder, "$MANIFEST.tmp")
    tmp.writeText(JSONObject().put("items", JSONArray(items.values.map(::toJson))).toString())
    tmp.renameTo(File(folder, MANIFEST))
    known = true
  }

  @Synchronized fun all(): List<StoredItem> = items.values.toList()

  @Synchronized fun get(key: String): StoredItem? = items[key]

  @Synchronized
  fun put(item: StoredItem) {
    items[item.key] = item
    save()
  }

  /** Folder of an item; keys come from the server, so they're checked. While a move is
   * under way the item is wherever it is now: the old folder, or the new one (D119). */
  fun dir(key: String): File {
    require(KEY.matches(key)) { "bad item key: $key" }
    val home = File(folder, key)
    val others = elsewhere
    if (others.isEmpty() || home.exists()) return home
    return others.map { File(it, key) }.firstOrNull { it.exists() } ?: home
  }

  fun ensureDir(key: String) = dir(key).also { it.mkdirs() }

  @Synchronized
  fun remove(key: String) {
    items.remove(key)
    dir(key).deleteRecursively()
    save()
  }

  /** Bytes for each item, as the planner wants them: for a book, those of its file. */
  @Synchronized
  fun records(): Map<String, LocalRecord> = items.values.associate { item ->
    val size = if (item.complete) item.sizeBytes else File(dir(item.key), PARTIAL).let { if (it.exists()) it.length() else 0L }
    item.key to LocalRecord(item.key, item.complete, item.variantId, item.profile, item.audioLanguage, size, item.contentId)
  }

  fun usedBytes() = records().values.sumOf { it.sizeBytes }

  /**
   * Moves every item, then the manifest, to `target` (phone ↔ SD card, D119). Each item is
   * renamed when the volume is the same, otherwise copied to `<key>.moving` and renamed once
   * whole, then deleted where it was: stopped at any point (killed, card full), every item
   * is whole in one of the folders and the move starts again from there. The library lock
   * is only held at the end: the player and the interface go on meanwhile.
   * `ensureActive` throws to stop the move (the sync worker was stopped).
   */
  fun moveTo(target: File, ensureActive: () -> Unit = {}, onProgress: (Long, Long) -> Unit = { _, _ -> }) {
    target.mkdirs()
    val sources = (listOf(folder) + elsewhere).filter { it.absoluteFile != target.absoluteFile }.distinct()
    val moves = sources.flatMap { source ->
      source.listFiles()?.filter { it.isDirectory && KEY.matches(it.name) }.orEmpty()
    }.map { it to treeBytes(it) }
    val total = moves.sumOf { it.second }
    var done = 0L
    onProgress(done, total)
    val moved = mutableSetOf<String>()
    for ((from, bytes) in moves) {
      ensureActive()
      val start = done
      // The same item in two folders (stopped between its copy and its deletion): one is enough.
      if (from.name in moved) from.deleteRecursively()
      else if (from.exists()) {
        moveDir(from, File(target, from.name), { n -> onProgress(start + n, total) }, ensureActive)
        moved += from.name
      }
      done = start + bytes
      onProgress(done, total)
    }
    synchronized(this) {
      folder = target
      elsewhere = emptyList()
      // No manifest anywhere (nothing synced yet): whatever the new folder holds is the library.
      if (known) save() else load()
    }
    for (source in sources) File(source, MANIFEST).delete()
  }

  companion object {
    private fun JSONObject.str(name: String): String? = if (isNull(name) || !has(name)) null else getString(name)
    private fun JSONObject.long(name: String): Long? = if (isNull(name) || !has(name)) null else getLong(name)
    private fun JSONObject.int(name: String): Int? = if (isNull(name) || !has(name)) null else getInt(name)

    fun toJson(i: StoredItem): JSONObject = JSONObject()
      .put("key", i.key).put("kind", i.kind).put("id", i.id).put("complete", i.complete)
      .put("variantId", i.variantId ?: JSONObject.NULL).put("profile", i.profile)
      .put("audioLanguage", i.audioLanguage ?: JSONObject.NULL).put("sizeBytes", i.sizeBytes)
      .put("subtitles", JSONArray(i.subtitles.map {
        JSONObject().put("file", it.file).put("language", it.language ?: JSONObject.NULL).put("kind", it.kind)
      }))
      .put("meta", JSONObject()
        .put("title", i.meta.title)
        .put("episodeTitle", i.meta.episodeTitle ?: JSONObject.NULL)
        .put("seriesId", i.meta.seriesId ?: JSONObject.NULL)
        .put("seasonNumber", i.meta.seasonNumber ?: JSONObject.NULL)
        .put("episodeNumber", i.meta.episodeNumber ?: JSONObject.NULL)
        .put("year", i.meta.year ?: JSONObject.NULL)
        .put("overview", i.meta.overview ?: JSONObject.NULL)
        .put("poster", i.meta.poster ?: JSONObject.NULL)
        .put("backdrop", i.meta.backdrop ?: JSONObject.NULL)
        .put("still", i.meta.still ?: JSONObject.NULL)
        .put("durationMs", i.meta.durationMs ?: JSONObject.NULL)
        .put("number", i.meta.number ?: JSONObject.NULL))
      .put("positionMs", i.positionMs).put("played", i.played).put("positionAt", i.positionAt)
      .put("downloadedAt", i.downloadedAt ?: JSONObject.NULL)
      .put("contentId", i.contentId ?: JSONObject.NULL)
      .put("section", i.section).put("sectionProgress", i.sectionProgress)
      .put("rightToLeft", i.rightToLeft)

    fun fromJson(o: JSONObject): StoredItem {
      val subs = o.optJSONArray("subtitles") ?: JSONArray()
      val m = o.getJSONObject("meta")
      return StoredItem(
        key = o.getString("key"),
        kind = o.getString("kind"),
        id = o.getLong("id"),
        complete = o.getBoolean("complete"),
        variantId = o.long("variantId"),
        profile = o.getString("profile"),
        audioLanguage = o.str("audioLanguage"),
        sizeBytes = o.getLong("sizeBytes"),
        subtitles = (0 until subs.length()).map { subs.getJSONObject(it) }
          .map { StoredSubtitle(it.getString("file"), it.str("language"), it.getString("kind")) },
        meta = StoredMeta(
          title = m.getString("title"),
          episodeTitle = m.str("episodeTitle"),
          seriesId = m.long("seriesId"),
          seasonNumber = m.int("seasonNumber"),
          episodeNumber = m.int("episodeNumber"),
          year = m.int("year"),
          overview = m.str("overview"),
          poster = m.str("poster"),
          backdrop = m.str("backdrop"),
          still = m.str("still"),
          durationMs = m.long("durationMs"),
          number = if (m.isNull("number")) null else m.getDouble("number"),
        ),
        positionMs = o.optLong("positionMs"),
        played = o.optBoolean("played"),
        positionAt = o.optLong("positionAt"),
        downloadedAt = o.long("downloadedAt"),
        contentId = o.str("contentId"),
        section = o.optInt("section"),
        sectionProgress = o.optDouble("sectionProgress", 0.0),
        rightToLeft = o.optBoolean("rightToLeft"),
      )
    }
  }
}

/** Total size of the files under `file`. */
private fun treeBytes(file: File): Long =
  if (file.isDirectory) file.listFiles().orEmpty().sumOf(::treeBytes) else file.length()

/** Copies a folder's files, each synced to the disk, reporting the bytes written so far. */
private fun copyTree(from: File, to: File, written: LongArray, onBytes: (Long) -> Unit, ensureActive: () -> Unit) {
  if (!to.mkdirs() && !to.isDirectory) throw IOException("can't create $to")
  for (file in from.listFiles().orEmpty()) {
    val dst = File(to, file.name)
    if (file.isDirectory) {
      copyTree(file, dst, written, onBytes, ensureActive)
      continue
    }
    FileInputStream(file).use { input ->
      FileOutputStream(dst).use { output ->
        val buffer = ByteArray(256 * 1024)
        while (true) {
          val n = input.read(buffer)
          if (n < 0) break
          output.write(buffer, 0, n)
          written[0] += n
          onBytes(written[0])
          ensureActive()
        }
        // On the card before the folder gets its final name.
        output.fd.sync()
      }
    }
  }
}

/**
 * Moves one item folder to `to`, which ends up whole or not at all. `copy`: skip the rename
 * (tests: two folders of one temporary disk stand for two volumes).
 */
internal fun moveDir(from: File, to: File, onBytes: (Long) -> Unit, ensureActive: () -> Unit = {}, copy: Boolean = false) {
  // Left by an earlier try: the item is still whole where it comes from.
  val part = File(to.parentFile, to.name + MOVING_SUFFIX)
  part.deleteRecursively()
  to.deleteRecursively()
  if (!copy && from.renameTo(to)) return
  copyTree(from, part, LongArray(1), onBytes, ensureActive)
  if (!part.renameTo(to)) throw IOException("can't rename $part")
  from.deleteRecursively()
}
