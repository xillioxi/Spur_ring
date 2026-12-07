package com.suprring.yanqiang

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.suprring.MainActivity
import com.suprring.assistant.TranscriptOverlay

/** Keeps the process hosting the vendor Bluetooth connection available while the UI is paused. */
class RingAudioService : Service() {
    companion object {
        private const val CHANNEL = "ring_recording_sync"
        internal const val ADDRESS = "ringAddress"
        private var requested: String? = null
        private var awaitingRecovery: String? = null
        private var recoveryId = 0L
        private var instance: RingAudioService? = null

        @JvmStatic @Synchronized fun start(context: Context, address: String) {
            awaitingRecovery = null
            if (requested == address) return
            ContextCompat.startForegroundService(context, Intent(context, RingAudioService::class.java).putExtra(ADDRESS, address))
            requested = address
        }

        @JvmStatic @Synchronized fun claimRecovery(address: String, id: Long): Boolean =
            awaitingRecovery == address && requested == address && recoveryId == id

        @JvmStatic @Synchronized fun finishedRecovery(id: Long) {
            val service = instance ?: return
            service.main.post { service.complete(id) }
        }

        @JvmStatic @Synchronized fun retryLostConnection(address: String): Boolean {
            val service = instance ?: return false
            if (requested != address || awaitingRecovery != null) return false
            awaitingRecovery = address
            val id = ++recoveryId
            // Allow the vendor's disconnect and JS state callbacks to finish first.
            Handler(Looper.getMainLooper()).postDelayed({ service.launchRecovery(address, id) }, 1_500L)
            return true
        }

        @JvmStatic @Synchronized fun end() {
            requested = null
            awaitingRecovery = null
            instance?.stopSelf()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val reactHost get() = (application as ReactApplication).reactHost!!
    private var listener: ReactInstanceEventListener? = null
    private var taskContext: HeadlessJsTaskContext? = null
    private var taskNumber = 0
    private var runningRecovery = -1L
    private val watchdog = Runnable { complete(runningRecovery) }

    private fun clearTask() {
        main.removeCallbacks(watchdog)
        listener?.let { reactHost.removeReactInstanceEventListener(it) }
        listener = null
        taskContext?.let { if (it.isTaskRunning(taskNumber)) it.finishTask(taskNumber) }
        taskContext = null
        runningRecovery = -1
    }

    private fun complete(id: Long) {
        synchronized(Companion) {
            if (id != runningRecovery || instance !== this) return
            clearTask()
            if (id == recoveryId && awaitingRecovery != null) end()
        }
    }

    // Android may restore this connected-device service without ever creating an Activity.
    private fun launchRecovery(address: String, id: Long) {
        synchronized(Companion) {
            if (instance !== this || awaitingRecovery != address || recoveryId != id) return
            clearTask()
            runningRecovery = id
            main.postDelayed(watchdog, 100_000)
            fun dispatch(context: ReactContext) {
                if (runningRecovery != id) return
                listener?.let { reactHost.removeReactInstanceEventListener(it) }
                listener = null
                if (!claimRecovery(address, id)) { complete(id); return }
                val tasks = HeadlessJsTaskContext.getInstance(context)
                taskContext = tasks
                taskNumber = tasks.startTask(HeadlessJsTaskConfig("SpurRestoreRing", Arguments.createMap().apply {
                    putString("address", address)
                    putDouble("recovery", id.toDouble())
                }, 100_000, true))
            }
            try {
                val host = reactHost
                val ready = host.currentReactContext
                if (ready != null && ready.hasActiveReactInstance()) dispatch(ready)
                else {
                    listener = object : ReactInstanceEventListener {
                        override fun onReactContextInitialized(context: ReactContext) = dispatch(context)
                    }.also { host.addReactInstanceEventListener(it) }
                    host.start()
                }
            } catch (e: RuntimeException) {
                Log.w("SpurRingService", "Android could not restore the ring connection", e)
                complete(id)
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        TranscriptOverlay.initialize(applicationContext)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Ring recording sync", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val address = intent?.getStringExtra(ADDRESS)
        val restore = synchronized(Companion) {
            instance = this
            if (address == null || (requested != address && (requested != null || flags and START_FLAG_REDELIVERY == 0))) {
                if (requested == null) stopSelf(startId)
                return START_NOT_STICKY
            }
            if (requested == null) {
                requested = address
                awaitingRecovery = address
                ++recoveryId
            } else null
        }
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Spur ring connection")
            .setContentText("Your ring stays connected while you use other apps.")
            .setContentIntent(open).setOnlyAlertOnce(true).setOngoing(true).build()
        try {
            startForeground(2601, notification)
            if (restore != null && address != null) launchRecovery(address, restore)
        } catch (e: RuntimeException) {
            Log.w("SpurRingService", "Android could not keep the ring connection active", e)
            end()
            return START_NOT_STICKY
        }
        return START_REDELIVER_INTENT
    }

    override fun onDestroy() {
        clearTask()
        synchronized(Companion) { if (instance === this) instance = null }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
