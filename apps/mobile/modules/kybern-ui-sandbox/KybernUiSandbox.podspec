# The Kybern UI sandbox: QuickJS-ng realms on a native thread (see README.md). Built from this folder; nothing is fetched.
Pod::Spec.new do |s|
  s.name           = 'KybernUiSandbox'
  s.version        = '0.1.0'
  s.summary        = 'Sandboxed QuickJS realms for Kybern UI blocks'
  s.description    = 'Runs the code of Kybern UI blocks in QuickJS-ng realms with hard memory and CPU limits, off the JS thread.'
  s.license        = 'MIT'
  s.author         = 'Kybern'
  s.homepage       = 'https://github.com/Tresnanda/kybern'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/Tresnanda/kybern.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = 'ios/**/*.swift', 'cpp/*.{h,c}', 'vendor/quickjs-ng/*.h'
  # Every loop of the engine meets the deadline (cpp/kui_meter.h).
  s.subspec 'Engine' do |engine|
    engine.source_files = 'vendor/quickjs-ng/*.c'
    engine.compiler_flags = '-include "${PODS_TARGET_SRCROOT}/cpp/kui_meter.h"'
  end
  # Swift sees only the realm core's C API; QuickJS's headers stay private to the pod.
  s.public_header_files = 'cpp/kui_sandbox.h'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule',
    # QuickJS-ng's own build flags; asserts off, since a failed assert would abort the whole app.
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) QUICKJS_NG_BUILD=1 _GNU_SOURCE=1 NDEBUG=1',
    'OTHER_CFLAGS' => '$(inherited) -funsigned-char',
    'GCC_C_LANGUAGE_STANDARD' => 'gnu11',
    'GCC_WARN_INHIBIT_ALL_WARNINGS' => 'YES',
  }
end
