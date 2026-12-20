package com.trailkeeper.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.File

class MainActivity : ComponentActivity() {

    companion object {
        private const val TAG = "TrailKeeper"
        private const val PREFS = "trailkeeper.ui"
        private const val HOST = "appassets.androidplatform.net"
        private const val START_URL = "https://$HOST/assets/web/index.html"
    }

    private lateinit var webView: WebView
    private lateinit var tiles: TileStore
    private lateinit var watch: WatchLink
    private lateinit var assetLoader: WebViewAssetLoader
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pageLoaded = false

    @Volatile
    private var pendingShare: String? = null

    private val fileChooser =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = fileCallback ?: return@registerForActivityResult
            fileCallback = null
            val uris = mutableListOf<Uri>()
            val data = result.data
            if (result.resultCode == RESULT_OK && data != null) {
                val clip = data.clipData
                if (clip != null) {
                    for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
                } else {
                    data.data?.let { uris.add(it) }
                }
            }
            callback.onReceiveValue(uris.toTypedArray())
        }

    private val permissionRequest =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        tiles = TileStore(this)
        watch = WatchLink(this).also { it.start() }
        assetLoader = WebViewAssetLoader.Builder()
            .setDomain(HOST)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this)
        // last theme colors, so there's no light flash before the page loads
        getSharedPreferences(PREFS, MODE_PRIVATE).let { p ->
            val bg = p.getInt("bg", Color.parseColor("#F4F2EC"))
            window.setBackgroundDrawable(ColorDrawable(bg))
            webView.setBackgroundColor(bg)
            applyBars(p.getInt("bar", Color.parseColor("#1F3D2B")), p.getInt("nav", Color.WHITE))
        }
        setContentView(webView)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW // http:// home server from the https app page
            setSupportZoom(false)
            setGeolocationEnabled(true) // "my location" button on the trail map
        }
        webView.addJavascriptInterface(Bridge(), "Android")
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val url = request.url
                if (url.host == HOST && url.path?.startsWith("/tiles/") == true) {
                    return tiles.serve(url.path ?: "")
                }
                return assetLoader.shouldInterceptRequest(url)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == HOST) return false
                // AllTrails pages and other links open in the browser / AllTrails app
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                } catch (_: ActivityNotFoundException) {
                }
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                pageLoaded = true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                fileCallback?.onReceiveValue(arrayOf())
                fileCallback = filePathCallback
                val accept = params.acceptTypes.filter { it.isNotBlank() }
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (accept.size == 1 && accept[0].contains('/')) accept[0] else "*/*"
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }
                return try {
                    fileChooser.launch(intent)
                    true
                } catch (e: ActivityNotFoundException) {
                    fileCallback = null
                    false
                }
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String,
                callback: GeolocationPermissions.Callback
            ) {
                val granted = hasLocationPermission()
                if (!granted) runOnUiThread { requestPermissionsIfNeeded() }
                callback.invoke(origin, granted, false)
            }

            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(TAG, "js: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                return true
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.handleBack ? window.handleBack() : false") { result ->
                    if (result != "true") moveTaskToBack(true)
                }
            }
        })

        handleIntent(intent)
        if (savedInstanceState != null) webView.restoreState(savedInstanceState)
        if (webView.url == null) webView.loadUrl(START_URL)
        requestPermissionsIfNeeded()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // phone switched light/dark: let the page re-theme if it's on Auto
        if (pageLoaded) webView.evaluateJavascript("window.onSystemDark && window.onSystemDark()", null)
    }

    private fun isNight() =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun isLight(c: Int): Boolean {
        val l = (0.299 * Color.red(c) + 0.587 * Color.green(c) + 0.114 * Color.blue(c)) / 255.0
        return l > 0.6
    }

    @Suppress("DEPRECATION")
    private fun applyBars(bar: Int, nav: Int) {
        window.statusBarColor = bar
        window.navigationBarColor = nav
        var flags = window.decorView.systemUiVisibility and
            (View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR).inv()
        if (isLight(bar)) flags = flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        if (isLight(nav)) flags = flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        window.decorView.systemUiVisibility = flags
    }

    override fun onDestroy() {
        watch.stop()
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun hasLocationPermission() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    private fun requestPermissionsIfNeeded() {
        val wanted = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        if (Build.VERSION.SDK_INT >= 33) wanted.add(Manifest.permission.POST_NOTIFICATIONS)
        val missing = wanted.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) permissionRequest.launch(missing.toTypedArray())
    }

    // ---------------------------------------------------------------- shares from other apps
    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val out = JSONObject()
        when (intent.action) {
            Intent.ACTION_SEND -> {
                val stream: Uri? = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (stream != null) {
                    readText(stream)?.let { if (looksLikeGpx(it)) out.put("gpx", it) else out.put("text", it) }
                } else {
                    val text = intent.getStringExtra(Intent.EXTRA_TEXT)
                    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
                    if (text != null) out.put("text", if (subject != null && !text.contains(subject)) "$subject\n$text" else text)
                }
            }
            Intent.ACTION_VIEW -> intent.data?.let { uri -> readText(uri)?.let { out.put("gpx", it) } }
        }
        if (out.length() == 0) return
        pendingShare = out.toString()
        // consume it so a rotation / restart doesn't re-import
        intent.action = Intent.ACTION_MAIN
        if (pageLoaded) webView.evaluateJavascript("window.onAndroidShare && window.onAndroidShare()", null)
    }

    private fun readText(uri: Uri): String? = try {
        contentResolver.openInputStream(uri)?.use { input ->
            val bytes = input.readBytes()
            if (bytes.size > 30 * 1024 * 1024) null else String(bytes, Charsets.UTF_8)
        }
    } catch (e: Exception) {
        Log.w(TAG, "Could not read shared file", e)
        null
    }

    private fun looksLikeGpx(text: String) = text.trimStart().let { it.startsWith("<?xml") || it.startsWith("<gpx") }

    // ---------------------------------------------------------------- JS bridge
    inner class Bridge {
        @JavascriptInterface
        fun systemDark(): Boolean = isNight()

        @JavascriptInterface
        fun setSystemBars(bar: String, nav: String, bg: String) {
            val b = parse(bar) ?: return
            val n = parse(nav) ?: return
            val g = parse(bg) ?: return
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putInt("bar", b).putInt("nav", n).putInt("bg", g).apply()
            runOnUiThread {
                applyBars(b, n)
                window.setBackgroundDrawable(ColorDrawable(g))
                webView.setBackgroundColor(g)
            }
        }

        private fun parse(c: String): Int? = try { Color.parseColor(c) } catch (_: IllegalArgumentException) { null }

        @JavascriptInterface
        fun startTracking(): Boolean {
            if (!hasLocationPermission()) {
                runOnUiThread { requestPermissionsIfNeeded() }
                return false
            }
            val intent = Intent(this@MainActivity, TrackingService::class.java)
            ContextCompat.startForegroundService(this@MainActivity, intent)
            return true
        }

        @JavascriptInterface
        fun stopTracking() {
            stopService(Intent(this@MainActivity, TrackingService::class.java))
        }

        @JavascriptInterface
        fun isTracking(): Boolean = TrackingService.running

        @JavascriptInterface
        fun getFixes(from: Int): String = TrackStore.readJson(this@MainActivity, from)

        @JavascriptInterface
        fun clearTrack() {
            if (!TrackingService.running) TrackStore.clear(this@MainActivity)
        }

        @JavascriptInterface
        fun setKeepScreenOn(on: Boolean) {
            runOnUiThread {
                if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }

        @JavascriptInterface
        fun vibrate(ms: Int) {
            @Suppress("DEPRECATION")
            val v = getSystemService(Vibrator::class.java) ?: return
            v.vibrate(VibrationEffect.createOneShot(ms.toLong().coerceIn(10, 3000), VibrationEffect.DEFAULT_AMPLITUDE))
        }

        @JavascriptInterface
        fun prefetchTiles(json: String) {
            try {
                tiles.prefetch(json)
            } catch (e: Exception) {
                Log.e(TAG, "prefetch failed", e)
            }
        }

        @JavascriptInterface
        fun prefetchStatus(): String = tiles.status()

        @JavascriptInterface
        fun tileCacheInfo(): String = tiles.info()

        /** Share a text file (e.g. a .gpx) plus a message through the Android share sheet. */
        @JavascriptInterface
        fun shareFile(fileName: String, mime: String, content: String, text: String, subject: String) {
            try {
                val dir = File(cacheDir, "shared").apply { mkdirs() }
                val safeName = fileName.replace(Regex("[^A-Za-z0-9 ._-]"), "").trim().ifEmpty { "trail.gpx" }
                val file = File(dir, safeName)
                file.writeText(content)
                val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", file)
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = mime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_TEXT, text)
                    putExtra(Intent.EXTRA_SUBJECT, subject)
                    clipData = ClipData.newRawUri(safeName, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                runOnUiThread { startActivity(Intent.createChooser(send, "Share $subject")) }
            } catch (e: Exception) {
                Log.e(TAG, "share failed", e)
            }
        }

        // ---- Sharing several photos: the page streams each one in base64 chunks, then asks
        // for the share sheet (Messages, Gmail, Google Drive, Google Photos, Nearby Share…).
        private val shareDir get() = File(cacheDir, "shared/photos")
        private val sharePending = mutableListOf<Pair<File, String>>()

        @JavascriptInterface
        fun shareBegin() {
            synchronized(sharePending) {
                sharePending.clear()
                shareDir.deleteRecursively()
                shareDir.mkdirs()
            }
        }

        private fun shareTarget(name: String): File =
            File(shareDir, name.replace(Regex("[^A-Za-z0-9 ._-]"), "").trim().ifEmpty { "photo.jpg" })

        @JavascriptInterface
        fun shareChunk(name: String, base64: String, first: Boolean) {
            try {
                val f = shareTarget(name)
                val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                java.io.FileOutputStream(f, !first).use { it.write(bytes) }
            } catch (e: Exception) {
                Log.e(TAG, "share chunk failed", e)
            }
        }

        @JavascriptInterface
        fun shareAdd(name: String, mime: String) {
            val f = shareTarget(name)
            if (f.exists() && f.length() > 0) synchronized(sharePending) { sharePending.add(f to mime.ifEmpty { "image/jpeg" }) }
        }

        @JavascriptInterface
        fun shareSend(text: String, subject: String) {
            try {
                val items = synchronized(sharePending) { sharePending.toList() }
                if (items.isEmpty()) return
                val uris = ArrayList<Uri>(items.map { FileProvider.getUriForFile(this@MainActivity, "$packageName.files", it.first) })
                val mimes = items.map { it.second }.distinct()
                val send = Intent(if (uris.size == 1) Intent.ACTION_SEND else Intent.ACTION_SEND_MULTIPLE).apply {
                    type = if (mimes.size == 1) mimes[0] else "image/*"
                    if (uris.size == 1) putExtra(Intent.EXTRA_STREAM, uris[0]) else putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
                    putExtra(Intent.EXTRA_TEXT, text)
                    putExtra(Intent.EXTRA_SUBJECT, subject)
                    val clip = ClipData.newRawUri(items[0].first.name, uris[0])
                    for (k in 1 until uris.size) clip.addItem(ClipData.Item(uris[k]))
                    clipData = clip
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                runOnUiThread { startActivity(Intent.createChooser(send, "Share ${uris.size} photo${if (uris.size == 1) "" else "s"}")) }
            } catch (e: Exception) {
                Log.e(TAG, "photo share failed", e)
            }
        }

        @JavascriptInterface
        fun copyText(label: String, text: String): Boolean = try {
            val cm = getSystemService(ClipboardManager::class.java)
            cm.setPrimaryClip(ClipData.newPlainText(label, text))
            true
        } catch (e: Exception) {
            Log.e(TAG, "copy failed", e)
            false
        }

        // ---- Garmin watch
        @JavascriptInterface
        fun watchStatus(): String = watch.status()

        @JavascriptInterface
        fun watchPoll(): String = watch.poll()

        @JavascriptInterface
        fun watchSend(json: String): Boolean = watch.send(json)

        @JavascriptInterface
        fun watchRefresh() = watch.refresh()

        @JavascriptInterface
        fun getPendingShare(): String {
            val s = pendingShare ?: ""
            pendingShare = null
            return s
        }
    }
}
