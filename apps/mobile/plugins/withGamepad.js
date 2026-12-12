// A gamepad (handheld consoles: Retroid, AYN…) drives the app like a TV remote (D125): the
// main activity hands its buttons to React Native as the remote's keys
// (`fr.batvision.sync.Gamepad`).
const { withMainActivity } = require("expo/config-plugins");

const MARK = "BatVision: gamepad buttons";

module.exports = function withGamepad(config) {
  return withMainActivity(config, (mod) => {
    const main = mod.modResults;
    if (main.language !== "kt") throw new Error("withGamepad: MainActivity is expected in Kotlin");
    if (main.contents.includes(MARK)) return mod;
    const end = main.contents.lastIndexOf("}");
    main.contents = `${main.contents.slice(0, end).trimEnd()}

  // ${MARK} (D125): A is OK, B back, Start play/pause, L1 and R1 seek.
  override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean =
    super.dispatchKeyEvent(fr.batvision.sync.Gamepad.translate(event))
}
`;
    return mod;
  });
};
