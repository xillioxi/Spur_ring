package com.suprring.assistant

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.View.MeasureSpec
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import kotlin.math.roundToInt

internal class TranscriptBar(context: Context, private val onSwipeUp: (TranscriptBar, Long) -> Unit) : LinearLayout(context) {
  private fun dp(size: Int) = (size * resources.displayMetrics.density).roundToInt()
  private val title = TextView(context)
  private val words = TextView(context)
  private val viewport = object : ScrollView(context) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
      val lines = if (resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE) 2 else 3
      val limit = words.lineHeight * lines
      val available = if (MeasureSpec.getMode(heightMeasureSpec) == MeasureSpec.UNSPECIFIED) limit
        else minOf(limit, MeasureSpec.getSize(heightMeasureSpec))
      super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(available, MeasureSpec.AT_MOST))
    }
  }

  init {
    orientation = VERTICAL
    setPadding(dp(15), dp(10), dp(15), dp(11))
    background = GradientDrawable().apply {
      cornerRadius = dp(17).toFloat()
      setColor(Color.rgb(23, 32, 40))
      setStroke(dp(1), Color.rgb(65, 82, 89))
    }
    elevation = dp(5).toFloat()
    val header = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
    for (height in listOf(7, 14, 10, 5)) {
      val bar = View(context).apply {
        background = GradientDrawable().apply {
          cornerRadius = dp(2).toFloat()
          setColor(Color.rgb(147, 225, 195))
        }
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
      header.addView(bar, LayoutParams(dp(3), dp(height)).apply { marginEnd = dp(2) })
    }
    title.setTextColor(Color.rgb(184, 228, 211))
    title.textSize = 13f
    title.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    title.includeFontPadding = false
    title.accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    header.addView(title, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(7) })
    addView(header)
    words.textSize = 16f
    words.setTextColor(Color.WHITE)
    words.includeFontPadding = false
    words.textDirection = View.TEXT_DIRECTION_FIRST_STRONG
    viewport.isVerticalScrollBarEnabled = false
    viewport.isFocusable = false
    viewport.addView(words)
    addView(viewport, LayoutParams(LayoutParams.MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(6) })
    words.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> viewport.scrollTo(0, words.height) }
  }

  private var trackingSwipe = false
  private var startX = 0f
  private var startY = 0f

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        trackingSwipe = true
        startX = event.rawX
        startY = event.rawY
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> trackingSwipe = false
      MotionEvent.ACTION_UP -> {
        val rise = startY - event.rawY
        val dismiss = trackingSwipe && rise >= dp(32) && rise > kotlin.math.abs(event.rawX - startX)
        trackingSwipe = false
        if (dismiss) onSwipeUp(this, event.downTime)
      }
    }
    return true
  }

  fun display(phase: TranscriptPhase, text: String) {
    val label = "Spur · " + phase.title
    if (title.text.toString() != label) title.text = label
    viewport.visibility = if (text.isBlank()) GONE else VISIBLE
    if (words.text.toString() != text) {
      words.text = text
      viewport.post { viewport.scrollTo(0, words.height) }
    }
  }
}
