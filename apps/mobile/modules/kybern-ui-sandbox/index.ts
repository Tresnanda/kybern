// The Kybern UI sandbox module: QuickJS-ng realms on a native thread (Android: JNI, iOS: Swift over the C core).
// Expo Go and builds from before this module have no native side; every block then shows its source.
import { requireOptionalNativeModule } from "expo";
import { createRealmSandbox, unavailableSandbox, type MobileSandbox, type UiRealmNative } from "./src/realms";

type NativeModule = UiRealmNative & { engine(): string };

const native = requireOptionalNativeModule<NativeModule>("KybernUiSandbox");

/** True in a build that carries the native module. */
export const uiSandboxAvailable = native !== null;

let shared: MobileSandbox | null = null;

/** The one sandbox every block in the app shares. */
export function mobileUiSandbox(): MobileSandbox {
  shared ??= native
    ? createRealmSandbox(native)
    : unavailableSandbox("This build of the app cannot run interactive blocks.");
  return shared;
}

/** "quickjs-ng 0.18.0", or null without the module. */
export function uiSandboxEngine(): string | null {
  try {
    return native ? native.engine() : null;
  } catch {
    return null;
  }
}

export { createRealmSandbox, unavailableSandbox, type MobileSandbox, type UiRealmNative } from "./src/realms";
