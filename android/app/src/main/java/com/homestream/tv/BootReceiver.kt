package com.homestream.tv

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/** Start the command-listener service on boot so Missy always works. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Intent.ACTION_BOOT_COMPLETED != intent.action &&
            "android.intent.action.QUICKBOOT_POWERON" != intent.action) return
        startListener(context)
    }

    companion object {
        fun startListener(context: Context) {
            val i = Intent(context, CommandService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(i)
            } else {
                context.startService(i)
            }
        }
    }
}
