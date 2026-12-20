package com.trailkeeper.app

import android.content.Context
import android.util.Log
import com.garmin.android.connectiq.ConnectIQ
import com.garmin.android.connectiq.IQApp
import com.garmin.android.connectiq.IQDevice
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * Talks to the TrailKeeper watch app through Garmin Connect Mobile (Connect IQ Mobile SDK).
 * Incoming watch messages are queued as JSON for the web UI to poll.
 */
class WatchLink(private val context: Context) {
    companion object {
        private const val TAG = "TrailKeeperWatch"
        const val WATCH_APP_ID = "5c5d777fe3ca4697964cab6d028b5984"
    }

    private var ciq: ConnectIQ? = null
    @Volatile private var ready = false
    @Volatile private var lastError: String? = null
    @Volatile private var device: IQDevice? = null
    @Volatile private var appInstalled = false
    private val app = IQApp(WATCH_APP_ID)
    private val inbox = ConcurrentLinkedQueue<String>()

    fun start() {
        try {
            val c = ConnectIQ.getInstance(context, ConnectIQ.IQConnectType.WIRELESS)
            ciq = c
            c.initialize(context, false, object : ConnectIQ.ConnectIQListener {
                override fun onSdkReady() {
                    ready = true
                    lastError = null
                    refresh()
                }

                override fun onInitializeError(status: ConnectIQ.IQSdkErrorStatus) {
                    ready = false
                    lastError = status.name
                    Log.w(TAG, "Connect IQ init error: $status")
                }

                override fun onSdkShutDown() {
                    ready = false
                }
            })
        } catch (e: Exception) {
            lastError = e.message
            Log.e(TAG, "Connect IQ unavailable", e)
        }
    }

    fun stop() {
        try {
            ciq?.shutdown(context)
        } catch (_: Exception) {
        }
        ready = false
    }

    /** Find the paired watch and listen for messages from the TrailKeeper watch app. */
    fun refresh() {
        val c = ciq ?: return
        if (!ready) return
        try {
            val devices = c.knownDevices ?: emptyList()
            for (d in devices) {
                c.registerForDeviceEvents(d) { dev, status ->
                    if (status == IQDevice.IQDeviceStatus.CONNECTED) checkApp(dev)
                }
            }
            val connected = c.connectedDevices ?: emptyList()
            val d = connected.firstOrNull() ?: devices.firstOrNull()
            device = d
            if (d != null) checkApp(d)
        } catch (e: Exception) {
            lastError = e.message
            Log.e(TAG, "refresh failed", e)
        }
    }

    private fun checkApp(d: IQDevice) {
        val c = ciq ?: return
        try {
            c.getApplicationInfo(WATCH_APP_ID, d, object : ConnectIQ.IQApplicationInfoListener {
                override fun onApplicationInfoReceived(info: IQApp) {
                    device = d
                    appInstalled = true
                    listen(d)
                }

                override fun onApplicationNotInstalled(applicationId: String) {
                    appInstalled = false
                }
            })
        } catch (e: Exception) {
            Log.e(TAG, "app info failed", e)
        }
    }

    private fun listen(d: IQDevice) {
        val c = ciq ?: return
        try {
            c.registerForAppEvents(d, app) { _, _, message, status ->
                if (status == ConnectIQ.IQMessageStatus.SUCCESS) {
                    for (m in message) inbox.add(toJson(m).toString())
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "listen failed", e)
        }
    }

    fun status(): String {
        val d = device
        val connected = try {
            d != null && ciq?.getDeviceStatus(d) == IQDevice.IQDeviceStatus.CONNECTED
        } catch (_: Exception) {
            false
        }
        return JSONObject()
            .put("ready", ready)
            .put("error", lastError ?: JSONObject.NULL)
            .put("device", d?.friendlyName ?: JSONObject.NULL)
            .put("connected", connected)
            .put("appInstalled", appInstalled)
            .toString()
    }

    /** All messages received since the last poll, as a JSON array. */
    fun poll(): String {
        val out = JSONArray()
        while (true) {
            val m = inbox.poll() ?: break
            out.put(JSONObject(m))
        }
        return out.toString()
    }

    /** Send a JSON object to the watch app (delivered when the watch app is open). */
    fun send(json: String): Boolean {
        val c = ciq ?: return false
        val d = device ?: return false
        return try {
            c.sendMessage(d, app, fromJson(JSONObject(json))) { _, _, status ->
                if (status != ConnectIQ.IQMessageStatus.SUCCESS) Log.w(TAG, "send: $status")
            }
            true
        } catch (e: Exception) {
            Log.e(TAG, "send failed", e)
            false
        }
    }

    private fun toJson(v: Any?): Any = when (v) {
        null -> JSONObject.NULL
        is Map<*, *> -> JSONObject().also { o -> v.forEach { (k, x) -> o.put(k.toString(), toJson(x)) } }
        is List<*> -> JSONArray().also { a -> v.forEach { a.put(toJson(it)) } }
        is Float -> v.toDouble()
        else -> v
    }

    private fun fromJson(v: Any?): Any? = when (v) {
        null, JSONObject.NULL -> null
        is JSONObject -> HashMap<String, Any?>().also { m -> v.keys().forEach { k -> m[k] = fromJson(v.get(k)) } }
        is JSONArray -> ArrayList<Any?>().also { l -> for (i in 0 until v.length()) l.add(fromJson(v.get(i))) }
        is Double -> v.toFloat()   // watch app stores coordinates as Float
        else -> v
    }
}
