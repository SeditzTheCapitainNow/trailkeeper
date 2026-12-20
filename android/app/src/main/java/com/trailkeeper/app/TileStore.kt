package com.trailkeeper.app

import android.content.Context
import android.webkit.WebResourceResponse
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Permanent on-device cache of USGS National Map tiles (public domain).
 * The web UI loads tiles from /tiles/<layer>/<z>/<x>/<y>; they are served from
 * disk when present, otherwise downloaded once and kept for offline use.
 */
class TileStore(context: Context) {
    private val root = File(context.filesDir, "tiles")
    private val pool = Executors.newFixedThreadPool(2)
    private val total = AtomicInteger(0)
    private val done = AtomicInteger(0)
    private val failed = AtomicInteger(0)

    @Volatile
    private var lastNetworkFailure = 0L

    private val services = mapOf(
        "topo" to "USGSTopo",
        "imagery" to "USGSImageryOnly",
    )

    private fun tileFile(layer: String, z: Int, x: Int, y: Int) = File(root, "$layer/$z/$x/$y")

    private fun tileUrl(layer: String, z: Int, x: Int, y: Int) =
        "https://basemap.nationalmap.gov/arcgis/rest/services/${services[layer]}/MapServer/tile/$z/$y/$x"

    /** Called from WebView's request thread (not the UI thread), so blocking I/O is fine. */
    fun serve(path: String): WebResourceResponse {
        val p = path.trim('/').split('/')
        if (p.size != 5 || p[0] != "tiles" || services[p[1]] == null) return notFound()
        val layer = p[1]
        val z = p[2].toIntOrNull() ?: return notFound()
        val x = p[3].toIntOrNull() ?: return notFound()
        val y = p[4].toIntOrNull() ?: return notFound()
        val f = tileFile(layer, z, x, y)
        if (!f.exists()) {
            // when offline, don't make every missing tile wait for a network timeout
            if (System.currentTimeMillis() - lastNetworkFailure < 20_000) return notFound()
            download(layer, z, x, y, f)
        }
        if (!f.exists()) return notFound()
        val response = WebResourceResponse(mimeOf(f), null, FileInputStream(f))
        response.responseHeaders = mapOf("Cache-Control" to "max-age=604800")
        return response
    }

    private fun download(layer: String, z: Int, x: Int, y: Int, f: File): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(tileUrl(layer, z, x, y)).openConnection() as HttpURLConnection
            conn.connectTimeout = 8000
            conn.readTimeout = 15000
            conn.setRequestProperty("User-Agent", "TrailKeeper/1.0 (personal hiking app)")
            if (conn.responseCode != 200) return false
            val type = conn.contentType ?: ""
            if (!type.startsWith("image")) return false
            f.parentFile?.mkdirs()
            val tmp = File(f.path + ".part")
            conn.inputStream.use { input -> tmp.outputStream().use { input.copyTo(it) } }
            tmp.renameTo(f)
        } catch (e: java.io.IOException) {
            lastNetworkFailure = System.currentTimeMillis()
            false
        } catch (e: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }

    /** json: {"layers":["topo"],"tiles":[[z,x,y],...]} — downloads in the background. */
    fun prefetch(json: String) {
        val obj = JSONObject(json)
        val layers = obj.getJSONArray("layers")
        val tiles = obj.getJSONArray("tiles")
        synchronized(this) {
            if (done.get() + failed.get() >= total.get()) {
                total.set(0); done.set(0); failed.set(0)
            }
            total.addAndGet(layers.length() * tiles.length())
        }
        lastNetworkFailure = 0
        for (li in 0 until layers.length()) {
            val layer = layers.getString(li)
            if (services[layer] == null) {
                failed.addAndGet(tiles.length())
                continue
            }
            for (i in 0 until tiles.length()) {
                val t = tiles.getJSONArray(i)
                val z = t.getInt(0)
                val x = t.getInt(1)
                val y = t.getInt(2)
                pool.execute {
                    val f = tileFile(layer, z, x, y)
                    if (f.exists() || download(layer, z, x, y, f)) done.incrementAndGet() else failed.incrementAndGet()
                }
            }
        }
    }

    fun status(): String {
        val t = total.get()
        val d = done.get()
        val fl = failed.get()
        return JSONObject()
            .put("total", t)
            .put("done", d)
            .put("failed", fl)
            .put("running", d + fl < t)
            .toString()
    }

    fun info(): String {
        var count = 0
        var bytes = 0L
        if (root.exists()) {
            root.walkTopDown().filter { it.isFile }.forEach { count++; bytes += it.length() }
        }
        return "$count tiles, ${bytes / (1024 * 1024)} MB"
    }

    private fun mimeOf(f: File): String {
        val head = ByteArray(4)
        FileInputStream(f).use { it.read(head) }
        return when {
            head[0] == 0x89.toByte() && head[1] == 'P'.code.toByte() -> "image/png"
            head[0] == 0xFF.toByte() && head[1] == 0xD8.toByte() -> "image/jpeg"
            else -> "image/png"
        }
    }

    private fun notFound() = WebResourceResponse(
        "text/plain", "utf-8", 404, "Not Found",
        mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0))
    )
}
