package com.suprring.yanqiang

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.common.LifecycleState
import com.suprring.MainActivity

/** Started by the visible Arm button. The microphone itself opens only on a ring press. */
class SpurPhoneMicService : Service() {
    companion object {
        private const val CHANNEL = "spur_ring_phone_mic"
        private const val NOTIFICATION = 2602
        private const val STOP = "com.suprring.STOP_RING_PHONE_MIC"
        private val main = Handler(Looper.getMainLooper())
        @Volatile private var active: SpurPhoneMicService? = null
        private var owner: PhoneRingAudio? = null
        private var pending: Promise? = null

        fun armed() = active != null

        fun arm(context: ReactApplicationContext, recorder: PhoneRingAudio, promise: Promise) {
            main.post {
                if (active != null && owner === recorder) { promise.resolve(true); return@post }
                if (context.lifecycleState != LifecycleState.RESUMED ||
                    context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    promise.reject("PHONE_MIC_PERMISSION", "Open Spur and allow Microphone access to arm phone dictation.")
                    return@post
                }
                if (pending != null || active != null) {
                    promise.reject("PHONE_MIC_BUSY", "The phone microphone service is changing state. Try again.")
                    return@post
                }
                owner = recorder
                pending = promise
                try {
                    ContextCompat.startForegroundService(context, Intent(context, SpurPhoneMicService::class.java))
                } catch (e: RuntimeException) {
                    owner = null
                    pending = null
                    promise.reject("PHONE_MIC_START", "Android could not arm phone dictation. Open Spur and try again.", e)
                }
            }
        }

        fun disarm(recorder: PhoneRingAudio, promise: Promise? = null) {
            // Stop current capture even if the service's main-thread teardown is queued.
            recorder.cancel("Phone dictation was disarmed.")
            main.post {
                if (owner === recorder) {
                    pending?.reject("PHONE_MIC_STOPPED", "Phone dictation was disarmed.")
                    pending = null
                    owner = null
                    active?.stopSelf()
                    active = null
                }
                promise?.resolve(false)
            }
        }

        fun recording(value: Boolean) {
            main.post {
                val service = active ?: return@post
                try { service.show(value, false) }
                catch (_: SecurityException) { owner?.let { disarm(it) }; service.stopSelf() }
            }
        }
    }

    private fun show(recording: Boolean, promote: Boolean) {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val stop = PendingIntent.getService(this, 0, Intent(this, SpurPhoneMicService::class.java).setAction(STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(if (recording) "Recording with the phone microphone" else "Ring-triggered phone microphone is armed")
            .setContentText(if (recording) "Release the ring to finish." else "Press the connected ring to start dictation.")
            .setContentIntent(open).addAction(0, "Disarm", stop).setOngoing(true).setOnlyAlertOnce(true).build()
        if (!promote) getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification)
        else if (Build.VERSION.SDK_INT >= 30) startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        else startForeground(NOTIFICATION, notification)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val recorder = owner
        if (intent?.action == STOP || recorder == null) {
            if (recorder != null) disarm(recorder)
            stopSelf(startId)
            return START_NOT_STICKY
        }
        try {
            if (Build.VERSION.SDK_INT >= 26)
                getSystemService(NotificationManager::class.java).createNotificationChannel(
                    NotificationChannel(CHANNEL, "Phone microphone dictation", NotificationManager.IMPORTANCE_LOW))
            show(false, true)
            active = this
            pending?.resolve(true)
        } catch (e: RuntimeException) {
            pending?.reject("PHONE_MIC_START", "Android could not arm phone dictation. Open Spur and try again.", e)
            owner = null
            stopSelf(startId)
        } finally { pending = null }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (active === this) {
            active = null
            owner?.cancel("Android stopped phone dictation.")
            owner = null
        }
        super.onDestroy()
    }
    override fun onBind(intent: Intent?): IBinder? = null
}
