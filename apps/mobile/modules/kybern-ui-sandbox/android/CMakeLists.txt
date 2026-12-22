# The Kybern UI sandbox's native library: the vendored QuickJS-ng engine, the realm core and its JNI surface.
cmake_minimum_required(VERSION 3.22.1)
project(kybern_ui_sandbox LANGUAGES C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_EXTENSIONS ON)
set(QJS ${CMAKE_CURRENT_SOURCE_DIR}/../vendor/quickjs-ng)
set(CORE ${CMAKE_CURRENT_SOURCE_DIR}/../cpp)

add_library(kybern-ui-sandbox SHARED
  ${QJS}/quickjs.c
  ${QJS}/libregexp.c
  ${QJS}/libunicode.c
  ${QJS}/dtoa.c
  ${CORE}/kui_sandbox.c
  src/main/cpp/kui_jni.c
)
target_include_directories(kybern-ui-sandbox PRIVATE ${QJS} ${CORE})
# QuickJS-ng's own build flags: unsigned char, GNU extensions; asserts off (an assert aborts the whole app).
target_compile_definitions(kybern-ui-sandbox PRIVATE QUICKJS_NG_BUILD _GNU_SOURCE NDEBUG)
target_compile_options(kybern-ui-sandbox PRIVATE -O2 -funsigned-char -fvisibility=hidden -w)
# Every loop of the engine meets the deadline (kui_meter.h).
set_source_files_properties(${QJS}/quickjs.c ${QJS}/libregexp.c ${QJS}/libunicode.c ${QJS}/dtoa.c
  PROPERTIES COMPILE_OPTIONS "-include;${CORE}/kui_meter.h")
target_link_options(kybern-ui-sandbox PRIVATE "-Wl,-z,max-page-size=16384" "-Wl,--gc-sections")
target_link_libraries(kybern-ui-sandbox PRIVATE m)
