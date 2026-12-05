package dev.morph0.shell

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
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
            .setSmallIcon(R.drawable.ic_stat_morph0)
            .setColor(getColor(R.color.brand))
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
        synchronized(lock) {
            foreground = true
            if (stopWanted) {
                stopWanted = false
                stopSelf()
            }
        }
    }

    override fun onDestroy() {
        synchronized(lock) { foreground = false }
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_NOT_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val CHANNEL = "turns"
        private const val NOTIFICATION = 26
        private val lock = Any()
        /** onCreate has called startForeground, and the service hasn't been destroyed since. */
        private var foreground = false
        /** A stop asked for before onCreate: done there, right after startForeground. */
        private var stopWanted = false

        fun start(context: Context) {
            synchronized(lock) { stopWanted = false }
            context.startForegroundService(Intent(context, TurnService::class.java))
        }

        /**
         * Stopping a service started with startForegroundService before it called startForeground crashes
         * the app on Android 9–11 ("did not then call startForeground"): a turn that ends that fast waits.
         */
        fun stop(context: Context) {
            synchronized(lock) {
                if (foreground) context.stopService(Intent(context, TurnService::class.java))
                else stopWanted = true
            }
        }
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
            activity.runOnUiThread { activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATIONS_REQUEST) }
        }
        TurnService.start(activity)
    }

    override fun stop() = TurnService.stop(activity)

    private companion object {
        /** The request code of the notifications permission request; its answer needs no handling. */
        const val NOTIFICATIONS_REQUEST = 26
    }
}
