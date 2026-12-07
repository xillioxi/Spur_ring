package com.suprring.assistant

import android.content.res.Resources
import android.graphics.Rect
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import java.util.ArrayDeque
import java.util.concurrent.CancellationException
import java.util.function.BooleanSupplier
import java.util.function.Supplier

internal enum class PayerWallet(val id: String, val pkg: String) {
  WECHAT("wechat", "com.tencent.mm"),
  ALIPAY("alipay", "com.eg.android.AlipayGphone");

  companion object {
    fun from(id: String) = entries.firstOrNull { it.id == id }
      ?: throw IllegalArgumentException("Choose WeChat or Alipay.")
  }
}

/** Operates on the foreground window supplied by the caller and returns only fixed outcome names. */
internal object WalletCodeNavigator {
  private enum class Step { START, BACK, PLUS, ME, SERVICES, HOME, SHOW }
  private data class Choice(val step: Step, val labels: List<String>, val popup: Boolean = false)

  private val plus = listOf("更多功能按钮", "更多功能", "更多功能按鈕", "More options", "More functions", "＋", "+")
  private val me = listOf("我", "Me")
  private val services = listOf("服务", "服務", "Services", "Pay and Services")
  private val wallet = listOf("钱包", "錢包", "Wallet")
  private val back = listOf("返回", "Back")
  private val home = listOf("首页", "首頁", "Home")
  private val chats = listOf("微信", "聊天", "Chats", "WeChat")
  private val contacts = listOf("通讯录", "通訊錄", "Contacts")
  private val discover = listOf("发现", "發現", "Discover")
  private val tabs = listOf(chats, contacts, discover, me)
  // Vendors expose tab names with badges, role hints and positions in a single description.
  // Accept the tab name plus known accessibility metadata, never a free-form trailing label.
  private const val tabHint = "(?:未选中|未選中|已选中|已選中|当前|當前|选项卡|選項卡|标签页?|標籤頁?|按钮|按鈕|底部导航栏?|底部導航欄?|第|共|项|項|个|個|条|條|未读|未讀|新消息|消息|訊息|通知|selected|unselected|tab|button|of|unread|new|messages?|notifications?|[0-9]{1,3}|[+＋]|[\\s,，、:：;；()（）/／·-])"
  private val tabLabels = tabs.flatten().associateWith { name ->
    Regex("(?:(?:已选中|已選中|Selected)[\\s,，:：]*)?" + Regex.escape(name) + "(?:" + tabHint + ")*+", RegexOption.IGNORE_CASE)
  }
  private val plusMenu = listOf(
    listOf("发起群聊", "發起群聊", "New Chat", "Group Chat"),
    listOf("添加朋友", "新增朋友", "Add Contacts", "Add Friends"),
    listOf("扫一扫", "掃一掃", "Scan", "Scan QR Code"),
  )
  private val profile = listOf("收藏", "Favorites", "设置", "設定", "Settings", "表情", "Stickers")
  private val wxMoney = listOf("收付款", "收/付款", "Money", "Pay and Receive")
  private val aliMoney = listOf(
    "收付款", "收/付款", "付/收款", "付收款", "付钱/收钱", "付錢/收錢", "付钱／收钱", "付錢／收錢",
    "Pay/Receive", "Pay / Receive", "Pay/Collect", "Pay / Collect",
  )
  private val payer = listOf("付款码", "付款碼", "Payment Code", "Show payment code")
  private val aliMe = listOf("我的", "Me", "Account")
  private val aliNav = listOf("理财", "理財", "财富", "Wealth", "Finance", "消息", "Message", "Messages", "口碑", "生活", "Life")
  private val homeTiles = listOf("扫一扫", "掃一掃", "Scan", "Scan QR Code", "出行", "Transport", "卡包", "Card Pocket")
  private val privateDisplay = listOf("请向商家出示付款码", "向商家出示付款码", "請向商家出示付款碼", "Show this code to the merchant", "Show this payment code to the merchant")
  private val restricted = listOf(
    "确认付款", "確認付款", "确认支付", "確認支付", "确认转账", "確認轉帳", "立即付款", "立即支付", "支付订单", "付款金额", "交易金额",
    "Confirm payment", "Confirm transfer", "Pay now", "Place order", "Enter amount", "Amount to pay", "Transfer amount",
    "请输入支付密码", "支付密码", "付款密码", "身份验证", "身份驗證", "输入验证码", "登录", "登入", "核实身份",
    "Payment password", "Enter PIN", "Verify identity", "Verification code", "Log in", "Sign in",
  )
  private val composer = listOf("切换到按住说话", "按住 说话", "按住说话", "切换到键盘", "切换到键盘输入", "语音输入", "表情按钮", "Hold to Talk", "Switch to voice message", "Switch to keyboard")

  @JvmStatic
  fun navigate(
    wallet: String, expectedPackage: String, roots: Supplier<AccessibilityNodeInfo?>, cancelled: BooleanSupplier,
  ): String {
    val provider = PayerWallet.from(wallet)
    val deadline = SystemClock.elapsedRealtime() + 10500
    var phaseStart = SystemClock.elapsedRealtime()
    var sawHome = false
    var staleChecks = 0
    val visited = mutableSetOf<Step>()
    var after = Step.START
    fun stopped(): String = "manual:" + when {
      staleChecks > 0 -> "screen_changed"
      provider != PayerWallet.WECHAT -> "unrecognized"
      after == Step.PLUS -> "wechat_menu_unrecognized"
      after == Step.ME -> "wechat_services_unrecognized"
      after == Step.SERVICES -> "wechat_payer_entry_unrecognized"
      sawHome -> "wechat_home_controls"
      else -> "wechat_home_unrecognized"
    }
    fun checkActive() {
      if (cancelled.asBoolean || Thread.currentThread().isInterrupted) throw CancellationException("Wallet navigation was cancelled.")
    }
    fun canReadAgain(): Boolean {
      // No tap has been sent when verification fails. Re-discover a new candidate from
      // the next snapshot; never perform the action on the previous handle.
      if (++staleChecks > 2 || SystemClock.elapsedRealtime() >= deadline) return false
      checkActive()
      Thread.sleep(90)
      return true
    }
    while (SystemClock.elapsedRealtime() < deadline) {
      checkActive()
      val root = roots.get()
      if (root != null && root.packageName?.toString() != expectedPackage) return "manual:left_wallet"
      if (root != null) {
        val menu = Menu(root, expectedPackage)
        menu.blocked()?.let { return "manual:" + it }
        val atHome = provider == PayerWallet.WECHAT && menu.navigation != null
        if (!atHome && menu.showingCode()) return "already_open"
        if (atHome) sawHome = true
        val tryMe = after == Step.PLUS && SystemClock.elapsedRealtime() - phaseStart >= 850
        val choice = menu.next(provider, after, tryMe)
        if (choice != null && choice.step !in visited) {
          val matches = menu.targets(choice)
          if (matches.size > 1) return "manual:ambiguous"
          val target = matches.singleOrNull()
          if (target != null) {
            // Re-resolve in the current window immediately before dispatch. A recycled chat row
            // or a replacement activity must never inherit the user's requested wallet tap.
            checkActive()
            val current = roots.get()
            if (current?.packageName?.toString() != expectedPackage) return "manual:left_wallet"
            if (current.windowId != root.windowId) {
              if (canReadAgain()) continue
              return "manual:screen_changed"
            }
            val fresh = Menu(current, expectedPackage)
            fresh.blocked()?.let { return "manual:" + it }
            if ((provider != PayerWallet.WECHAT || fresh.navigation == null) && fresh.showingCode()) return "already_open"
            if (fresh.next(provider, after, tryMe) != choice || fresh.targets(choice).singleOrNull() != target ||
              !target.refresh() || target.packageName?.toString() != expectedPackage || !target.isVisibleToUser || !target.isEnabled) {
              if (canReadAgain()) continue
              return "manual:screen_changed"
            }
            val visible = roots.get()
            if (visible?.packageName?.toString() != expectedPackage) return "manual:left_wallet"
            if (visible.windowId != current.windowId) {
              if (canReadAgain()) continue
              return "manual:screen_changed"
            }
            if (SystemClock.elapsedRealtime() >= deadline) return stopped()
            checkActive()
            val accepted = target.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            if (!accepted && choice.step != Step.PLUS) return "manual:tap_declined"
            if (choice.step == Step.SHOW) return "requested" // No read of the destination window.
            visited += choice.step
            after = choice.step
            staleChecks = 0
            phaseStart = SystemClock.elapsedRealtime() - (if (accepted) 0 else 850)
          }
        }
      }
      if (SystemClock.elapsedRealtime() - phaseStart >= 2700) break
      Thread.sleep(120)
    }
    return stopped()
  }

  private class Menu(private val root: AccessibilityNodeInfo, private val pkg: String) {
    private val raw = mutableMapOf<String, List<AccessibilityNodeInfo>>()
    private val frame = Rect().also(root::getBoundsInScreen)
    private var editable = false

    // Ask Android only about fixed UI vocabulary. Never enumerate text, IDs, images or
    // descriptions on arbitrary nodes, and never include any wallet content in the result.
    private fun candidates(label: String) = raw.getOrPut(label) {
      root.findAccessibilityNodeInfosByText(label).orEmpty().filter { node ->
        node.packageName?.toString() == pkg && node.windowId == root.windowId && node.isVisibleToUser &&
          !node.isPassword
      }
    }
    private fun hits(label: String) = candidates(label).filter { it.contentDescription.exact(label) || it.text.exact(label) }
    private fun CharSequence?.exact(label: String): Boolean =
      this != null && length == label.length && label.contentEquals(this, ignoreCase = true)
    private fun CharSequence?.buttonLabel(label: String) = exact(label) || exact("$label，按钮") ||
      exact("$label，按鈕") || exact("$label, 按钮") || exact("$label, button")

    private fun inScrollingList(node: AccessibilityNodeInfo): Boolean {
      var current: AccessibilityNodeInfo? = node
      repeat(24) {
        val n = current ?: return false
        if (n.isScrollable || n.className?.endsWith("ListView") == true || n.className?.endsWith("RecyclerView") == true) return true
        current = n.parent
      }
      return true
    }

    private data class Tab(val position: Int, val x: Int, val y: Int, val control: AccessibilityNodeInfo?, val selected: Boolean)
    data class Navigation(val meControls: Set<AccessibilityNodeInfo>, val meSelected: Boolean)
    private fun bounds(node: AccessibilityNodeInfo) = Rect().also(node::getBoundsInScreen)

    // Bounds and siblings identify which exposed control is a tab; all taps still use
    // the accessibility node itself. A conversation row can have any of these names.
    val navigation: Navigation? by lazy {
      if (frame.isEmpty) return@lazy null
      val width = frame.width()
      val height = frame.height()
      val anchors = mutableListOf<Tab>()
      for ((position, names) in tabs.withIndex()) for (name in names) for (node in candidates(name)) {
        val b = bounds(node)
        if (b.isEmpty || b.width() > width * .42 || b.height() > height * .23 ||
          b.centerY() < frame.top + height * .70 ||
          kotlin.math.abs((b.centerX() - frame.left).toDouble() / width - (position + .5) / tabs.size) > .16 ||
          inScrollingList(node)) continue
        val pattern = tabLabels.getValue(name)
        fun matches(value: CharSequence?) = value != null && value.length in 1..96 && pattern.matches(value)
        if (!matches(node.contentDescription) && !matches(node.text)) continue
        val control = if (position == tabs.lastIndex) clickable(node)?.takeIf {
          val cb = bounds(it)
          cb.width() <= width * .43 && cb.height() <= height * .24
        } else null
        val description = node.contentDescription
        val selected = node.isSelected || control?.isSelected == true ||
          (matches(description) && description != null && (description.contains("已选中") ||
            description.contains("已選中") || Regex("\\bselected\\b", RegexOption.IGNORE_CASE).containsMatchIn(description)))
        anchors += Tab(position, b.centerX(), b.centerY(), control, selected)
      }
      val recognized = anchors.filter { anchor ->
        val row = anchors.filter { kotlin.math.abs(it.y - anchor.y) <= height * .065 }
        row.distinctBy { it.position }.size >= 3 && row.maxOf { it.x } - row.minOf { it.x } >= width * .33
      }
      if (recognized.isEmpty()) null else Navigation(recognized.mapNotNull { it.control }.toSet(),
        recognized.any { it.position == tabs.lastIndex && it.selected })
    }

    private fun toolbarControls(): Set<AccessibilityNodeInfo> {
      fun inToolbar(node: AccessibilityNodeInfo): Boolean {
        val b = bounds(node)
        return !b.isEmpty && b.centerY() < frame.top + frame.height() * .22 &&
          b.centerX() > frame.left + frame.width() * .55 &&
          b.width() <= frame.width() * .40 && b.height() <= frame.height() * .19 && !inScrollingList(node)
      }
      val results = mutableSetOf<AccessibilityNodeInfo>()
      for (label in plus) for (node in candidates(label)) {
        if (!inToolbar(node)) continue
        if (!node.contentDescription.buttonLabel(label) && !node.text.buttonLabel(label)) continue
        clickable(node)?.takeIf(::inToolbar)?.let(results::add)
      }
      return results
    }

    fun has(labels: List<String>) = labels.any { hits(it).isNotEmpty() }
    fun showingCode() = has(privateDisplay) && (has(payer) || has(wxMoney) || has(aliMoney)) && !editable && !has(composer)

    private fun clickable(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
      var cursor: AccessibilityNodeInfo? = node
      repeat(4) {
        val n = cursor ?: return null
        if (n.packageName?.toString() != pkg || n.windowId != root.windowId || !n.isVisibleToUser || !n.isEnabled || n.isPassword || n.isEditable) return null
        if (n.isClickable || AccessibilityNodeInfo.AccessibilityAction.ACTION_CLICK in n.actionList) return n
        cursor = n.parent
      }
      return null
    }

    fun targets(choice: Choice): Set<AccessibilityNodeInfo> = when (choice.step) {
      Step.PLUS -> toolbarControls()
      Step.ME -> navigation?.meControls.orEmpty()
      else -> if (choice.popup) popupTargets(choice.labels) else choice.labels.flatMap { hits(it) }.mapNotNull(::clickable).toSet()
    }

    fun blocked(): String? {
      val queue = ArrayDeque<AccessibilityNodeInfo>()
      queue.add(root)
      var visited = 0
      while (queue.isNotEmpty()) {
        val node = queue.removeFirst()
        if (node.packageName?.toString() != pkg) continue
        if (node.isVisibleToUser && node.isPassword) return "protected"
        if (node.isVisibleToUser && node.isEditable) editable = true
        if (++visited + node.childCount + queue.size > 768) return "tree_limit"
        for (i in 0 until node.childCount) node.getChild(i)?.let(queue::addLast)
      }
      return if (has(restricted)) "protected" else null
    }

    fun next(walletType: PayerWallet, after: Step, tryMe: Boolean): Choice? {
      if (walletType == PayerWallet.ALIPAY) {
        if (!has(home) || !has(aliMe) || !has(aliNav)) return null
        // The home tab can be present on other pages. Only a unique payer tile is eligible.
        if (has(homeTiles)) {
          if (has(aliMoney)) return Choice(Step.SHOW, aliMoney)
          if (has(payer)) return Choice(Step.SHOW, payer)
        }
        return Choice(Step.HOME, home).takeIf { after == Step.START }
      }
      val onHome = navigation != null
      if (!onHome && has(composer)) return Choice(Step.BACK, back).takeIf { after == Step.START }
      if (editable && has(back)) return null
      val canResume = after == Step.START && (onHome || standalonePopup())
      val onPlus = (after == Step.PLUS || canResume) && popupContainers.isNotEmpty()
      if (onPlus) {
        if (popupTargets(wxMoney).isNotEmpty()) return Choice(Step.SHOW, wxMoney, popup = true)
        if (popupTargets(payer).isNotEmpty()) return Choice(Step.SHOW, payer, popup = true)
        return null
      }
      if (onHome && (after == Step.START || after == Step.BACK)) {
        if (toolbarControls().size == 1) return Choice(Step.PLUS, plus)
        return Choice(Step.ME, me)
      }
      val onServices = !onHome && has(wallet) && (after == Step.SERVICES || has(services))
      if (onServices) {
        if (has(wxMoney)) return Choice(Step.SHOW, wxMoney)
        if (has(payer)) return Choice(Step.SHOW, payer)
      }
      if (after == Step.PLUS && onHome && tryMe && !onPlus) return Choice(Step.ME, me)
      if (!onHome || (after == Step.ME && navigation?.meSelected == true)) {
        // A profile exposes several independent sections. A single chat preview containing
        // "Services" while the tab is changing is insufficient evidence.
        val onProfile = has(services) && profile.count { hits(it).isNotEmpty() } >= 2
        if (onProfile) return Choice(Step.SERVICES, services)
      }
      return null
    }

    private fun standalonePopup(): Boolean {
      val display = Resources.getSystem().displayMetrics
      if (frame.width() > display.widthPixels * .72 || frame.height() > display.heightPixels * .72 ||
        frame.left < display.widthPixels * .26 || frame.top > display.heightPixels * .30) return false
      // For a fresh command, require independent actionable menu entries as well as the
      // compact popup bounds. Labels in an arbitrary activity do not qualify.
      val landmarks = plusMenu.map { names ->
        names.flatMap { name -> candidates(name).filter { node ->
          node.contentDescription.buttonLabel(name) || node.text.buttonLabel(name)
        } }.mapNotNull(::clickable).toSet()
      }
      return landmarks.count { it.isNotEmpty() } >= 2 && landmarks.flatten().toSet().size >= 2
    }

    // Some WeChat versions keep the chat list and the toolbar popup in one window.
    // Require two distinct menu landmarks to share a compact upper-right container.
    // A dedicated popup window exposes its own root and can legitimately contain a ListView.
    private fun popupParents(node: AccessibilityNodeInfo): Set<AccessibilityNodeInfo> {
      if (inScrollingList(node)) return emptySet()
      val parents = mutableSetOf<AccessibilityNodeInfo>()
      var cursor = node.parent
      repeat(14) {
        val n = cursor ?: return parents
        val b = bounds(n)
        if (!b.isEmpty && b.width() <= frame.width() * .70 && b.height() <= frame.height() * .70 &&
          b.centerX() >= frame.left + frame.width() * .55 && b.top < frame.top + frame.height() * .28) parents += n
        cursor = n.parent
      }
      return parents
    }

    private val popupContainers: Set<AccessibilityNodeInfo> by lazy {
      val onHome = navigation != null
      val votes = mutableMapOf<AccessibilityNodeInfo, Int>()
      for (landmarks in plusMenu) {
        val containers = mutableSetOf<AccessibilityNodeInfo>()
        for (label in landmarks) for (node in candidates(label)) {
          val parents = if (onHome) popupParents(node) else setOf(root)
          if (parents.isNotEmpty() && (node.contentDescription.buttonLabel(label) || node.text.buttonLabel(label))) containers.addAll(parents)
        }
        for (container in containers) votes[container] = (votes[container] ?: 0) + 1
      }
      votes.filterValues { it >= 2 }.keys
    }

    private fun popupTargets(labels: List<String>): Set<AccessibilityNodeInfo> {
      val targets = mutableSetOf<AccessibilityNodeInfo>()
      val containers = popupContainers
      if (containers.isEmpty()) return targets
      for (label in labels) for (node in candidates(label)) {
        if (root !in containers && popupParents(node).none { it in containers }) continue
        if (node.contentDescription.buttonLabel(label) || node.text.buttonLabel(label)) clickable(node)?.let(targets::add)
      }
      return targets
    }
  }
}

