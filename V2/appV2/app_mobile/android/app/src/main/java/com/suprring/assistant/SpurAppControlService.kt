package com.suprring.assistant

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import android.view.accessibility.AccessibilityWindowInfo
import java.util.ArrayDeque

internal enum class ControlledApp(val id: String, val pkg: String, val title: String) {
  WECHAT("wechat", "com.tencent.mm", "WeChat"),
  AMAP("amap", "com.autonavi.minimap", "Amap");

  companion object {
    fun from(id: String) = entries.find { it.id == id }
      ?: throw IllegalArgumentException("Choose WeChat or Amap.")
  }
}

class SpurAppControlService : AccessibilityService() {
  companion object {
    @Volatile internal var connected: SpurAppControlService? = null
      private set
  }

  override fun onServiceConnected() {
    super.onServiceConnected()
    connected = this
    TranscriptOverlay.hostChanged()
  }
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    TranscriptOverlay.configurationChanged()
  }
  override fun onUnbind(intent: Intent?): Boolean {
    if (connected === this) connected = null
    TranscriptOverlay.hostChanged()
    return super.onUnbind(intent)
  }
  override fun onDestroy() {
    if (connected === this) connected = null
    TranscriptOverlay.hostChanged()
    super.onDestroy()
  }
  // Inspect a window only while executing an explicit command.
  override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
  override fun onInterrupt() = Unit

  internal fun foregroundAppRoot(): AccessibilityNodeInfo? {
    val active = rootInActiveWindow ?: return null
    val keyboard = active.window ?: return active
    if (keyboard.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD) return active
    for (window in windows) {
      if (Build.VERSION.SDK_INT >= 30 && window.displayId != keyboard.displayId) continue
      if (window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue
      if (window.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY && window.root?.packageName == packageName) continue
      if (window.type == AccessibilityWindowInfo.TYPE_APPLICATION) return if (window.isFocused) window.root else null
      if (window.isActive || window.isFocused) return null
    }
    return null
  }

  internal fun activePackage() = foregroundAppRoot()?.packageName?.toString()

  internal fun setAgentPackage(pkg: String?) = configureWindows(pkg, pkg == ControlledApp.AMAP.pkg)

  internal fun setWalletNavigationPackage(pkg: String?) = configureWindows(pkg, pkg != null)

  private fun configureWindows(pkg: String?, walletNavigation: Boolean) {
    val info = serviceInfo ?: return
    info.packageNames = (ControlledApp.entries.map { it.pkg } + PayerWallet.ALIPAY.pkg + listOfNotNull(pkg)).distinct().toTypedArray()
    val interactive = AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
    info.flags = if (walletNavigation) info.flags or interactive else info.flags and interactive.inv()
    serviceInfo = info
  }

  internal fun walletNavigationRoot(pkg: String): AccessibilityNodeInfo? {
    val active = rootInActiveWindow ?: return null
    if (active.packageName?.toString() != pkg) return active
    // A touchable wallet popup can sit above the chat list while the list keeps input focus.
    // Android orders interactive windows by layer. Never look through another app to reach the wallet.
    for (window in windows) {
      if (window.id == active.windowId) return active
      if (window.type == AccessibilityWindowInfo.TYPE_APPLICATION) return window.root
      if (window.isActive || window.isFocused) return null
    }
    return active
  }

  internal fun perform(app: ControlledApp, label: String?, text: String?): String? {
    val root = foregroundAppRoot() ?: return null
    if (root.packageName != app.pkg) return null
    val fieldRequest = text != null || label == "@editable"
    val node = if (fieldRequest) editableField(root, app) else clickTarget(root, app, checkNotNull(label))
    node ?: return null // A newly opened screen can take a moment to populate.
    if (!node.refresh() || !node.availableIn(app) || node.windowId != foregroundAppRoot()?.windowId ||
      connected !== this) return null

    if (fieldRequest) {
      check(node.isEditable && !node.isPassword) { "This field cannot receive dictated text." }
      if (text == null && node.isClickable) {
        // A real field tap also lets the target app show its keyboard.
        node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        check(node.refresh() && node.availableIn(app) && node.isEditable && !node.isPassword &&
          node.windowId == foregroundAppRoot()?.windowId) { "The field changed. Focus the field and try again." }
      }
      if (!node.isFocused) {
        check(node.performAction(AccessibilityNodeInfo.ACTION_FOCUS) ||
          node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) { "The field could not be focused." }
        check(node.refresh() && node.isFocused && node.availableIn(app) && node.isEditable && !node.isPassword &&
          node.windowId == foregroundAppRoot()?.windowId) { "The field changed. Focus the field and try again." }
      }
      if (text == null) return "Focused the editable field in " + app.title + "."
      insertAtSelection(node, text)
      return "Inserted text into the focused field in " + app.title + "."
    }
    check(node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) { "The app declined the tap." }
    return "Tapped “" + label + "” in " + app.title + "."
  }

  private fun AccessibilityNodeInfo.availableIn(app: ControlledApp) =
    packageName == app.pkg && isVisibleToUser && isEnabled

  private fun clickTarget(root: AccessibilityNodeInfo, app: ControlledApp, label: String): AccessibilityNodeInfo? {
    val targets = mutableSetOf<AccessibilityNodeInfo>()
    for (match in root.findAccessibilityNodeInfosByText(label).orEmpty()) {
      if (!match.availableIn(app) || match.isPassword ||
        listOf(match.text, match.contentDescription).none { it?.toString()?.trim().equals(label, ignoreCase = true) }) continue
      var ancestor: AccessibilityNodeInfo? = match
      while (ancestor != null && ancestor.availableIn(app) && !ancestor.isPassword) {
        if (ancestor.isClickable || AccessibilityAction.ACTION_CLICK in ancestor.actionList) {
          targets.add(ancestor)
          break
        }
        ancestor = ancestor.parent
      }
    }
    check(targets.size <= 1) { "Several controls match that label. Use a more specific control." }
    return targets.singleOrNull()
  }

  private fun editableField(root: AccessibilityNodeInfo, app: ControlledApp): AccessibilityNodeInfo? {
    val focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    if (focus?.isEditable == true && focus.availableIn(app)) {
      check(!focus.isPassword) { "Spur cannot enter text into a password field." }
      return focus
    }
    val nodes = ArrayDeque<AccessibilityNodeInfo>()
    nodes.add(root)
    var field: AccessibilityNodeInfo? = null
    var visited = 0
    while (!nodes.isEmpty()) {
      check(++visited <= 512) { "Focus the field first so Spur can identify it." }
      val node = nodes.removeFirst()
      if (node.packageName != app.pkg) continue
      if (node.isEditable && node.availableIn(app) && !node.isPassword) {
        check(field == null) { "More than one text field is visible. Focus the field you want to use." }
        field = node
      }
      val children = node.childCount
      check(children <= 512 - nodes.size - visited) { "Focus the field first so Spur can identify it." }
      for (i in 0 until children) node.getChild(i)?.let(nodes::add)
    }
    return field
  }

  private fun insertAtSelection(node: AccessibilityNodeInfo, addition: String) {
    check(AccessibilityAction.ACTION_SET_TEXT in node.actionList) { "This field does not support text entry from Spur." }
    val showingHint = Build.VERSION.SDK_INT >= 26 && node.isShowingHintText
    val before = if (showingHint) "" else node.text?.toString().orEmpty()
    val start = if (before.isEmpty()) 0 else minOf(node.textSelectionStart, node.textSelectionEnd)
    val end = if (before.isEmpty()) 0 else maxOf(node.textSelectionStart, node.textSelectionEnd)
    check(start in 0..before.length && end in start..before.length) { "Tap the insertion point in the field and try again." }
    val after = before.replaceRange(start, end, addition)
    val set = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, after) }
    check(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, set)) { "The app declined the text insertion." }
    // ACTION_SET_TEXT moves the cursor to the end. Move it back after the inserted fragment.
    if (end < before.length && AccessibilityAction.ACTION_SET_SELECTION in node.actionList) {
      val cursor = start + addition.length
      val selection = Bundle().apply {
        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, cursor)
        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, cursor)
      }
      node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selection)
    }
  }
}
