package com.homestream.tv

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import kotlin.concurrent.thread

/**
 * Background service that keeps polling the Pi for Missy's projector commands.
 * Runs as a foreground service (with a quiet notification) so Android doesn't
 * kill it. The actual UI actions still happen through MainActivity when it's
 * open; when it isn't, the service launches it to execute the command.
 */
class CommandService : Service() {
    private var running = true

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Settings.init(this)
        startAsForeground()
        thread {
            // Initialize cursor on first run only — never skip pending commands.
            if (Settings.cmdCursor == 0) {
                try { Settings.cmdCursor = Api.projectorCommands(0).second } catch (_: Exception) {}
            }
            while (running) {
                try {
                    val (cmds, head) = Api.projectorCommands(Settings.cmdCursor)
                    for (c in cmds) {
                        if (c.id <= Settings.cmdCursor) continue
                        Settings.cmdCursor = c.id
                        if (System.currentTimeMillis() - c.at > 300_000) continue // skip 5-min-old
                        // Bring the app forward and execute the command there.
                        val i = Intent(this, MainActivity::class.java).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                            putExtra("cmdId", c.id)
                        }
                        startActivity(i)
                        PendingCommand.set(c)
                    }
                    if (head > Settings.cmdCursor) Settings.cmdCursor = head
                } catch (_: Exception) {}
                Thread.sleep(1500)
            }
        }
    }

    private fun startAsForeground() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel("hs_cmd", "HomeStream listener", NotificationManager.IMPORTANCE_MIN)
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
            val n = Notification.Builder(this, "hs_cmd")
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle("HomeStream")
                .setContentText("Listening for Missy")
                .build()
            startForeground(1, n)
        }
    }

    override fun onDestroy() { running = false; super.onDestroy() }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY
}

/** Latest command awaiting execution by MainActivity (process-local). */
object PendingCommand {
    @Volatile private var cmd: com.homestream.tv.ProjectorCommand? = null
    fun set(c: com.homestream.tv.ProjectorCommand) { cmd = c }
    fun take(): com.homestream.tv.ProjectorCommand? { val c = cmd; cmd = null; return c }
}
