package com.suprring.devices

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.Base64
import android.util.LruCache
import java.io.ByteArrayOutputStream
import kotlin.math.roundToInt

internal class LauncherIcons(private val context: Context) {
  private val images = object : LruCache<String, String>(2 * 1024 * 1024) {
    override fun sizeOf(key: String, value: String) = value.length * 2
  }

  @Suppress("DEPRECATION")
  fun read(packageName: String): String? {
    if (packageName.isBlank() || packageName.length > 255) return null
    val manager = context.packageManager
    val entry = manager.launcherActivities(packageName).firstOrNull { it.activityInfo.packageName == packageName } ?: return null
    val activity = entry.activityInfo
    val app = activity.applicationInfo
    val iconId = entry.iconResource
    // An app without declared artwork would otherwise yield Android's generic default icon.
    if (iconId == 0 && app.icon == 0) return null
    val version = manager.getPackageInfo(packageName, 0).lastUpdateTime
    val key = listOf(packageName, activity.name, iconId, version, context.resources.configuration.hashCode()).joinToString(":")
    images.get(key)?.let { return it }
    val drawable = entry.loadIcon(manager) ?: app.loadIcon(manager) ?: return null

    // Draw Android's drawable itself so adaptive masks, vectors and transparent padding survive.
    val size = 144
    val width = drawable.intrinsicWidth.takeIf { it > 0 } ?: size
    val height = drawable.intrinsicHeight.takeIf { it > 0 } ?: size
    val scale = size.toFloat() / maxOf(width, height)
    val drawWidth = (width * scale).roundToInt().coerceIn(1, size)
    val drawHeight = (height * scale).roundToInt().coerceIn(1, size)
    val left = (size - drawWidth) / 2
    val top = (size - drawHeight) / 2
    val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    try {
      drawable.setBounds(left, top, left + drawWidth, top + drawHeight)
      drawable.draw(Canvas(bitmap))
      val bytes = ByteArrayOutputStream()
      if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)) return null
      return ("data:image/png;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
        .also { images.put(key, it) }
    } finally {
      bitmap.recycle()
    }
  }
}
