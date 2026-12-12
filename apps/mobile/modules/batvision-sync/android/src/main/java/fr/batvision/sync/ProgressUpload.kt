package fr.batvision.sync

/**
 * Sends offline progress records (D115). The server refuses the whole batch for one
 * record it can't read, and would at every sync, holding every later record back: on a
 * refusal, the records go one by one and those refused on their own are dropped.
 */
object ProgressUpload {
  /** A 4xx about the records themselves; not 401 (signed out), 403, 408 or 429. */
  fun refused(e: HttpError) = e.status in 400..499 && e.status !in setOf(401, 403, 408, 429)

  /**
   * Posts `batch` with `post`, calling `done` with the records it's done with (sent or
   * dropped). Returns the dropped ones. Anything but a refusal is thrown: what isn't done
   * stays for the next try.
   */
  fun send(
    batch: List<PendingProgress>,
    post: (List<PendingProgress>) -> Unit,
    done: (List<PendingProgress>) -> Unit,
  ): List<PendingProgress> {
    try {
      post(batch)
      done(batch)
      return emptyList()
    } catch (e: HttpError) {
      if (!refused(e)) throw e
    }
    val dropped = mutableListOf<PendingProgress>()
    for (record in batch) {
      try {
        post(listOf(record))
      } catch (e: HttpError) {
        if (!refused(e)) throw e
        dropped += record
      }
      done(listOf(record))
    }
    return dropped
  }
}
