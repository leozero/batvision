package fr.batvision.sync

import android.view.KeyEvent

/**
 * A gamepad's buttons, as the keys the app already knows from a TV remote (D125): A is OK,
 * B is back, Start plays or pauses, the shoulder buttons seek. Called by the main activity
 * (plugins/withGamepad.js) before React Native sees the key, so focus moves, presses and
 * the player's remote handling work the same on a handheld console (Retroid, AYN…).
 */
object Gamepad {
  fun mapped(keyCode: Int): Int? =
    when (keyCode) {
      KeyEvent.KEYCODE_BUTTON_A -> KeyEvent.KEYCODE_DPAD_CENTER
      KeyEvent.KEYCODE_BUTTON_B -> KeyEvent.KEYCODE_BACK
      KeyEvent.KEYCODE_BUTTON_START -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
      KeyEvent.KEYCODE_BUTTON_L1 -> KeyEvent.KEYCODE_MEDIA_REWIND
      KeyEvent.KEYCODE_BUTTON_R1 -> KeyEvent.KEYCODE_MEDIA_FAST_FORWARD
      else -> null
    }

  /** The event as the key it stands for; others are returned as they are. */
  @JvmStatic
  fun translate(event: KeyEvent): KeyEvent {
    val code = mapped(event.keyCode) ?: return event
    return KeyEvent(
      event.downTime,
      event.eventTime,
      event.action,
      code,
      event.repeatCount,
      event.metaState,
      event.deviceId,
      event.scanCode,
      event.flags,
      event.source,
    )
  }
}
