package fr.batvision.sync

import android.media.AudioDeviceInfo
import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GamepadTest {
  @Test
  fun `the face and shoulder buttons are the remote's keys`() {
    assertEquals(KeyEvent.KEYCODE_DPAD_CENTER, Gamepad.mapped(KeyEvent.KEYCODE_BUTTON_A))
    assertEquals(KeyEvent.KEYCODE_BACK, Gamepad.mapped(KeyEvent.KEYCODE_BUTTON_B))
    assertEquals(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, Gamepad.mapped(KeyEvent.KEYCODE_BUTTON_START))
    assertEquals(KeyEvent.KEYCODE_MEDIA_REWIND, Gamepad.mapped(KeyEvent.KEYCODE_BUTTON_L1))
    assertEquals(KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, Gamepad.mapped(KeyEvent.KEYCODE_BUTTON_R1))
  }

  @Test
  fun `the arrows and the other keys stay as they are`() {
    assertNull(Gamepad.mapped(KeyEvent.KEYCODE_DPAD_LEFT))
    assertNull(Gamepad.mapped(KeyEvent.KEYCODE_VOLUME_UP))
    assertNull(Gamepad.mapped(KeyEvent.KEYCODE_BUTTON_X))
  }
}

class OutputKindsTest {
  @Test
  fun `outputs for a video by kind, calls and earpiece left out`() {
    assertEquals("speaker", OutputKinds.kindOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER))
    assertEquals("bluetooth", OutputKinds.kindOf(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP))
    assertEquals("usb", OutputKinds.kindOf(AudioDeviceInfo.TYPE_USB_HEADSET))
    assertEquals("hdmi", OutputKinds.kindOf(AudioDeviceInfo.TYPE_HDMI))
    assertNull(OutputKinds.kindOf(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE))
    assertNull(OutputKinds.kindOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO))
    assertNull(OutputKinds.kindOf(AudioDeviceInfo.TYPE_TELEPHONY))
  }

  @Test
  fun `an output is known by its kind and name`() {
    assertEquals("usb:XREAL Air 2 Pro", OutputKinds.keyOf("usb", "XREAL Air 2 Pro"))
  }
}
