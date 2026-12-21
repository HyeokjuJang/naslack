package dev.spade6.naslack

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // 화면은 상태 막대 · 내비게이션 막대 뒤까지 그려진다 (Android 15+ 에서는 항상 그렇다).
    // 그 뒤는 앱 배경색(@color/naslack_background)이라 막대의 아이콘은 늘 밝은 색으로 둔다.
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT)
    )
    super.onCreate(savedInstanceState)

    // WebView 는 막대 · 화면 파임 · 키보드를 뺀 자리에만 둔다.
    // Android WebView 는 버전에 따라 env(safe-area-inset-*) 를 주지 않아 (에뮬레이터의 113 은 모두 0),
    // 웹 화면에 맡기면 위아래가 막대에 가리고 입력창이 키보드에 덮인다. 여기서 한 번에 비켜 준다.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
      WindowInsetsCompat.CONSUMED
    }
  }
}
