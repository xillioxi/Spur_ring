package com.suprring.assistant;

public class TranscriptBarStateTest {
  public static void main(String[] args) {
    TranscriptBarState state = new TranscriptBarState();
    check(state.nativeListening("ble", 100, "Starting phone microphone…"), "physical press can start a background window");
    check(!state.expired(60_099) && state.expired(60_100), "abandoned native press expires");
    check(state.update("ble", TranscriptPhase.PARTIAL, "live speech", 1000), "recorder takes ownership");
    check(!state.nativeListening("ble", 2000, "Starting phone microphone…") && !state.expired(100_000)
        && state.getWords().equals("live speech"), "replayed press cannot replace active words or rearm expiry");
    state.clear();
    check(!state.update("a", TranscriptPhase.PARTIAL, "late", 1), "unstarted partial");
    check(state.update("a", TranscriptPhase.LISTENING, "", 2), "begin");
    check(state.update("a", TranscriptPhase.PARTIAL, "one", 3), "partial");
    check(!state.update("a", TranscriptPhase.LISTENING, "", 4), "repeated start must preserve words");
    check(!state.expired(600_000), "long dictation stays visible");
    check(state.update("a", TranscriptPhase.FINAL, "one.", 600_000), "final");
    check(!state.update("a", TranscriptPhase.PARTIAL, "oops", 600_001), "ignore late partial");
    check(!state.expired(604_999) && state.expired(605_000), "final dismissal");
    check(state.update("b", TranscriptPhase.LISTENING, "", 604_999), "new ring recording");
    check(!state.expired(606_000) && !state.update("a", TranscriptPhase.ERROR, "old", 606_000),
        "previous session cannot dismiss or overwrite next one");
    String text = "a".repeat(1000) + "🎙" + "b".repeat(415);
    String tail = TranscriptBarState.visibleTail(text);
    check(tail.length() <= 420 && tail.endsWith("bb") && !Character.isLowSurrogate(tail.charAt(1)),
        "long transcript shows newest characters without breaking emoji");
    state.clear();
    check(state.getSession() == null && state.getWords().isEmpty(), "cancel clears words");
    check(state.update("c", TranscriptPhase.LISTENING, "", 10), "begin saved upload");
    check(state.update("c", TranscriptPhase.UPLOADING, "Transcribing saved ring audio…", 15), "upload");
    check(!state.reportTimeout(125014) && state.reportTimeout(125015), "orphan upload has a native deadline");
    check(state.getPhase() == TranscriptPhase.ERROR && state.getWords().contains("retry"), "actionable upload timeout");
    check(!state.expired(133014) && state.expired(133015), "timeout message dismisses");
    tapDismissesOnlyOneTake();
    nativeAdoptionPreservesDismissal(false);
    nativeAdoptionPreservesDismissal(true);
    deferOnlyUnresolvedNearbyRingStarts();
    activeCommandOwnsItsWindowUntilCompletion();
    dismissedRecordingCanBecomeAnActiveCommand();
    nativeStartAndPlaceholderCanAdmitTheSameCommand();
    clarificationStaysForTheReplyWindow();
    lateCommandUpdatesCannotReopenAnOlderWindow();
  }

  private static void tapDismissesOnlyOneTake() {
    TranscriptBarState state = new TranscriptBarState();
    check(!state.dismissCurrent(), "a tap with no caption is a no-op");
    check(state.nativeListening("first", 0, "listening"), "first press");
    check(state.update("first", TranscriptPhase.PARTIAL, "green hills", 1), "live words");
    check(state.dismissCurrent() && state.getSession() == null && state.getWords().isEmpty(), "tap clears the current caption");
    state.clear(); // A delayed JS hide or overlay cleanup does not undo the user's choice.
    for (TranscriptPhase phase : TranscriptPhase.values()) {
      if (phase == TranscriptPhase.EXECUTING) continue; // An admitted command has its own visibility lifecycle.
      check(!state.update("first", phase, "late words", 2), "dismissed take stays hidden for " + phase);
    }
    check(!state.nativeListening("first-saved", 3, "late saved recording"), "late saved retry is the same take");
    check(state.nativeListening("second", 4, "new press"), "a separate press can show captions");
    check(!state.nativeListening("first", 5, "old press") && state.getSession().equals("second"),
        "a replay cannot replace a newer caption");
    check(state.update("second", TranscriptPhase.RESULT, "finished", 6) && state.dismissCurrent(),
        "a terminal result can also be dismissed");
    check(!state.update("second", TranscriptPhase.RESULT, "duplicate", 7), "duplicate result cannot reopen a tapped caption");

    check(state.nativeListening("third", 8, "recording"), "another take");
    state.clear();
    check(state.nativeListening("third-saved", 99, "late saved recording"), "ordinary timeout allows saved-file recovery");
  }

  private static void nativeAdoptionPreservesDismissal(boolean nativeStarted) {
    TranscriptBarState state = new TranscriptBarState();
    state.nativeListening("stored-123", 0, "pending native ID");
    check(state.dismissCurrent(), "dismiss the working-state placeholder");
    if (nativeStarted) state.nativeListening("native-id", 1, "native press");
    boolean mounted = "native-id".equals(state.getSession());
    check(state.linkSession("stored-123", "native-id") == mounted, "detach only if the continuation was on screen");
    check(state.getSession() == null, "the dismissed take is no longer displayed");
    check(!state.nativeListening("native-id", 2, "late start"), "native alias inherits the tap");
    check(!state.nativeListening("native-id-saved", 3, "late saved retry"), "recovered native alias inherits the tap");
    check(state.nativeListening("different", 4, "genuine press"), "unrelated new take remains available");
    check(!state.linkSession("stored-123", "native-id") && state.getSession().equals("different"),
        "a delayed association cannot dismiss an unrelated take");
  }

  private static void deferOnlyUnresolvedNearbyRingStarts() {
    TranscriptBarState state = new TranscriptBarState();
    state.update("stored-10000", TranscriptPhase.LISTENING, "placeholder", 0);
    check(!state.awaitingRecordedIdentity(10001), "an untouched placeholder need not defer native listening");
    state.dismissCurrent();
    check(state.awaitingRecordedIdentity(7001) && state.awaitingRecordedIdentity(12999),
        "defer both clock orderings inside the existing association window");
    check(!state.awaitingRecordedIdentity(7000) && !state.awaitingRecordedIdentity(13000),
        "a native press exactly three seconds away is independent");
    check(state.update("separate", TranscriptPhase.LISTENING, "new recording", 1),
        "an independent take inside the ambiguous time window opens when JS identifies it");
    check(!state.awaitingRecordedIdentity(10001) && "separate".equals(state.getSession()),
        "the earlier dismissal cannot interrupt an identified recording");
    state.clear();
    state.linkSession("stored-10000", "linked-native");
    check(!state.awaitingRecordedIdentity(10001) && state.isDismissed("linked-native"),
        "a resolved stored ID suppresses only its known native continuation");
  }

  private static void activeCommandOwnsItsWindowUntilCompletion() {
    TranscriptBarState state = new TranscriptBarState();
    state.update("one", TranscriptPhase.LISTENING, "Listening", 10);
    state.update("one", TranscriptPhase.PROCESSING, "Open transit", 20);
    check(state.update("one", TranscriptPhase.EXECUTING, "Opening the app", 30), "command takes ownership");

    check(!state.expired(180_030) && !state.reportTimeout(180_030), "the overlay cannot finish a still-active command on a timer");
    check(!state.update("one", TranscriptPhase.PARTIAL, "late caption", 180_040), "late audio cannot replace command progress");
    check(state.update("one", TranscriptPhase.EXECUTING, "Waiting for Android", 180_050), "progress still belongs to the session");
    check(state.update("one", TranscriptPhase.RESULT, "Opened transit", 180_060), "real command result finishes the window");
    check(!state.expired(185_059) && state.expired(185_060), "result expires on its own timer");
    check(state.dismissCurrent(), "upward swipe dismisses the completed result immediately");
    check(!state.update("one", TranscriptPhase.EXECUTING, "late tool reply", 185_070), "finished command cannot be resurrected");
  }

  private static void dismissedRecordingCanBecomeAnActiveCommand() {
    TranscriptBarState state = new TranscriptBarState();
    state.nativeListening("stored-6000", 5, "Recording");
    check(state.dismissCurrent(), "user dismissed the early caption");
    state.linkSession("stored-6000", "physical-6000");
    check(!state.update("physical-6000", TranscriptPhase.PARTIAL, "more words", 10), "early speech respects dismissal");
    check(state.update("physical-6000-saved", TranscriptPhase.EXECUTING, "Opening WeChat", 20),
        "an admitted command can take ownership even after an early caption dismissal");
    check(state.dismissCurrent(), "upward swipe dismisses a running command");
    check(!state.update("physical-6000-saved", TranscriptPhase.EXECUTING, "late progress", 6500), "dismissed execution stays hidden");

  }

  private static void lateCommandUpdatesCannotReopenAnOlderWindow() {
    TranscriptBarState state = new TranscriptBarState();
    check(state.update("fresh-saved", TranscriptPhase.EXECUTING, "Working", 1), "saved command can start without a visible caption");
    check(state.nativeListening("new-press", 2, "Recording"), "new ring press supersedes active command");
    check(!state.update("fresh-saved", TranscriptPhase.EXECUTING, "stale progress", 3), "old progress cannot take over a newer press");
    check(!state.update("fresh-saved", TranscriptPhase.RESULT, "stale result", 4), "old result cannot take over a newer press");
    check("new-press".equals(state.getSession()), "newer recording retains ownership");
  }

  private static void nativeStartAndPlaceholderCanAdmitTheSameCommand() {
    TranscriptBarState state = new TranscriptBarState();
    state.update("stored-10", TranscriptPhase.LISTENING, "Recording", 10);
    state.nativeListening("ble-10", 11, "Recording");
    check(!state.linkSession("stored-10", "ble-10"), "link preserves an undismissed take");
    check(state.update("ble-10", TranscriptPhase.EXECUTING, "Finding transit", 12),
        "a late alias link must not retire the actual take");
    check(!state.nativeListening("stored-10", 13, "Replay"), "replayed alias must not replace active work");

    state = new TranscriptBarState();
    state.update("stored-20", TranscriptPhase.LISTENING, "Recording", 20);
    state.dismissCurrent();
    check(state.update("ble-20", TranscriptPhase.EXECUTING, "Finding transit", 21), "the native take was admitted");
    check(!state.linkSession("stored-20", "ble-20") && state.getPhase() == TranscriptPhase.EXECUTING,
        "a delayed alias link to an earlier dismissal must preserve an admitted command");
  }

  private static void clarificationStaysForTheReplyWindow() {
    TranscriptBarState state = new TranscriptBarState();
    check(state.update("question", TranscriptPhase.EXECUTING, "Choosing wallet", 10), "begin wallet choice");
    check(state.update("question", TranscriptPhase.AWAITING_REPLY, "Which wallet?", 20), "an actual question is displayed");
    check(!state.update("question", TranscriptPhase.RESULT, "duplicate result", 21), "a result callback cannot truncate the question");
    check(!state.update("question", TranscriptPhase.AWAITING_REPLY, "duplicate question", 3000), "duplicate callback cannot prolong it");
    check(!state.expired(45_019) && state.expired(45_020), "the question uses the actual spoken reply window");
    check(state.dismissCurrent(), "waiting question can be dismissed deliberately");
    check(state.nativeListening("answer", 45_021, "Listening"), "the answer press takes the window");
    check(!state.update("question", TranscriptPhase.EXECUTING, "old task", 45_022), "late question cannot interrupt the answer press");
  }

  private static void check(boolean value, String message) {
    if (!value) throw new AssertionError(message);
  }
}
