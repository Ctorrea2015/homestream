package com.homestream.tv

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.view.ViewGroup
import android.widget.*
import kotlin.concurrent.thread

class MainActivity : Activity() {
    private lateinit var scroll: ScrollView
    private lateinit var container: LinearLayout
    private lateinit var nav: LinearLayout
    private var channels: List<Channel> = emptyList()

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        Settings.init(this)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) // browsing won't trigger screensaver either
        // Auto-recover from a stale/wrong saved server URL: if the Pi doesn't
        // answer, scan the LAN and use whatever IP it's actually on.
        thread {
            if (!Api.ping()) Api.discoverServer()
        }
        handleJarvisIntent(intent)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(0xFF0B0B0F.toInt()) }

        val brand = TextView(this).apply {
            text = "HOME▸STREAM"; textSize = 22f; setTypeface(null, Typeface.BOLD)
            setTextColor(0xFFE50914.toInt()); setPadding(24, 18, 0, 6)
        }
        nav = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(16, 4, 16, 8) }
        fun tab(label: String, action: () -> Unit) = Button(this).apply {
            text = label; isFocusable = true; textSize = 14f
            setTextColor(0xFFFFFFFF.toInt()); background = null
            setPadding(18, 10, 18, 10)
            setOnFocusChangeListener { _, f -> setTypeface(null, if (f) Typeface.BOLD else Typeface.NORMAL)
                setTextColor(if (f) 0xFFE50914.toInt() else 0xFFFFFFFF.toInt()) }
            setOnClickListener { action() }
        }
        nav.addView(tab("● Movies") { loadCatalog("movie") })
        nav.addView(tab("Shows") { loadCatalog("series") })
        nav.addView(tab("Search") { promptSearch() })
        nav.addView(tab("Live TV") { loadChannels() })
        nav.addView(tab("Find Channel") { promptChannelSearch() })
        nav.addView(tab("Sources") { startActivity(Intent(this, SourcesActivity::class.java)) })
        nav.addView(tab("Settings") { startActivity(Intent(this, SettingsActivity::class.java)) })

        scroll = ScrollView(this)
        container = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, 0, 0, 40) }
        scroll.addView(container, ViewGroup.LayoutParams(-1, -1))
        root.addView(brand); root.addView(nav); root.addView(scroll, ViewGroup.LayoutParams(-1, -1))
        setContentView(root)
        loadCatalog("movie")
        startCommandChannel()
        // Keep the always-on listener alive while the UI is open.
        BootReceiver.startListener(this)
        // Execute a command handed off by the background service on boot.
        PendingCommand.take()?.let { runOnUiThread { executeCommand(it) } }
    }

    /**
     * Missy → projector command channel. The app polls the Pi for commands
     * (play a stream, open a channel, or control playback) since ADB is not
     * available on the HY300. `cmdCursor` is the high-water mark; on first
     * run we set it to the server's head so queued commands from before the
     * install don't replay.
     */
    private fun startCommandChannel() {
        thread {
            try {
                val head = Api.projectorCommands(0).second
                Settings.cmdCursor = head
            } catch (_: Exception) {}
            while (!isFinishing) {
                try {
                    val (cmds, head) = Api.projectorCommands(Settings.cmdCursor)
                    for (c in cmds) {
                        if (c.id <= Settings.cmdCursor) continue
                        Settings.cmdCursor = c.id
                        // Skip commands older than 2 min (stale after app restart).
                        if (System.currentTimeMillis() - c.at > 120_000) continue
                        runOnUiThread { executeCommand(c) }
                    }
                    if (head > Settings.cmdCursor) Settings.cmdCursor = head
                } catch (_: Exception) {}
                Thread.sleep(1500)
            }
        }
    }

    private fun executeCommand(c: ProjectorCommand) {
        when (c.action) {
            "play" -> {
                val url = c.url ?: return
                if (url.startsWith("http://") || url.startsWith("https://"))
                    PlayerActivity.open(this, url, c.title ?: "HomeStream")
            }
            "channel" -> {
                val idx = c.index ?: return
                PlayerActivity.open(this, Api.channelUrl(idx), c.title ?: "Live TV")
            }
            "control" -> {
                val v = c.value ?: return
                sendBroadcast(Intent("com.homestream.tv.CONTROL").putExtra("action", v))
            }
        }
    }

    private fun clearRows() {
        container.removeAllViews()
        val loading = TextView(this).apply { text = "Loading…"; setTextColor(Color.WHITE); setPadding(24, 40, 0, 0) }
        container.addView(loading)
    }

    private fun loadCatalog(type: String) {
        clearRows()
        thread {
            val items = Api.catalog(type)
            runOnUiThread {
                container.removeAllViews()
                if (items.isEmpty()) { empty("No titles loaded — check the server URL in Settings"); return@runOnUiThread }
                val row = PosterRow(this, if (type == "movie") "POPULAR MOVIES" else "POPULAR SHOWS")
                items.take(60).forEach { m ->
                    row.add(m) {
                        val isSeries = m.type == "series"
                        thread {
                            val playable = Api.resolve(if (isSeries) "${m.id}:1:1" else m.id, m.type,
                                if (isSeries) 1 else null, if (isSeries) 1 else null)
                            runOnUiThread {
                                if (playable != null) PlayerActivity.open(this, playable.url, m.name)
                                else Toast.makeText(this, "No source — try again", Toast.LENGTH_LONG).show()
                            }
                        }
                    }
                }
                container.addView(row)
            }
        }
    }

    private fun loadChannels() {
        clearRows()
        thread {
            channels = Api.channels()
            runOnUiThread {
                container.removeAllViews()
                if (channels.isEmpty()) { empty("No channels — add a source in Sources"); return@runOnUiThread }
                // Build a bounded UI. The full list has 20k+ channels across
                // 400 groups — rendering all of them (each poster also fetching
                // a remote logo) freezes low-RAM boxes like the HY300 projector.
                // Show the 20 largest groups, 30 channels each; search reaches
                // every channel. Skip remote logos entirely — use fast gradients.
                val groups = channels.groupBy { it.group.ifBlank { "Other" } }
                    .toList()
                    .sortedByDescending { (_, list) -> list.size }
                    .take(20)
                for ((name, list) in groups) {
                    if (list.isEmpty()) continue
                    val row = PosterRow(this, name.uppercase())
                    list.take(30).forEach { ch ->
                        val m = Meta(ch.index.toString(), ch.name, "live", null)
                        row.add(m) { PlayerActivity.open(this, Api.channelUrl(ch.index), ch.name) }
                    }
                    container.addView(row)
                }
                container.addView(TextView(this).apply {
                    text = "${channels.size} channels available — use SEARCH to find any of them"
                    setTextColor(0xFFAAAAAA.toInt()); textSize = 14f
                    setPadding(24, 12, 24, 24)
                })
            }
        }
    }

    private fun promptChannelSearch() {
        if (channels.isEmpty()) {
            Toast.makeText(this, "Loading channels first…", Toast.LENGTH_SHORT).show()
            // Load synchronously so the Search handler below sees the channels.
            // (Network on the UI thread briefly, but it's a one-time local fetch.)
            channels = Api.channels()
            if (channels.isEmpty()) { Toast.makeText(this, "No channels — add a source first", Toast.LENGTH_LONG).show(); return }
        }
        val input = EditText(this).apply { hint = "Channel name or category"; isSingleLine = true }
        AlertDialog.Builder(this).setTitle("Find a channel").setView(input)
            .setPositiveButton("Search") { _, _ ->
                val q = input.text.toString().trim().lowercase()
                if (q.isEmpty()) return@setPositiveButton
                container.removeAllViews()
                val found = channels.filter { it.name.lowercase().contains(q) || (it.group ?: "").lowercase().contains(q) }
                if (found.isEmpty()) { empty("No channels match \"$q\""); return@setPositiveButton }
                val row = PosterRow(this, "${found.size} CHANNELS MATCHING \"${q.uppercase()}\"")
                found.take(300).forEach { ch ->
                    val m = Meta(ch.index.toString(), ch.name, "live", ch.logo?.ifBlank { null })
                    row.add(m) { PlayerActivity.open(this, Api.channelUrl(ch.index), ch.name) }
                }
                container.addView(row)
            }.setNegativeButton("Cancel", null).show()
    }

    private fun empty(msg: String) {
        container.addView(TextView(this).apply {
            text = msg; setTextColor(0xFFAAAAAA.toInt()); textSize = 18f; setPadding(24, 40, 24, 0)
        })
    }

    private fun promptSearch() {
        val input = EditText(this).apply { hint = "Movie or show title"; isSingleLine = true }
        AlertDialog.Builder(this).setTitle("Search").setView(input)
            .setPositiveButton("Go") { _, _ ->
                val q = input.text.toString().trim()
                if (q.isEmpty()) return@setPositiveButton
                clearRows()
                thread {
                    val found = Api.search(q)
                    runOnUiThread {
                        container.removeAllViews()
                        if (found.isEmpty()) { empty("No results for \"$q\""); return@runOnUiThread }
                        val row = PosterRow(this, "RESULTS FOR \"${q.uppercase()}\"")
                        found.forEach { m -> row.add(m) {
                            thread {
                                val isSeries = m.type == "series"
                                val p = Api.resolve(if (isSeries) "${m.id}:1:1" else m.id, m.type,
                                    if (isSeries) 1 else null, if (isSeries) 1 else null)
                                runOnUiThread { if (p != null) PlayerActivity.open(this, p.url, m.name)
                                    else Toast.makeText(this, "No source", Toast.LENGTH_SHORT).show() }
                            }
                        } }
                        container.addView(row)
                    }
                }
            }.setNegativeButton("Cancel", null).show()
    }

    /** MainActivity is singleTop — when it is already open (the usual case
     *  when Jarvis says "play X on the TV"), Android delivers the deep link
     *  here instead of onCreate. Without this override the launch reported
     *  success but the stream never played. */
    override fun onNewIntent(i: Intent?) {
        super.onNewIntent(i)
        setIntent(i)
        handleJarvisIntent(i)
        PendingCommand.take()?.let { runOnUiThread { executeCommand(it) } }
    }

    override fun onResume() {
        super.onResume()
        BootReceiver.startListener(this)
        PendingCommand.take()?.let { runOnUiThread { executeCommand(it) } }
    }

    /** Jarvis deep link: homestream://play?url=<stream>&title=<name> */
    private fun handleJarvisIntent(i: Intent?) {
        val data = i?.data ?: return
        if (data.scheme != "homestream" || data.host != "play") return
        val url = data.getQueryParameter("url") ?: return
        val title = data.getQueryParameter("title") ?: "Jarvis"
        if (!url.startsWith("http://") && !url.startsWith("https://")) return
        // PlayerActivity uses a static pendingUrl; set it through its open()
        // by posting on the UI thread so the player starts on launch.
        runOnUiThread { PlayerActivity.open(this, url, title) }
        intent = Intent()  // consume so rotation doesn't replay
    }
}
