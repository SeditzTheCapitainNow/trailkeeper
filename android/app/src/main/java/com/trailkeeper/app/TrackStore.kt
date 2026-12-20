package com.trailkeeper.app

import android.content.Context
import android.location.Location
import java.io.File
import java.io.FileWriter

/**
 * The in-progress hike's GPS fixes, kept in a small CSV file so nothing is lost
 * if the app is closed or the phone kills the UI during a long hike.
 * Line format: epochMillis,lat,lon,altitudeMeters,accuracyMeters
 */
object TrackStore {
    private const val FILE_NAME = "track_current.csv"
    private val lock = Any()

    private fun file(ctx: Context) = File(ctx.filesDir, FILE_NAME)

    fun append(ctx: Context, loc: Location) {
        val alt = if (loc.hasAltitude()) "%.1f".format(java.util.Locale.US, loc.altitude) else ""
        val acc = if (loc.hasAccuracy()) "%.1f".format(java.util.Locale.US, loc.accuracy) else ""
        val line = "${loc.time},${"%.7f".format(java.util.Locale.US, loc.latitude)}," +
            "${"%.7f".format(java.util.Locale.US, loc.longitude)},$alt,$acc\n"
        synchronized(lock) {
            FileWriter(file(ctx), true).use { it.write(line) }
        }
    }

    /** Fixes from index [from] onward, as a JSON array of [t, lat, lon, alt|null, acc|null]. */
    fun readJson(ctx: Context, from: Int): String {
        val lines = synchronized(lock) {
            val f = file(ctx)
            if (!f.exists()) return "[]"
            f.readLines()
        }
        val sb = StringBuilder("[")
        var first = true
        for (i in from.coerceAtLeast(0) until lines.size) {
            val p = lines[i].split(',')
            if (p.size < 5 || p[0].isEmpty()) continue
            if (!first) sb.append(',')
            first = false
            sb.append('[').append(p[0]).append(',').append(p[1]).append(',').append(p[2]).append(',')
                .append(p[3].ifEmpty { "null" }).append(',').append(p[4].ifEmpty { "null" }).append(']')
        }
        return sb.append(']').toString()
    }

    fun clear(ctx: Context) {
        synchronized(lock) { file(ctx).delete() }
    }
}
