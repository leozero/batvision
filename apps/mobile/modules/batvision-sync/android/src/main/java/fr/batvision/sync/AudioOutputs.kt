package fr.batvision.sync

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.media3.exoplayer.ExoPlayer
import com.brentvatne.exoplayer.RNVExoplayerPlugin
import com.brentvatne.react.ReactNativeVideoManager
import java.util.concurrent.ConcurrentHashMap

/**
 * Where the video's sound goes (D126). Android sends it to the output it last picked,
 * which is not always the one wanted: glasses plugged in over USB while a Bluetooth headset
 * is on may stay silent. The output chosen in the player is remembered, by kind and name,
 * and handed to every player (react-native-video's plugin gives each new ExoPlayer) while
 * it is connected; when it isn't, Android picks as usual.
 */
object AudioOutputs : RNVExoplayerPlugin {
  private const val PREFS = "batvision_audio"
  private const val KEY = "output"

  private val players = ConcurrentHashMap<String, ExoPlayer>()
  private val main = Handler(Looper.getMainLooper())
  private var context: Context? = null
  private var onChange: (() -> Unit)? = null

  /** Once, from the module: listens for outputs coming and going, and for new players. */
  @Synchronized
  fun start(context: Context, onChange: () -> Unit) {
    this.onChange = onChange
    if (this.context != null) return
    this.context = context.applicationContext
    ReactNativeVideoManager.getInstance().registerPlugin(this)
    audio()?.registerAudioDeviceCallback(
      object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = changed()

        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = changed()
      },
      main,
    )
  }

  /** The outputs a video can play on, each once. */
  fun list(): List<Map<String, String>> =
    devices().map { (key, device) ->
      mapOf(
        "id" to key,
        "kind" to OutputKinds.kindOf(device.type)!!,
        "name" to device.productName.toString(),
      )
    }

  /** The chosen output's id, connected or not; null: Android's choice. */
  fun choice(): String? = prefs()?.getString(KEY, null)

  fun choose(id: String?) {
    prefs()?.edit()?.apply { if (id == null) remove(KEY) else putString(KEY, id) }?.apply()
    main.post { players.values.forEach(::apply) }
  }

  override fun onInstanceCreated(id: String, player: ExoPlayer) {
    players[id] = player
    main.post { apply(player) }
  }

  override fun onInstanceRemoved(id: String, player: ExoPlayer) {
    players.remove(id)
  }

  private fun changed() {
    players.values.forEach(::apply)
    onChange?.invoke()
  }

  /** On the main thread, the player's. */
  private fun apply(player: ExoPlayer) {
    val wanted = choice()
    val device = wanted?.let { id -> devices().firstOrNull { it.first == id }?.second }
    runCatching { player.setPreferredAudioDevice(device) }
  }

  private fun devices(): List<Pair<String, AudioDeviceInfo>> {
    val all = audio()?.getDevices(AudioManager.GET_DEVICES_OUTPUTS) ?: return emptyList()
    return all
      .mapNotNull { device ->
        val kind = OutputKinds.kindOf(device.type) ?: return@mapNotNull null
        OutputKinds.keyOf(kind, device.productName.toString()) to device
      }
      .distinctBy { it.first }
  }

  private fun audio(): AudioManager? = context?.getSystemService(AudioManager::class.java)

  private fun prefs() = context?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
