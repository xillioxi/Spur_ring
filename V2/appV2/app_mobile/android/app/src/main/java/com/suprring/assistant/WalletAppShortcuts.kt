package com.suprring.assistant

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.LauncherApps
import android.content.pm.ShortcutInfo
import android.os.Build
import android.os.Process
import java.text.Normalizer
import java.util.Locale

internal object WalletAppShortcuts {
  private val payer = setOf("付款码", "付款碼", "支付码", "支付碼", "付钱码", "付錢碼",
    "出示付款码", "出示付款碼", "payment code", "pay code", "show payment code", "my payment code")
  private val payAndReceive = setOf("收付款", "付收款", "收/付款", "付/收款", "付钱/收钱", "付錢/收錢", "收付錢", "收付钱",
    "pay/receive", "pay/collect", "pay & receive", "pay & collect", "pay and receive", "pay and collect")

  // Only use the wallet publisher's static actions. A dynamic conversation or contact shortcut
  // could have been given the same display name by the user.
  fun openPaymentCode(context: Context, packageName: String, beforeStart: Runnable): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return false
    val launcher = context.getSystemService(LauncherApps::class.java) ?: return false
    val shortcuts = try {
      if (!launcher.hasShortcutHostPermission()) return false
      val query = LauncherApps.ShortcutQuery().setPackage(packageName)
        .setQueryFlags(LauncherApps.ShortcutQuery.FLAG_MATCH_MANIFEST)
      launcher.getShortcuts(query, Process.myUserHandle()).orEmpty()
    } catch (_: SecurityException) {
      return false
    } catch (_: IllegalStateException) {
      return false
    }
    val candidates = shortcuts.filter {
      it.`package` == packageName && it.userHandle == Process.myUserHandle() && it.isDeclaredInManifest && it.isEnabled
    }
    val explicit = candidates.filter { labelled(it, payer) }
    val matches = explicit.ifEmpty { candidates.filter { labelled(it, payAndReceive) } }
    val selected = matches.singleOrNull() ?: return false
    beforeStart.run()
    return try {
      launcher.startShortcut(selected, null, null)
      true
    } catch (_: ActivityNotFoundException) {
      false
    } catch (_: SecurityException) {
      false
    }
  }

  private fun labelled(shortcut: ShortcutInfo, accepted: Set<String>): Boolean =
    listOf(shortcut.shortLabel, shortcut.longLabel).any { label ->
      label != null && Normalizer.normalize(label, Normalizer.Form.NFKC).trim()
        .lowercase(Locale.ROOT).replace(Regex("\\s*/\\s*"), "/") in accepted
    }
}
