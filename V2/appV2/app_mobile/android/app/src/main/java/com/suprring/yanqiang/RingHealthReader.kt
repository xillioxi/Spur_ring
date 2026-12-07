package com.suprring.yanqiang

import android.os.Handler
import android.os.Looper
import com.eiot.ringsdk.Constant
import com.eiot.ringsdk.ServiceSdkCommandV2
import com.eiot.ringsdk.bean.HealthDataBean
import com.eiot.ringsdk.callback.HealthDataCallback
import com.eiot.ringsdk.measure.MeasureResult
import com.eiot.ringsdk.measure.MeasureResultCallback
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.WritableMap
import java.util.Calendar

/** The SDK uses a shared callback slot per command. Serialize reads across Health screens. */
internal class RingHealthReader {
    private val main = Handler(Looper.getMainLooper())
    private val sdk = ServiceSdkCommandV2
    private var device: String? = null
    private var serial = 0L
    private var pending: Promise? = null
    private var measuring = 0
    private var timeout: Runnable? = null

    @Synchronized fun connection(address: String?) {
        if (device != address) {
            device = address
            reject("HEALTH_DISCONNECTED", "The ring connection changed. Refresh to read your data.")
        }
    }

    @Synchronized fun read(address: String, kind: String, date: Long, promise: Promise) {
        if (!address.equals(device, ignoreCase = true)) {
            promise.reject("HEALTH_DISCONNECTED", "Connect your ring first.")
            return
        }
        if (pending != null) {
            promise.reject("HEALTH_BUSY", "The ring is reading data. Try again shortly.")
            return
        }
        val id = ++serial
        pending = promise
        measuring = when (kind) {
            "hr" -> 1
            "oxygen" -> 2
            "temp" -> 6
            "stress" -> 9
            else -> 0
        }
        timeout = Runnable {
            synchronized(this) {
                if (id == serial && pending != null) {
                    val type = measuring
                    reject("HEALTH_TIMEOUT", "No response from the ring. Check the fit and connection, then try again.")
                    if (type != 0) runCatching {
                        sdk.instantMeasurement(type, 2, object : MeasureResultCallback {
                            override fun measureResult(bean: MeasureResult) {}
                        })
                    }
                }
            }
        }.also { main.postDelayed(it, if (measuring == 0) 30000L else 90000L) }
        try {
            when (kind) {
                "vitals" -> history(id, address, date)
                "sleep" -> sleep(id, address, date)
                "activity" -> sdk.getStepData { steps, kcal, distance ->
                    complete(id, Arguments.createMap().apply {
                        if (steps >= 0) putInt("steps", steps)
                        if (kcal.isFinite() && kcal >= 0) putDouble("calories", kcal.toDouble())
                        if (distance >= 0) putInt("distance", distance)
                    })
                }
                else -> if (measuring != 0) measure(id, measuring, kind)
                        else reject("HEALTH_UNKNOWN", "Unknown health metric.")
            }
        } catch (error: Exception) {
            reject("HEALTH_FAILED", "Couldn’t read data from the ring. Try again.")
        }
    }

    private fun history(id: Long, address: String, date: Long) {
        val nextDay = Calendar.getInstance().apply { timeInMillis = date; add(Calendar.DATE, 1) }.timeInMillis
        val rows = sortedMapOf<Long, WritableMap>(reverseOrder())
        sdk.getHealthData(date, object : HealthDataCallback {
            override fun onReceive(batch: MutableList<HealthDataBean>) {
                synchronized(this@RingHealthReader) {
                    if (id != serial || pending == null) return
                    for (r in batch) {
                        if (r.time !in date until nextDay || !address.equals(r.device, true)) continue
                        val item = rows.getOrPut(r.time) { Arguments.createMap().apply { putDouble("time", r.time.toDouble()) } }
                        if (r.hr in 1..250) item.putInt("hr", r.hr)
                        if (r.hrv in 1..200) item.putInt("hrv", r.hrv)
                        if (r.bo in 1..100) item.putInt("oxygen", r.bo)
                        if (r.stress in 1..100) item.putInt("stress", r.stress)
                        if (r.temp > 0 && r.temp < 100) item.putDouble("temp", r.temp.toDouble())
                    }
                }
            }
            override fun onFinish(time: Long) {
                synchronized(this@RingHealthReader) {
                    if (id != serial || pending == null) return
                    val output = Arguments.createArray()
                    for (row in rows.values) {
                        if (row.toHashMap().size > 1) output.pushMap(row)
                    }
                    rows.clear()
                    complete(id, output)
                }
            }
        })
    }

    private fun sleep(id: Long, address: String, date: Long) {
        val nextDay = Calendar.getInstance().apply { timeInMillis = date; add(Calendar.DATE, 1) }.timeInMillis
        sdk.getSleepData(date) { records ->
            val result = Arguments.createArray()
            for (r in records.sortedByDescending { it.startTime }) {
                if (r.date !in date until nextDay || !address.equals(r.device, true) ||
                    r.startTime <= 0 || r.endTime <= r.startTime) continue
                result.pushMap(Arguments.createMap().apply {
                    putDouble("start", r.startTime.toDouble())
                    putDouble("end", r.endTime.toDouble())
                    putBoolean("nap", r.sleepType == Constant.SLEEP_NAP)
                    putInt("minutes", r.totalDuration)
                    putInt("deep", r.deepDuration)
                    putInt("light", r.lightDuration)
                    putInt("rem", r.remDuration)
                    putInt("awake", r.awakeDuration)
                })
            }
            complete(id, result)
        }
    }

    private fun measure(id: Long, type: Int, kind: String) {
        sdk.instantMeasurement(type, 1, object : MeasureResultCallback {
            override fun measureResult(bean: MeasureResult) = acceptMeasurement(id, type, kind, bean)
        })
    }

    @Synchronized private fun acceptMeasurement(id: Long, type: Int, kind: String, r: MeasureResult) {
        if (id != serial || pending == null || (r.type > 0 && r.type != type)) return
        val value = when (kind) {
            "hr" -> r.heartrate.takeIf { it in 1..250 }?.toDouble()
            "oxygen" -> r.bloodoxygen.takeIf { it in 1..100 }?.toDouble()
            "stress" -> r.stress.takeIf { it in 1..100 }?.toDouble()
            else -> r.bodytemp.takeIf { it > 0 && it < 100 }?.toDouble()
        }
        if (!r.result || value == null) {
            reject("HEALTH_NO_READING", "No reading received. Check that your ring supports this measurement and keep your finger still.")
        } else {
            complete(id, Arguments.createMap().apply {
                putDouble(kind, value)
                putDouble("time", r.time.toDouble())
            })
        }
    }

    @Synchronized private fun complete(id: Long, value: Any) {
        if (id == serial) takePromise()?.resolve(value)
    }

    private fun reject(code: String, message: String) = takePromise()?.reject(code, message)

    private fun takePromise(): Promise? {
        timeout?.let { main.removeCallbacks(it) }
        timeout = null
        measuring = 0
        return pending.also { pending = null }
    }
}
