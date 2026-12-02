package dev.morph0.shell

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * The "Morph0 is working…" foreground service (#26). It does no work itself: while it runs, Android
 * treats Morph0's process as in use, so the Host's JS keeps streaming a turn after the user leaves.
 * Started and stopped by [TurnForeground]; never restarted by Android after the process dies (the turn
 * died with it, and the Host offers "Continue?").
 */
class TurnService : Service() {
    override fun onCreate() {
        super.onCreate()
        // At once: Android gives a started foreground service a few seconds to call startForeground.
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Agent at work", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while the Agent answers, so its reply keeps going when you leave Morph0."
                setShowBadge(false)
            },
        )
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Morph0 is working…")
            .setContentText("Your reply keeps going while you're away.")
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            // Android 12+ otherwise holds a new service's notification back for up to 10 s.
            .apply { if (Build.VERSION.SDK_INT >= 31) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE) }
            .build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIFICATION, notification)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_NOT_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    private companion object {
        const val CHANNEL = "turns"
        const val NOTIFICATION = 26
    }
}

/** [TurnService] started and stopped from the Activity, asking once for notifications (Android 13+) so its notification shows. */
internal class AndroidTurnService(private val activity: Activity) : TurnServiceHost {
    private var askedForNotifications = false

    override fun start() {
        if (Build.VERSION.SDK_INT >= 33 && !askedForNotifications &&
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askedForNotifications = true
            // Without it the service still runs; only its notification is hidden.
            activity.runOnUiThread { activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 26) }
        }
        activity.startForegroundService(Intent(activity, TurnService::class.java))
    }

    override fun stop() {
        activity.stopService(Intent(activity, TurnService::class.java))
    }
}
