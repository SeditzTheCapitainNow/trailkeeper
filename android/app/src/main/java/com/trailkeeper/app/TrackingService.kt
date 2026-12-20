package com.trailkeeper.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Foreground service that records GPS fixes while a hike is in progress,
 * including when the screen is off or another app is in front.
 */
class TrackingService : Service(), LocationListener {

    companion object {
        private const val TAG = "TrailKeeper"
        private const val CHANNEL_ID = "hike_recording"
        private const val NOTIFICATION_ID = 42
        private const val MIN_INTERVAL_MS = 2000L

        @Volatile
        var running = false
            private set
    }

    private var locationManager: LocationManager? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!goForeground()) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!running) startLocationUpdates()
        return START_STICKY
    }

    private fun goForeground(): Boolean {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Hike recording", NotificationManager.IMPORTANCE_LOW)
        )
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification: Notification = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("Recording hike")
            .setContentText("TrailKeeper is tracking your route")
            .setSmallIcon(R.drawable.ic_notification)
            .setOngoing(true)
            .setContentIntent(open)
            .build()
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (e: Exception) {
            // e.g. restarted by the system in the background without location access
            Log.w(TAG, "Could not start foreground tracking", e)
            false
        }
    }

    @SuppressLint("MissingPermission", "WakelockTimeout")
    private fun startLocationUpdates() {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
        if (!granted) {
            stopSelf()
            return
        }
        val lm = getSystemService(LocationManager::class.java)
        locationManager = lm
        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TrailKeeper:recording")
            .apply {
                setReferenceCounted(false)
                acquire(14 * 60 * 60 * 1000L) // safety cap: 14 hours
            }
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, MIN_INTERVAL_MS, 0f, this, Looper.getMainLooper())
            running = true
        } catch (e: Exception) {
            Log.e(TAG, "GPS unavailable", e)
            stopSelf()
        }
    }

    override fun onLocationChanged(location: Location) {
        try {
            TrackStore.append(this, location)
        } catch (e: Exception) {
            Log.e(TAG, "Could not save fix", e)
        }
    }

    // Older Android versions (API < 30) have no default implementations for these.
    override fun onProviderEnabled(provider: String) {}
    override fun onProviderDisabled(provider: String) {}

    @Deprecated("Deprecated in Android API 29")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}

    override fun onDestroy() {
        try {
            locationManager?.removeUpdates(this)
        } catch (_: Exception) {
        }
        wakeLock?.let { if (it.isHeld) it.release() }
        running = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
