package expo.modules.kybernappbuild

import androidx.core.content.pm.PackageInfoCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class KybernAppBuildModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("KybernAppBuild")

    Constant("versionCode") {
      val context = appContext.reactContext!!
      PackageInfoCompat.getLongVersionCode(context.packageManager.getPackageInfo(context.packageName, 0))
    }
  }
}
