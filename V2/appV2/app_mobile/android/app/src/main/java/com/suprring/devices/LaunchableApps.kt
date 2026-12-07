package com.suprring.devices

import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo

@Suppress("DEPRECATION")
internal fun PackageManager.launcherActivities(packageName: String? = null): List<ResolveInfo> =
  queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(packageName), 0)
