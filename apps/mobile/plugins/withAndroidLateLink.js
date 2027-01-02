const { withMainActivity } = require("expo/config-plugins");

// Android ends the app behind the browser, and the link that leads back brings it up again as it was: `onCreate` with the
// old intent, and the link a moment later in `onNewIntent`. Expo drops what comes before React Native is loaded
// (`ReactActivityDelegateWrapper.onNewIntent`), and the app would start as if nothing had been opened. Kept as the
// activity's intent, the link is what `Linking.getInitialURL()` reads once the app is there.
const KEEP = `
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }
`;
const PLACE = /^class MainActivity : ReactActivity\(\) \{\n/m;

module.exports = (config) =>
  withMainActivity(config, (next) => {
    const file = next.modResults;
    if (file.contents.includes("fun onNewIntent(")) return next;
    if (!PLACE.test(file.contents)) throw new Error("withAndroidLateLink: MainActivity looks different now");
    file.contents = file.contents
      .replace(/^import android\.os\.Build$/m, "import android.content.Intent\n$&")
      .replace(PLACE, (line) => line + KEEP.slice(1) + "\n");
    return next;
  });
