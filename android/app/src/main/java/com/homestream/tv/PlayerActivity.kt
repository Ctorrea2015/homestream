package com.homestream.tv

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.Button
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import org.videolan.libvlc.LibVLC
import org.videolan.libvlc.Media
import org.videolan.libvlc.MediaPlayer
import org.videolan.libvlc.util.VLCVideoLayout

class PlayerActivity : Activity() {
    private var libvlc: LibVLC? = null
    private var player: MediaPlayer? = null
    private lateinit var controls: TextView
    private val handler = Handler(Looper.getMainLooper())
    private val hide = Runnable { controls.visibility = View.GONE }
    private var destroyed = false
    private var checkPlay: Runnable? = null
    // Live streams can drop (provider reconnect, ffmpeg restart, playlist
    // refresh). LibVLC does not recover on its own — watch for a stream that
    // was playing and then stopped, and reopen it automatically.
    private var lastPlayingAt = 0L
    private var startedAt = 0L
    private var restartCount = 0
    private var userPaused = false

    /** Jarvis controls go straight to the player — Android media keys are
     *  delivered to the system/other apps instead of LibVLC. Broadcast from
     *  ADB with: am broadcast -a com.homestream.tv.CONTROL --es action pause */
    private val controlReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.getStringExtra("action")) {
                "pause" -> { userPaused = true; player?.pause() }
                "play" -> { userPaused = false; player?.play() }
                "play_pause" -> {
                    userPaused = player?.isPlaying == true
                    player?.let { if (it.isPlaying) it.pause() else it.play() }
                }
                "stop" -> { player?.stop(); finish() }
                "rewind" -> player?.let { it.time = (it.time - 10000).coerceAtLeast(0) }
                "forward" -> player?.let { it.time += 10000 }
            }
            showControls()
        }
    }

    override fun onStart() {
        super.onStart()
        registerReceiver(controlReceiver, IntentFilter("com.homestream.tv.CONTROL"))
    }

    override fun onStop() {
        try { unregisterReceiver(controlReceiver) } catch (_: Exception) {}
        super.onStop()
    }

    companion object {
        private var pendingUrl = ""
        private var pendingTitle = ""
        val currentUrl get() = pendingUrl
        fun open(activity: Activity, url: String, title: String) {
            pendingUrl = url; pendingTitle = title
            activity.startActivity(android.content.Intent(activity, PlayerActivity::class.java))
        }
    }

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) // no screensaver mid-movie
        val root = FrameLayout(this).apply { setBackgroundColor(0xFF000000.toInt()) }
        val video = VLCVideoLayout(this)
        root.addView(video, FrameLayout.LayoutParams(-1, -1))
        controls = TextView(this).apply {
            text = "$pendingTitle\n\nOK  play / pause      ◀ ▶  seek 10s      BACK  exit"
            setTextColor(0xFFFFFFFF.toInt()); textSize = 20f
            setPadding(32, 24, 32, 32); gravity = Gravity.BOTTOM or Gravity.LEFT
            setBackgroundColor(0x99000000.toInt())
        }
        root.addView(controls, FrameLayout.LayoutParams(-1, -1))
        val spinner = ProgressBar(this).apply { isIndeterminate = true }
        root.addView(spinner, FrameLayout.LayoutParams(80, 80, Gravity.CENTER))
        val hint = TextView(this).apply {
            text = "Connecting to stream…"; setTextColor(0xFFCCCCCC.toInt()); textSize = 14f
            gravity = Gravity.CENTER
        }
        root.addView(hint, FrameLayout.LayoutParams(-1, -1, Gravity.BOTTOM or Gravity.CENTER))
        setContentView(root)

        try {
            // Network buffering: the Pi serves torrents over LAN, and fresh
            // torrents have slow first bytes. Without a real cache, VLC stalls
            // on every gap and the watchdog shows "Reconnecting". A 3s cache
            // smooths this out. These flags are safe on Android 11 (HY300) and
            // Fire OS — they're plain libVLC core options.
            libvlc = LibVLC(this, arrayListOf(
                "--no-video-title-show",
                "--network-caching=3000",
                "--file-caching=3000",
                "--live-caching=3000",
                "--clock-synchro=0",
                "--drop-late-frames",
                "--skip-frames"
            ))
            player = MediaPlayer(libvlc).apply {
                attachViews(video, null, false, false)
            }
            startPlayback()
            spinner.visibility = View.VISIBLE
            hint.visibility = View.VISIBLE
            startedAt = System.currentTimeMillis()
            showControls()
            // Watchdog: hide the overlay on first frame, and if a stream that
            // WAS playing stops for >5s, reopen it. Also retry a stream that
            // never started after 12s. Caps at 20 retries so a bad URL falls
            // through to the compatible player instead of looping forever.
            val check = object : Runnable {
                override fun run() {
                    if (destroyed) return
                    val p = player
                    val now = System.currentTimeMillis()
                    if (p?.isPlaying == true) {
                        lastPlayingAt = now
                        restartCount = 0
                        spinner.visibility = View.GONE
                        hint.visibility = View.GONE
                    } else if (!userPaused && restartCount < 20) {
                        val since = if (lastPlayingAt > 0) now - lastPlayingAt else now - startedAt
                        // Fresh torrents can take 10-15s to deliver first bytes.
                        // Give playback a generous window before calling it dead,
                        // otherwise VLC's warm-up looks like a stall and the
                        // watchdog shows "Reconnecting" and restarts needlessly.
                        val limit = if (lastPlayingAt > 0) 15000L else 30000L
                        if (since > limit) {
                            restartCount++
                            lastPlayingAt = 0
                            startedAt = now
                            hint.text = "Reconnecting to stream…"
                            hint.visibility = View.VISIBLE
                            retryPlay()
                        }
                    }
                    handler.postDelayed(this, 1000)
                }
            }
            checkPlay = check
            handler.post(check)
        } catch (e: Exception) {
            val msg = TextView(this).apply {
                text = "Player couldn't start.\n\n${e.javaClass.simpleName}: ${e.message}\n\nTap below to use the compatible player."
                setTextColor(0xFFFFFFFF.toInt()); textSize = 17f
                gravity = Gravity.CENTER; setPadding(40, 40, 40, 20)
            }
            root.addView(msg, FrameLayout.LayoutParams(-1, -2, Gravity.CENTER))
            val btn = Button(this).apply {
                text = "Play with compatible player"; isFocusable = true
                setOnClickListener { startActivity(Intent(this@PlayerActivity, FallbackPlayerActivity::class.java)) }
            }
            root.addView(btn, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER or Gravity.BOTTOM))
        }
    }

    private fun startPlayback() {
        val vlc = libvlc ?: return
        val p = player ?: return
        val m = Media(vlc, android.net.Uri.parse(pendingUrl))
        p.media = m
        m.release()
        p.play()
    }

    private fun retryPlay() {
        if (destroyed || userPaused) return
        startPlayback()
    }

    private fun showControls() {
        controls.visibility = View.VISIBLE
        handler.removeCallbacks(hide)
        handler.postDelayed(hide, 4000)   // auto-hide like the iPhone app
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        when (keyCode) {
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                userPaused = player?.isPlaying == true
                player?.let { if (it.isPlaying) it.pause() else it.play() }
                showControls(); return true
            }
            KeyEvent.KEYCODE_DPAD_LEFT -> { player?.let { it.time = (it.time - 10000).coerceAtLeast(0) }; showControls(); return true }
            KeyEvent.KEYCODE_DPAD_RIGHT -> { player?.let { it.time += 10000 }; showControls(); return true }
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        destroyed = true
        handler.removeCallbacks(hide)
        checkPlay?.let { handler.removeCallbacks(it) }
        player?.let { it.detachViews(); it.release() }
        libvlc?.release()
        super.onDestroy()
    }
}
