package com.suprring.yanqiang

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.suprring.MainActivity
import com.suprring.R
import java.io.File

internal object RingMessageNotifications {
    private const val CHANNEL = "ring_voice_messages"
    private const val NOTICE = 2602
    private const val DELETED = "deleted_ring_message_notifications"

    @JvmStatic fun received(context: Context, file: File) {
        try {
            if (context.getSharedPreferences(DELETED, Context.MODE_PRIVATE).contains(file.name)) return
            if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context,
                    Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
            val manager = NotificationManagerCompat.from(context)
            if (!manager.areNotificationsEnabled()) return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                manager.createNotificationChannel(NotificationChannel(CHANNEL, "Ring voice messages",
                    NotificationManager.IMPORTANCE_HIGH))
            }
            val target = Uri.Builder().scheme("spur-ring").authority("memory")
                .appendPath("recordings").appendPath("file://" + file.absolutePath).build()
            val open = Intent(Intent.ACTION_VIEW, target, context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val tap = PendingIntent.getActivity(context, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_ring_voice_message)
                .setContentTitle("New ring voice message")
                .setContentText("Saved to Recordings. Tap to open.")
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setOnlyAlertOnce(true).setAutoCancel(true).setContentIntent(tap).build()
            manager.notify(file.name, NOTICE, notification)
        } catch (e: RuntimeException) {
            Log.w("RingMessageNotifications", "Unable to display recording notification", e)
        }
    }

    @JvmStatic fun removed(context: Context, file: File) {
        if (!file.extension.equals("ogg", ignoreCase = true)) return
        context.getSharedPreferences(DELETED, Context.MODE_PRIVATE).edit().putBoolean(file.name, true).apply()
        NotificationManagerCompat.from(context).cancel(file.name, NOTICE)
    }
}
