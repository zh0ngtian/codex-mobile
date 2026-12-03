package com.app.pakeplus

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

internal object DiagnosticLog {
    private const val home = "file:///android_asset/index.html"
    private const val preference = "enabled"
    private val worker = Executors.newSingleThreadExecutor()
    private val events = setOf(
        "app_started", "web_runtime_error", "gateway_connected", "gateway_disconnected",
        "gateway_connection_failed", "gateway_initialize_failed",
        "remote_authorization_required", "remote_upstream_unavailable",
    )
    private val fileName = Regex("""CodexMobile-(\d{4}-\d{2}-\d{2})\.txt""")
    private val dayPattern = Regex("""\d{4}-\d{2}-\d{2}""")
    private val lastRecorded = mutableMapOf<String, Long>()
    // These fields are confined to the worker.
    private var enabled: Boolean? = null

    fun attach(activity: Activity, webView: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        val context = activity.applicationContext
        WebViewCompat.addWebMessageListener(webView, "CodexMobileDiagnosticLog", setOf("file://")) {
            view, message, _, mainFrame, reply ->
            if (!mainFrame || view.url?.substringBefore('#')?.substringBefore('?') != home) return@addWebMessageListener
            val raw = message.data?.takeIf { it.length <= 256 } ?: return@addWebMessageListener
            val request = runCatching { JSONObject(raw) }.getOrNull() ?: return@addWebMessageListener
            val action = request.optString("action")
            val id = request.optInt("id")
            val date = Date()
            worker.execute {
                if (action == "record") {
                    val event = request.optString("event")
                    if (event in events) record(context, event, date)
                    return@execute
                }
                val result = JSONObject().put("id", id)
                try {
                    when (action) {
                        "state", "enable" -> {
                            if (action == "enable") setEnabled(context, request.getBoolean("enabled"), date)
                            val days = directory(context).list()?.mapNotNull { name ->
                                fileName.matchEntire(name)?.groupValues?.get(1)
                            }?.sortedDescending().orEmpty()
                            result.put("state", JSONObject().put("enabled", isEnabled(context)).put("days", JSONArray(days)))
                        }
                        "export" -> {
                            val day = request.getString("day")
                            check(dayPattern.matches(day))
                            val file = File(directory(context), "CodexMobile-$day.txt")
                            check(file.isFile)
                            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
                            val send = Intent(Intent.ACTION_SEND).apply {
                                type = "text/plain"
                                putExtra(Intent.EXTRA_STREAM, uri)
                                clipData = ClipData.newRawUri(file.name, uri)
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                            activity.runOnUiThread {
                                if (activity.isFinishing || activity.isDestroyed || view.url?.substringBefore('#')?.substringBefore('?') != home) return@runOnUiThread
                                try {
                                    activity.startActivity(Intent.createChooser(send, null))
                                } catch (_: RuntimeException) {
                                    result.put("error", true)
                                }
                                reply.postMessage(result.toString())
                            }
                            return@execute
                        }
                        else -> result.put("error", true)
                    }
                } catch (_: Exception) {
                    result.put("error", true)
                }
                activity.runOnUiThread {
                    if (!activity.isDestroyed) reply.postMessage(result.toString())
                }
            }
        }
    }

    private fun directory(context: Context) = File(context.filesDir, "diagnostic-logs")

    private fun preferences(context: Context) = context.getSharedPreferences("diagnostic-log", Context.MODE_PRIVATE)

    private fun isEnabled(context: Context): Boolean {
        return enabled ?: preferences(context).getBoolean(preference, false).also { enabled = it }
    }

    private fun setEnabled(context: Context, value: Boolean, date: Date) {
        if (value == isEnabled(context)) return
        if (!preferences(context).edit().putBoolean(preference, value).commit()) throw IOException("Unable to save log preference")
        enabled = value
        lastRecorded.clear()
        if (value) record(context, "recording_enabled", date)
    }

    private fun record(context: Context, event: String, date: Date) {
        if (!isEnabled(context)) return
        val now = SystemClock.elapsedRealtime()
        val last = lastRecorded[event]
        if (last != null && now - last < 30_000) return
        lastRecorded[event] = now
        val timestamp = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssXXX", Locale.US).format(date)
        val folder = directory(context)
        val file = File(folder, "CodexMobile-${timestamp.take(10)}.txt")
        val entry = "$timestamp $event\n".toByteArray(Charsets.UTF_8)
        try {
            if (!folder.isDirectory && !folder.mkdirs()) return
            if (!file.exists()) {
                @Suppress("DEPRECATION")
                val version = context.packageManager.getPackageInfo(context.packageName, 0).versionName
                file.writeText("Codex Mobile Android ${version ?: "unknown"}\n")
            }
            if (file.length() + entry.size <= 64 * 1024) {
                file.appendBytes(entry)
            }
        } catch (_: Exception) {
            // Diagnostics must not interrupt the app.
        }
    }
}
