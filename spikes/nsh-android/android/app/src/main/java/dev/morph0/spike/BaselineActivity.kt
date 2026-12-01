package dev.morph0.spike

import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * Frame-timing baseline without NSH: the same text at the same cadence (5 chars / 20 ms, 8 rounds)
 * appended to plain TextViews in a ScrollView that follows the end, in the right half of the screen.
 * Compare `dumpsys gfxinfo` of this against MainActivity's NSH streaming on the same emulator.
 */
class BaselineActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val reply = assets.open("tsx/Stream.tsx").bufferedReader().readText().take(480) // ~ REPLY's length
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val scroll = ScrollView(this).apply { addView(column) }
        val row = LinearLayout(this)
        row.addView(LinearLayout(this), LinearLayout.LayoutParams(0, -1, 1f))
        row.addView(scroll, LinearLayout.LayoutParams(0, -1, 1f))
        setContentView(row)

        var round = 0
        var pos = 0
        var text = TextView(this).also { column.addView(it) }
        val tick = object : Runnable {
            override fun run() {
                pos += 5
                text.text = reply.take(pos)
                scroll.post { scroll.fullScroll(ScrollView.FOCUS_DOWN) }
                if (pos >= reply.length) {
                    if (++round == 8) {
                        Log.i("morph0", "BASELINE_DONE")
                        return
                    }
                    pos = 0
                    text = TextView(this@BaselineActivity).also { column.addView(it) }
                }
                main.postDelayed(this, 20)
            }
        }
        main.postDelayed(tick, 8000) // same start time as MainActivity's stream
    }
}
