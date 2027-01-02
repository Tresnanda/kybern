// The version code of the installed APK, which EAS counts up with every build and no JavaScript knows. Null on iOS and in Expo Go.
import { requireOptionalNativeModule } from "expo";

export const versionCode = requireOptionalNativeModule<{ versionCode: number }>("KybernAppBuild")?.versionCode ?? null;
