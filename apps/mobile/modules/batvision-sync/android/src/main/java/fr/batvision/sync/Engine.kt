package fr.batvision.sync

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Environment
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

private const val TAG = "batvision.sync"
private val IMAGE_SIZE = mapOf("poster" to "w342", "backdrop" to "w1280", "still" to "w500")
/** Free space a download leaves on the phone. */
private const val DISK_RESERVE_BYTES = 1_000_000_000L

/** The first byte of a 206 answer (`Content-Range: bytes 100-199/200`). */
internal fun rangeStart(contentRange: String?): Long? =
  contentRange?.let { Regex("^bytes (\\d+)-").find(it) }?.groupValues?.get(1)?.toLongOrNull()

/** What a sync run leaves to do later, for the scheduler. */
data class Outcome(val waitingForWifi: Boolean, val waitingForCharging: Boolean, val serverBusy: Boolean)

/** The download in progress, for the state and the notification. */
data class Current(val key: String, val title: String, val received: Long, val total: Long?)

/**
 * Keeps the download folder in line with the server's expected set, like the desktop
 * engine (apps/desktop/src/main/engine.ts), plus Android's network rules (D68, D69).
 * One instance per process, shared by the sync worker and the module.
 */
class Engine private constructor(private val context: Context) {
  val store = Store(context)
  // An interrupted move (D119): its items are found in the folder it went to.
  var library = Library(folderFor(currentStorage()), listOfNotNull(pendingStorage()?.let(::folderFor)))
    private set
  /** Bytes moved and to move, while the downloads move to another storage (D119). */
  @Volatile private var moving: Pair<Long, Long>? = null
  private val mutex = Mutex()
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  // Written by the sync and by `cancel`, on different threads: together, under `planLock`.
  private val planLock = Any()
  @Volatile private var plan: List<PlanEntry> = emptyList()
  @Volatile private var decision: Decision? = null
  private var quota: Long? = null
  private var online = true
  private var syncing = false
  private var lastSyncAt: Long? = null
  private var lastError: String? = null
  private val waits: MutableMap<String, Wait> = ConcurrentHashMap()
  private val failed: MutableMap<String, String> = ConcurrentHashMap()
  @Volatile var current: Current? = null
    private set
  @Volatile private var cancelDownload = false
  /** An item was dropped: the running sync stops downloading and fetches the plan again. */
  @Volatile private var replan = false
  /** Items dropped by hand: a download of one stops at its next check (D74). */
  private val cancelled = java.util.Collections.synchronizedSet(mutableSetOf<String>())
  private var flushJob: Job? = null
  /** Downloaded items the player uses: not deleted by a sync meanwhile (D114). */
  private val playing = Playing()
  private val listeners = mutableSetOf<(Map<String, Any?>) -> Unit>()
  private var lastEmit = 0L

  // ---- Session --------------------------------------------------------------------------

  val signedIn get() = store.server != null && store.token != null

  private fun api() = Api(store.server ?: throw IllegalStateException("no server"), store.token ?: throw IllegalStateException("signed out"))

  /** Signed out (or the token was revoked): stop and forget the plan; files stay. */
  fun reset() {
    cancelDownload = true
    store.clearSession()
    synchronized(planLock) {
      plan = emptyList()
      decision = null
    }
    failed.clear()
    waits.clear()
    emit()
  }

  // ---- Storage ----------------------------------------------------------------------------

  private fun prefs() = context.getSharedPreferences("batvision.sync", Context.MODE_PRIVATE)

  /** Where the manifest is: the library is there until a move to the other storage is over. */
  private fun currentStorage() = prefs().getString("storageCurrent", "internal")!!

  /** Where a move under way, or interrupted, takes the downloads (D119). */
  private fun pendingStorage() = prefs().getString("storageMoveTo", null)

  /** The SD card's app folder, when a removable card is mounted. */
  fun sdRoot(): File? = context.getExternalFilesDirs(null).drop(1).firstOrNull { dir ->
    dir != null && Environment.getExternalStorageState(dir) == Environment.MEDIA_MOUNTED && Environment.isExternalStorageRemovable(dir)
  }

  private fun folderFor(storage: String): File =
    if (storage == "sd") File(sdRoot() ?: context.filesDir, "downloads") else File(context.filesDir, "downloads")

  /**
   * The server says where files go: move them when it changes (and the card is there).
   * Called within a sync, before its downloads: no transfer to stop first. Item by item,
   * on an IO thread, resumed by the next sync when interrupted (D119).
   */
  private suspend fun followStorage(setting: String) {
    val target = if (setting == "sd" && sdRoot() == null) "internal" else setting
    val to = folderFor(target)
    if (target == currentStorage() && library.folder == to && pendingStorage() == null) return
    // Written before the first file moves: a kill from here on finds the items in both folders.
    prefs().edit().putString("storageMoveTo", target).commit()
    library.elsewhere = (listOf(to) + library.elsewhere).distinct().filter { it.absoluteFile != library.folder.absoluteFile }
    try {
      withContext(Dispatchers.IO) {
        val job = coroutineContext
        library.moveTo(to, { job.ensureActive() }) { done, total ->
          moving = done to total
          emit(force = false)
        }
      }
      prefs().edit().putString("storageCurrent", target).remove("storageMoveTo").commit()
    } finally {
      moving = null
      emit()
    }
  }

  // ---- Conditions -------------------------------------------------------------------------

  fun conditions(): Conditions {
    val cm = context.getSystemService(ConnectivityManager::class.java)
    val caps = cm.activeNetwork?.let(cm::getNetworkCapabilities)
    val connected = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    val metered = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true
    val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    val status = battery?.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
    val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
    return Conditions(connected, metered, charging)
  }

  private fun rules(): Rules {
    val s = store.settings
    return Rules(
      MobileData.parse(s.optString("mobile_data", "off")),
      if (s.has("mobile_cap_bytes") && !s.isNull("mobile_cap_bytes")) s.getLong("mobile_cap_bytes") else null,
      s.optBoolean("charging_only", false),
    )
  }

  private fun month() = NetworkRules.month(System.currentTimeMillis())

  // ---- Sync -------------------------------------------------------------------------------

  /** One full run: progress, plan, deletions, requests, then downloads while allowed. */
  suspend fun sync(onDownload: suspend (Current?) -> Unit = {}): Outcome = mutex.withLock {
    if (!signedIn) return Outcome(false, false, false)
    syncing = true
    cancelDownload = false
    emit()
    try {
      val api = api()
      try {
        flushProgress(api)
      } catch (e: HttpError) {
        // Records the server fails on stay for the next sync; the downloads go on (D115).
        if (e.status == 401) throw e
        Log.w(TAG, "offline progress not sent", e)
      }
      do {
        replan = false
        val plan = api.plan(store.av1)
        online = true
        // Each sync gives failed downloads another try: a dropped connection or a full
        // disk doesn't last, and nothing else would retry them before a restart.
        failed.clear()
        store.settings = plan.settings
        quota = if (plan.settings.isNull("quota_bytes")) null else plan.settings.getLong("quota_bytes")
        followStorage(plan.settings.optString("storage", "internal"))
        apply(api, plan)
        refreshPositions(api)
        lastSyncAt = System.currentTimeMillis()
        lastError = null
        syncing = false
        emit()
        downloadAll(api, onDownload)
        // An item dropped meanwhile (D74) can take others with it (a season): ask again.
      } while (replan && !store.paused && !cancelDownload)
    } catch (e: CancellationException) {
      // The worker was stopped: not an error, and the caller must see it.
      throw e
    } catch (e: Unreachable) {
      online = false
      lastError = null
    } catch (e: HttpError) {
      if (e.status == 401) reset() else lastError = e.message
      Log.w(TAG, "sync failed", e)
    } catch (e: Exception) {
      lastError = e.message
      Log.e(TAG, "sync failed", e)
    } finally {
      syncing = false
      current = null
      onDownload(null)
      emit()
    }
    Outcome(
      waitingForWifi = waits.values.any { it == Wait.WIFI || it == Wait.MOBILE_CAP },
      waitingForCharging = waits.values.any { it == Wait.CHARGING },
      serverBusy = this.plan.any { it.status == "queued" || it.status == "encoding" },
    )
  }

  private fun setPlan(items: List<PlanEntry>): Decision = synchronized(planLock) {
    plan = items
    Planner.decide(items, library.records(), quota).also { decision = it }
  }

  private fun apply(api: Api, plan: Plan) {
    val decision = setPlan(plan.items)
    // Being watched (D114): deleted at a sync after the player lets go of it.
    for (key in decision.remove) if (!playing.inUse(key)) library.remove(key)
    for (action in decision.actions) {
      try {
        when (action) {
          is Action.Request -> api.request(action.kind, action.id)
          is Action.Confirm -> api.confirm(action.variantId)
          is Action.ConfirmBook -> api.confirmBook(action.id, action.contentId)
          is Action.Download -> {}
        }
      } catch (e: HttpError) {
        // 409: no longer expected, or the file can't be read. The next plan says so.
        Log.w(TAG, "${action.key}: ${e.message}")
      }
    }
    // Requests change statuses: show them now rather than at the next sync.
    if (decision.actions.none { it is Action.Request }) return
    setPlan(api.plan(store.av1).items)
  }

  /** Watched elsewhere since: bring the server's positions to the local copies. */
  private fun refreshPositions(api: Api) {
    for (item in library.all().filter { it.complete }) {
      try {
        refreshPosition(api, item.key)
      } catch (e: HttpError) {
        // Gone from the server: the plan drops it.
      }
    }
  }

  private fun refreshPosition(api: Api, key: String) {
    fun waiting(item: StoredItem) = store.pendingProgress().any { it.kind == item.kind && it.id == item.id }
    val item = library.get(key)?.takeIf { !waiting(it) } ?: return
    val d = api.detail(item.kind, item.id)
    // Watched or read here while the server answered: that's the latest.
    if (waiting(item) || library.get(key) != item) return
    library.put(
      if (item.kind == "book") item.copy(
        section = d.optInt("section"), sectionProgress = d.optDouble("section_progress", 0.0),
        played = d.optBoolean("read"), rightToLeft = d.optBoolean("right_to_left"), positionAt = now(),
      ) else item.copy(positionMs = d.optLong("position_ms"), played = d.optBoolean("played"), positionAt = now()),
    )
  }

  private suspend fun downloadAll(api: Api, onDownload: suspend (Current?) -> Unit) {
    waits.clear()
    // The decision is read again each time: `cancel` changes it while this runs.
    while (true) {
      currentCoroutineContext().ensureActive()
      if (store.paused || cancelDownload || replan) return
      val action = Planner.nextDownload(decision?.actions.orEmpty()) { key ->
        library.get(key)?.complete == true || key in failed || key in waits || key in cancelled
      } ?: return
      val wait = NetworkRules.check(action.entry.profile, rules(), conditions(), store.mobileBytes(month()))
      if (wait != null) {
        waits[action.key] = wait
        emit()
        continue
      }
      try {
        download(api, action.entry, onDownload)
      } catch (e: CancellationException) {
        // The worker was stopped: end here rather than mark every item failed.
        throw e
      } catch (e: Unreachable) {
        throw e
      } catch (e: HttpError) {
        // Signed URL expired or variant gone: the next plan has fresh URLs.
        if (e.status == 404) return
        failed[action.key] = e.message ?: "download failed"
      } catch (e: StopDownload) {
        // Without a wait (paused, dropped), the check at the top of the loop decides.
        e.wait?.let { waits[action.key] = it }
      } catch (e: Exception) {
        failed[action.key] = e.message ?: "download failed"
        Log.e(TAG, "download ${action.key} failed", e)
      } finally {
        current = null
        emit()
      }
    }
  }

  /** Stops a download midway: paused, cancelled, or the network no longer allows it. */
  private class StopDownload(val wait: Wait?) : Exception()

  private suspend fun download(api: Api, entry: PlanEntry, onDownload: suspend (Current?) -> Unit) {
    val key = entry.key
    val dir = library.ensureDir(key)
    val partial = File(dir, PARTIAL)
    val total = entry.sizeBytes
    val stored = library.get(key) ?: StoredItem(
      key = key, kind = entry.kind, id = entry.id, complete = false, variantId = entry.variantId,
      profile = entry.profile, audioLanguage = entry.audioLanguage, sizeBytes = total ?: 0,
      subtitles = emptyList(), meta = metaFromPlan(entry), positionMs = 0, played = false, positionAt = 0, downloadedAt = null,
      contentId = entry.contentId,
    )
    library.put(stored)

    var offset = if (partial.exists()) partial.length() else 0L
    // Longer than the file it should become: not a beginning of it.
    if (total != null && offset > total) {
      partial.delete()
      offset = 0
    }
    current = Current(key, displayTitle(entry), offset, total)
    onDownload(current)
    emit()

    // Asked before the file: a book that can't be kept says so before it's downloaded.
    val book = if (entry.kind == "book") api.offlineBook(entry.id) else null
    if (book != null && book.getString("content_id") != entry.contentId) {
      throw IOException("the book was replaced on the server: the next sync has the new one")
    }

    // The phone keeps room for itself (photos, system updates): no download fills it up.
    if (total != null) {
      // A book is unpacked next to its file, which then goes.
      val needed = total - offset + (if (book != null) total else 0) + DISK_RESERVE_BYTES
      if (dir.usableSpace in 1 until needed) {
        throw IOException("Not enough free space (${(needed + 999_999_999) / 1_000_000_000} GB needed)")
      }
    }

    if (total == null || offset < total) {
      api.open(entry.url!!, offset).use { response ->
        // The server ignored the range: start over.
        if (offset > 0 && response.code != 206) offset = 0
        // A range that doesn't start where the partial file ends would leave a hole or a
        // repeat in the middle of the video: that partial file can't be trusted.
        if (response.code == 206 && rangeStart(response.header("Content-Range")) != offset) {
          partial.delete()
          throw IOException("the server answered another byte range: starting over")
        }
        val body = response.body ?: throw HttpError(response.code, "empty body")
        FileOutputStream(partial, offset > 0).use { out ->
          val input = body.byteStream()
          val buffer = ByteArray(256 * 1024)
          var received = offset
          var lastCheck = System.currentTimeMillis()
          var meteredBytes = 0L
          while (true) {
            val n = try {
              input.read(buffer)
            } catch (e: IOException) {
              // The connection dropped mid-file (Wi-Fi gone): not a failure of the item.
              // On a network the rules refuse, wait for Wi-Fi; else the server is out of reach.
              val now = conditions()
              if (now.metered) store.addMobileBytes(month(), meteredBytes)
              val wait = NetworkRules.check(entry.profile, rules(), now, store.mobileBytes(month()))
              if (wait != null && wait != Wait.OFFLINE) throw StopDownload(wait)
              throw Unreachable(e)
            }
            if (n < 0) break
            out.write(buffer, 0, n)
            received += n
            meteredBytes += n
            val t = System.currentTimeMillis()
            if (t - lastCheck >= 1000) {
              lastCheck = t
              val now = conditions()
              if (now.metered) store.addMobileBytes(month(), meteredBytes)
              meteredBytes = 0
              currentCoroutineContext().ensureActive()
              if (store.paused || cancelDownload || replan || key in cancelled) throw StopDownload(null)
              NetworkRules.check(entry.profile, rules(), now, store.mobileBytes(month()))?.let { throw StopDownload(it) }
              current = Current(key, displayTitle(entry), received, total)
              onDownload(current)
              emit(force = false)
            }
          }
          if (conditions().metered) store.addMobileBytes(month(), meteredBytes)
        }
      }
    }

    if (book != null) return finishBook(api, entry, stored, book, dir)

    // Subtitles are small: always downloaded whole.
    val subtitles = entry.subtitles.mapIndexed { i, sub ->
      val file = "sub-$i.vtt"
      val bytes = api.bytes(sub.url) ?: throw HttpError(404, "subtitle gone")
      File(dir, file).writeBytes(bytes)
      StoredSubtitle(file, sub.language, sub.kind)
    }

    val detail = runCatching { api.detail(entry.kind, entry.id) }.getOrNull()
    val meta = detail?.let { fetchMeta(api, entry, it, dir) } ?: stored.meta

    checkSize(partial, total)
    val video = File(dir, VIDEO)
    if (!partial.renameTo(video)) throw IOException("could not move the download into place")
    library.put(
      stored.copy(
        complete = true, sizeBytes = video.length(), subtitles = subtitles, meta = meta,
        positionMs = detail?.optLong("position_ms") ?: 0, played = detail?.optBoolean("played") ?: false,
        positionAt = now(), downloadedAt = now(),
      ),
    )
    failed.remove(key)
    entry.variantId?.let { runCatching { api.confirm(it) } }
  }

  /** Only a file of the announced size is whole: a shorter one (a connection that ended
   * cleanly too early) resumes, a longer one starts over. */
  private fun checkSize(partial: File, total: Long?) {
    val received = partial.length()
    if (total != null && received != total) {
      if (received > total) partial.delete()
      throw IOException("downloaded $received bytes of $total")
    }
  }

  /** Unpacks a downloaded book (D132): stopped at any point, it starts again from its file. */
  private suspend fun finishBook(api: Api, entry: PlanEntry, stored: StoredItem, book: JSONObject, dir: File) {
    val partial = File(dir, PARTIAL)
    checkSize(partial, entry.sizeBytes)
    val cover = entry.posterPath?.let { api.bytes(it) }?.let { bytes ->
      "poster.jpg".also { File(dir, it).writeBytes(bytes) }
    }
    val job = currentCoroutineContext()
    BookFiles.unpack(partial, BookFiles.parse(book.getJSONArray("files")), File(dir, BOOK_CONTENT)) {
      job.ensureActive()
      if (entry.key in cancelled) throw StopDownload(null)
    }
    File(dir, BOOK).writeText(book.toString())
    val open = book.getJSONObject("open")
    library.put(
      stored.copy(
        // The size of its file, as the server counts it, not that of what was in it.
        complete = true, sizeBytes = partial.length(), meta = stored.meta.copy(poster = cover),
        section = open.optInt("section"), sectionProgress = open.optDouble("section_progress", 0.0),
        played = open.getJSONObject("book").optBoolean("read"), rightToLeft = open.optBoolean("right_to_left"),
        positionAt = now(), downloadedAt = now(),
      ),
    )
    partial.delete()
    failed.remove(entry.key)
    runCatching { api.confirmBook(entry.id, stored.contentId.orEmpty()) }
  }

  private fun displayTitle(entry: PlanEntry) =
    if (entry.kind == "episode" && entry.seasonNumber != null && entry.episodeNumber != null)
      "${entry.title} · S%02dE%02d".format(entry.seasonNumber, entry.episodeNumber)
    else if (entry.number != null) "${entry.title} · ${volume(entry.number)}"
    else entry.title

  /** 2, 2.5… */
  private fun volume(number: Double) = if (number % 1.0 == 0.0) number.toLong().toString() else number.toString()

  private fun metaFromPlan(entry: PlanEntry) = StoredMeta(
    title = entry.title, episodeTitle = entry.episodeTitle, seriesId = entry.seriesId,
    seasonNumber = entry.seasonNumber, episodeNumber = entry.episodeNumber, durationMs = entry.durationMs,
    number = entry.number,
  )

  private fun fetchMeta(api: Api, entry: PlanEntry, d: JSONObject, dir: File): StoredMeta {
    fun str(name: String) = if (d.has(name) && !d.isNull(name)) d.getString(name) else null
    fun image(path: String?, name: String): String? {
      if (path == null) return null
      val bytes = api.bytes("/api/images/${IMAGE_SIZE[name]}$path") ?: return null
      val file = name + path.substring(path.lastIndexOf('.').coerceAtLeast(0))
      File(dir, file).writeBytes(bytes)
      return file
    }
    val episode = entry.kind == "episode"
    val runtime = if (d.has("runtime_minutes") && !d.isNull("runtime_minutes")) d.getLong("runtime_minutes") * 60_000 else null
    return StoredMeta(
      title = (if (episode) str("series_title") else str("title")) ?: entry.title,
      episodeTitle = if (episode) str("title") else null,
      seriesId = if (d.has("series_id") && !d.isNull("series_id")) d.getLong("series_id") else entry.seriesId,
      seasonNumber = if (d.has("season_number") && !d.isNull("season_number")) d.getInt("season_number") else entry.seasonNumber,
      episodeNumber = if (d.has("episode_number") && !d.isNull("episode_number")) d.getInt("episode_number") else entry.episodeNumber,
      year = if (d.has("year") && !d.isNull("year")) d.getInt("year") else null,
      overview = str("overview"),
      poster = image(if (episode) str("series_poster_path") else str("poster_path"), "poster"),
      backdrop = image(if (episode) str("series_backdrop_path") else str("backdrop_path"), "backdrop"),
      still = if (episode) image(str("still_path"), "still") else null,
      durationMs = entry.durationMs ?: (if (d.has("duration_ms") && !d.isNull("duration_ms")) d.getLong("duration_ms") else runtime),
    )
  }

  // ---- Controls ---------------------------------------------------------------------------

  /**
   * Drops an item, downloaded or not (D74). The server forgets what asks for it first,
   * so the next plan doesn't bring it back; a download in progress stops within a second
   * and the files go. Throws when the server can't be reached.
   */
  suspend fun cancel(kind: String, id: Long) {
    api().cancel(kind, id)
    val key = itemKey(kind, id)
    cancelled += key
    // A running sync stops its download and asks for the plan again, instead of
    // going on with what was queued before (the rest of a dropped season).
    replan = true
    // Wait for a download of it to let go of the partial file.
    while (current?.key == key) delay(100)
    library.remove(key)
    failed.remove(key)
    waits.remove(key)
    setPlan(plan.filter { it.key != key })
    cancelled -= key
    emit()
  }

  fun setPaused(paused: Boolean) {
    store.paused = paused
    if (paused) cancelDownload = true
    emit()
  }

  // ---- Offline progress -------------------------------------------------------------------

  fun reportProgress(kind: String, id: Long, positionMs: Long, played: Boolean) {
    library.get(itemKey(kind, id))?.let {
      if (it.complete) playing.touch(it.key)
      library.put(it.copy(positionMs = positionMs, played = it.played || played, positionAt = now()))
    }
    store.addProgress(PendingProgress(kind, id, positionMs, played, now()))
    Log.i(TAG, "progress $kind $id at ${positionMs / 1000} s kept until sent")
    flushSoon()
  }

  /** Where the reader is in a downloaded book (D132); `finished`: its last page was reached. */
  fun reportBook(id: Long, section: Int, sectionProgress: Double, finished: Boolean) {
    library.get(itemKey("book", id))?.let {
      if (it.complete) playing.touch(it.key)
      // Finished, it opens at the start next time, as on the server.
      library.put(it.copy(
        section = if (finished) 0 else section, sectionProgress = if (finished) 0.0 else sectionProgress,
        played = it.played || finished, positionAt = now(),
      ))
    }
    store.addProgress(PendingProgress("book", id, 0, finished, now(), section, sectionProgress))
    flushSoon()
  }

  private fun flushSoon() {
    if (flushJob?.isActive == true) return
    flushJob = scope.launch {
      delay(5_000)
      if (!signedIn) return@launch
      runCatching { flushProgress(api()) }.onFailure { if (it is Unreachable) online = false }
      emit()
    }
  }

  /** Sends offline progress; kept for later when the server can't be reached. */
  private fun flushProgress(api: Api) {
    val pending = store.pendingProgress()
    if (pending.isEmpty()) return
    val batch = pending.take(1000)
    val dropped = ProgressUpload.send(batch, api::progress, store::removeProgress)
    for (p in dropped) Log.w(TAG, "progress for ${p.kind} ${p.id} refused by the server, dropped")
    Log.i(TAG, "sent ${batch.size - dropped.size} offline progress record(s)")
    online = true
  }

  // ---- Offline playback -------------------------------------------------------------------

  fun localPlayback(kind: String, id: Long): Map<String, Any?>? {
    val item = library.get(itemKey(kind, id))?.takeIf { it.complete } ?: return null
    playing.touch(item.key)
    val dir = library.dir(item.key)
    return mapOf(
      "url" to File(dir, VIDEO).toURI().toString(),
      "subtitles" to item.subtitles.map {
        mapOf("url" to File(dir, it.file).toURI().toString(), "language" to it.language, "kind" to it.kind)
      },
      "durationMs" to item.meta.durationMs,
      "positionMs" to if (item.played) 0L else item.positionMs,
      "audioLanguage" to item.audioLanguage,
      "nextEpisodeId" to nextLocalEpisode(item),
      "meta" to metaMap(item),
    )
  }

  /** A downloaded book: what the server said of it, where its files are, and the position. */
  fun localBook(id: Long): Map<String, Any?>? {
    val item = library.get(itemKey("book", id))?.takeIf { it.complete } ?: return null
    playing.touch(item.key)
    val dir = library.dir(item.key)
    val book = runCatching { File(dir, BOOK).readText() }.getOrNull() ?: return null
    return mapOf(
      "book" to book,
      "folder" to File(dir, BOOK_CONTENT).toURI().toString(),
      "section" to item.section,
      "sectionProgress" to item.sectionProgress,
      "rightToLeft" to item.rightToLeft,
      "read" to item.played,
    )
  }

  /** Read on another screen since the last sync: brings its position before it's opened. */
  suspend fun refreshBook(id: Long) = withContext(Dispatchers.IO) {
    if (!signedIn) return@withContext
    val api = api()
    flushProgress(api)
    refreshPosition(api, itemKey("book", id))
  }

  private fun nextLocalEpisode(item: StoredItem): Long? {
    val seriesId = item.meta.seriesId ?: return null
    if (item.kind != "episode") return null
    // Specials (season 0) come after the regular seasons.
    fun order(s: Int?) = if (s == 0) 1_000_000L else (s ?: 0).toLong()
    fun rank(i: StoredItem) = order(i.meta.seasonNumber) * 10_000 + (i.meta.episodeNumber ?: 0)
    val now = rank(item)
    return library.all()
      .filter { it.complete && it.kind == "episode" && it.meta.seriesId == seriesId && rank(it) > now }
      .minByOrNull(::rank)?.id
  }

  // ---- State for the interface ------------------------------------------------------------

  fun addListener(listener: (Map<String, Any?>) -> Unit) = synchronized(listeners) { listeners += listener }

  fun removeListener(listener: (Map<String, Any?>) -> Unit) = synchronized(listeners) { listeners -= listener }

  private fun emit(force: Boolean = true) {
    val t = System.currentTimeMillis()
    if (!force && t - lastEmit < 500) return
    lastEmit = t
    val state = state()
    synchronized(listeners) { listeners.toList() }.forEach { it(state) }
  }

  private fun metaMap(item: StoredItem): Map<String, Any?> {
    val dir = library.dir(item.key)
    fun uri(name: String?) = name?.let { File(dir, it).toURI().toString() }
    return metaMap(item.meta) + mapOf("poster" to uri(item.meta.poster), "backdrop" to uri(item.meta.backdrop), "still" to uri(item.meta.still))
  }

  private fun metaMap(m: StoredMeta) = mapOf(
    "title" to m.title, "episodeTitle" to m.episodeTitle, "seriesId" to m.seriesId,
    "seasonNumber" to m.seasonNumber, "episodeNumber" to m.episodeNumber, "year" to m.year,
    "overview" to m.overview, "poster" to null, "backdrop" to null, "still" to null, "durationMs" to m.durationMs,
    "number" to m.number,
  )

  fun state(): Map<String, Any?> {
    val records = library.records()
    val items = mutableListOf<Map<String, Any?>>()
    val seen = mutableSetOf<String>()
    for (entry in plan) {
      seen += entry.key
      items += view(entry.key, entry, records[entry.key]?.sizeBytes ?: 0)
    }
    // Downloaded items the last plan didn't mention (offline start, plan not fetched yet).
    for (stored in library.all()) if (stored.key !in seen) items += view(stored.key, null, stored.sizeBytes)
    val rules = rules()
    return mapOf(
      "signedIn" to signedIn,
      "online" to online,
      "syncing" to syncing,
      "paused" to store.paused,
      "lastSyncAt" to lastSyncAt,
      "lastError" to lastError,
      "storage" to currentStorage(),
      "sdAvailable" to (sdRoot() != null),
      "moving" to moving?.let { (done, total) -> mapOf("doneBytes" to done, "totalBytes" to total) },
      "usedBytes" to records.values.sumOf { it.sizeBytes },
      "quotaBytes" to quota,
      "mobileBytesThisMonth" to store.mobileBytes(month()),
      "mobileCapBytes" to rules.capBytes,
      "items" to items,
    )
  }

  private fun view(key: String, entry: PlanEntry?, onDisk: Long): Map<String, Any?> {
    val stored = library.get(key)
    val now = current?.takeIf { it.key == key }
    val status = when {
      stored?.complete == true -> "done"
      now != null -> "downloading"
      key in failed || entry?.status == "failed" -> "failed"
      else -> "waiting"
    }
    val posterPath = entry?.posterPath
    val server = store.server
    return mapOf(
      "key" to key,
      "kind" to (entry?.kind ?: stored?.kind ?: "movie"),
      "id" to (entry?.id ?: stored?.id ?: 0L),
      "status" to status,
      "serverStatus" to (entry?.status ?: "downloaded"),
      "encodeProgress" to (entry?.progress ?: 0.0),
      "receivedBytes" to (now?.received ?: onDisk),
      "totalBytes" to (if (stored?.complete == true) stored.sizeBytes else now?.total ?: entry?.sizeBytes),
      "profile" to (entry?.profile ?: stored?.profile ?: "max"),
      "audioLanguage" to (entry?.audioLanguage ?: stored?.audioLanguage),
      "watched" to (entry?.watched ?: stored?.played ?: false),
      "overQuota" to (decision?.overQuota?.contains(key) ?: false),
      "source" to entry?.source,
      "wait" to waits[key]?.name?.lowercase(),
      "error" to (failed[key] ?: entry?.error),
      "meta" to (if (stored != null) metaMap(stored) else metaMap(StoredMeta(
        title = entry?.title.orEmpty(), episodeTitle = entry?.episodeTitle, seriesId = entry?.seriesId,
        seasonNumber = entry?.seasonNumber, episodeNumber = entry?.episodeNumber, durationMs = entry?.durationMs,
        number = entry?.number,
      ))).let { meta ->
        // The local picture once downloaded, the server's until then (in progress too).
        if (meta["poster"] == null && posterPath != null && server != null) {
          // A book's cover comes from the library (D132).
          meta + ("poster" to if (entry.kind == "book") "$server$posterPath" else "$server/api/images/w342$posterPath")
        } else meta
      },
    )
  }

  companion object {
    @Volatile private var instance: Engine? = null

    fun get(context: Context): Engine =
      instance ?: synchronized(this) { instance ?: Engine(context.applicationContext).also { instance = it } }

    private fun now() = System.currentTimeMillis() / 1000
  }
}
