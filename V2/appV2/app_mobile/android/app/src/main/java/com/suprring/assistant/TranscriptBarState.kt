package com.suprring.assistant

internal enum class TranscriptPhase(val title: String, val dismissMs: Long = 0, val timeoutMs: Long = dismissMs) {
  LISTENING("Listening…"), PARTIAL("Listening…"), TRANSCRIBING("Transcribing…"),
  WAITING("Waiting for recording…", timeoutMs = 50_000), UPLOADING("Transcribing…", timeoutMs = 125_000),
  PROCESSING("Working…", timeoutMs = 125_000), EXECUTING("Working…"),
  AWAITING_REPLY("Waiting for your reply", 45_000),
  FINAL("Transcript", 5000), RESULT("Command result", 5000), ERROR("Transcription", 8000);
}

internal class TranscriptBarState {
  var session: String? = null
    private set
  var phase = TranscriptPhase.LISTENING
    private set
  var words = ""
    private set
  private var expires = 0L
  // The recorder keeps up to eight takes in flight. Keep only recent IDs, never their contents.
  private val dismissed = linkedSetOf<String>()
  private val aliases = linkedMapOf<String, String>()
  private val retired = linkedSetOf<String>()
  private var latestId: String? = null
  private var dismissedBeforeCommand: String? = null

  private fun base(id: String) = id.removeSuffix("-saved")
  private fun take(id: String): String = base(id).let { aliases[it] ?: it }

  fun isDismissed(id: String) = take(id) in dismissed

  // The JS recorder correlates working-state and live start times within three seconds.
  // Let its explicit start or link choose the window if either event could be this dismissed take.
  fun awaitingRecordedIdentity(startedAt: Long): Boolean = session == null && dismissed.any { id ->
    val time = if (id.startsWith("stored-")) id.substring(7).toLongOrNull() else null
    time != null && kotlin.math.abs(startedAt - time) < 3000 && id !in aliases.values
  }

  fun dismissCurrent(): Boolean {
    val id = session ?: return false
    dismissedBeforeCommand = id.takeIf { phase.dismissMs == 0L && phase != TranscriptPhase.EXECUTING }
    rememberDismissal(take(id))
    clearVisible()
    return true
  }

  private fun rememberDismissal(id: String) {
    dismissed.add(id)
    if (dismissed.size > 32) dismissed.remove(dismissed.first())
  }

  private fun retire(id: String) {
    retired.add(take(id))
    if (retired.size > 32) retired.remove(retired.first())
  }

  // Working-state firmware can report a recording before its live microphone ID arrives.
  fun linkSession(previousId: String, nextId: String): Boolean {
    if (previousId.isBlank() || nextId.isBlank() || previousId == nextId) return false
    val previous = take(previousId)
    val next = take(nextId)
    val alreadyDismissed = isDismissed(previousId) || isDismissed(nextId)
    aliases[base(nextId)] = previous
    if (aliases.size > 32) aliases.remove(aliases.keys.first())
    if (retired.remove(next)) retire(previousId)
    val current = session
    // A placeholder and a native start can look like two successive presses until
    // this explicit link arrives. The current physical take remains eligible.
    if (phase.dismissMs == 0L && current?.let(::take) == previous) {
      retired.remove(previous)
      if (phase == TranscriptPhase.EXECUTING) {
        dismissed.remove(previous)
        dismissed.remove(next)
        dismissedBeforeCommand = null
        return false
      }
    }
    if (!alreadyDismissed) return false
    rememberDismissal(previous)
    if (current == null || take(current) != previous) return false
    clearVisible()
    return true
  }

  // A physical press can reach the window before the React recorder is running.
  // Retire an orphaned indicator if the recorder never takes over.
  fun nativeListening(id: String, now: Long, message: String = "Waiting for ring audio…"): Boolean {
    if (!update(id, TranscriptPhase.LISTENING, message, now)) return false
    expires = now + NATIVE_START_TIMEOUT
    return true
  }

  fun update(id: String, next: TranscriptPhase, tail: String, now: Long): Boolean {
    if (id.isBlank()) return false
    val current = session
    val key = take(id)
    val previous = latestId
    val changesTake = previous != null && take(previous) != key
    if ((changesTake || next == TranscriptPhase.LISTENING) && key in retired) return false
    // Only an admitted voice command can yield to its spoken follow-up window.
    // A delayed result/progress callback cannot shorten or restart that same question.
    if (next == TranscriptPhase.AWAITING_REPLY && phase != TranscriptPhase.EXECUTING) return false
    if (phase == TranscriptPhase.AWAITING_REPLY && current?.let(::take) == key) return false
    if (next == TranscriptPhase.EXECUTING) {
      if (key in retired) return false
      if (current != null && take(current) != key && phase.dismissMs == 0L) return false
      if (current != null && take(current) == key && phase.dismissMs > 0) return false
      // A tap can dismiss dictation before Spur knows it is a command. Only an explicit
      // admission for that same physical take may restore the window.
      if (isDismissed(id) && dismissedBeforeCommand?.let(::take) != key) return false
      dismissed.remove(key)
      dismissedBeforeCommand = null
    } else {
      if (isDismissed(id) || (id != current && next != TranscriptPhase.LISTENING)) return false
      if (phase == TranscriptPhase.EXECUTING && current?.let(::take) == key && next.dismissMs == 0L) return false
      if (id == current && (next == TranscriptPhase.LISTENING || phase.dismissMs > 0 && next.dismissMs == 0L)) return false
      if (current != null && phase == TranscriptPhase.EXECUTING && next.dismissMs > 0) retire(current)
    }
    if (changesTake) retire(checkNotNull(previous))
    latestId = id
    session = id
    phase = next
    words = tail
    expires = if (next.timeoutMs > 0) now + next.timeoutMs else 0L
    return true
  }

  fun expired(now: Long) = expires != 0L && now >= expires

  // If React stops handling callbacks, Android still gives the user a terminal status.
  fun reportTimeout(now: Long): Boolean {
    if (!expired(now)) return false
    val message = when (phase) {
      TranscriptPhase.WAITING -> "Ring audio has not arrived. Check recording sync in My ring."
      TranscriptPhase.UPLOADING -> "Transcription timed out. Check your connection and retry this recording in Recordings."
      TranscriptPhase.PROCESSING -> "The command timed out. Check the app before trying again."
      else -> return false
    }
    return update(session ?: return false, TranscriptPhase.ERROR, message, now)
  }

  fun clear() {
    if (phase == TranscriptPhase.EXECUTING) session?.let(::retire)
    dismissedBeforeCommand = null
    clearVisible()
  }

  private fun clearVisible() {
    session = null
    phase = TranscriptPhase.LISTENING
    words = ""
    expires = 0L
  }

  companion object {
    const val NATIVE_START_TIMEOUT = 60_000L
    @JvmStatic fun visibleTail(text: String): String {
      if (text.length <= 420) return text
      var start = text.length - 416
      if (Character.isLowSurrogate(text[start])) start++
      return "…" + text.substring(start)
    }
  }
}
