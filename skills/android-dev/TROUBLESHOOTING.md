# Android troubleshooting

Read the actual error and the device transcript first; never hide a failure behind a
guessed success. These are the Android-specific failures that most often waste a
session. They supplement `INSTALL_ENVIRONMENT.md` (toolchain setup) and
`SKILL.md` (workflow).

## Build and Gradle

- **`android.useAndroidX property is not enabled`** — add
  `android.useAndroidX=true` to `gradle.properties`.
- **Gradle cannot find the Android SDK** — put `sdk.dir=<absolute path>` in the
  project's `local.properties`, or configure `sdkPath` on the plugin page. Do not
  commit `local.properties`.
- **`aapt2`/resources fail on `app:*` attributes** — the XML root needs
  `xmlns:app="http://schemas.android.com/apk/res-auto"`.
- **Missing build-tools or platform** — install the exact package the build asks
  for with `sdkmanager`; `android_preflight` reports the installed ones.
- **Offline or cached build** — put one Gradle flag per line in `gradleExtraArgs`
  (for example `--offline`). Do not configure a mirror unless the user asks.
  A sandbox that blocks loopback sockets or Gradle's daemon can make a local build
  fail; the real build log usually says so.
- **A JDK mismatch (`inconsistent JVM-target compatibility`, unsupported class
  file version)** — use a JDK the pinned Android Gradle Plugin accepts (17–21 here).
  The generated project pins one JVM target for Java and Kotlin from the JDK in use.
- **The project has no Gradle wrapper** — install Gradle once and run
  `gradle wrapper --gradle-version 8.9`, or call `android_build_app` which does the
  same clamped to at least 8.9. Projects made by `android_create_app` already ship
  the bundled Gradle 8.11.1 wrapper (`gradlew` / `gradlew.bat`).

## App behaviour and launch

- **Theme or language switch does not apply at runtime** — the Activity may declare
  `android:configChanges="uiMode"` without handling `onConfigurationChanged`. Remove
  `uiMode` from `configChanges` or recreate the Activity explicitly.
- **Screenshot exists but the app did not start** — a screenshot is not proof. Read
  `android_launch_app`'s `launchVerification`, `warning` and `processAlive` fields.
  `am start -W` can report `Status: timeout` while the Activity is already resumed;
  the provider confirms it through `dumpsys activity activities` before calling the
  launch successful. A dead process or an `am start` error is a failed launch.
- **The app exits immediately after launch** — read `android_logs` (add
  `applicationId` for the app's own PID) and fix the crash before re-verifying.
- **The screenshot shows the launcher or a system dialog** — not an app launch.
  Check the focused component and dismiss the dialog, then re-capture.
- **`INSTALL_FAILED_UPDATE_INCOMPATIBLE` / signature mismatch** — never automatically
  uninstall the existing app: its data would be lost. Ask the user; use the same
  signing key, or get explicit permission to uninstall.

## UI automation and text input

- **Keyboard or dialog changed the layout** — cached coordinates go stale as soon as
  the keyboard opens or an overlay appears. Call `android_ui_resolve` again after the
  transition, then tap the fresh coordinate.
- **`hint` says few semantic nodes matched** — the screen may be a WebView or
  custom-drawn. Use `android_screenshot` plus coordinate gestures; a sparse tree is
  not evidence of an empty app.
- **Text is refused: `non-ASCII`** — `adb shell input text` only types ASCII reliably.
  If the user needs Chinese or other non-ASCII text, the device must already have
  ADBKeyBoard installed and enabled; `android_ui_type_text` uses its base64 broadcast
  when available and restores the previous IME. The plugin never installs input
  methods automatically. `android_ui_status` reports `adbKeyboard`.
- **Text is refused: control character** — newlines and tabs are rejected because
  `adb shell input text` cannot carry them safely. Type the text without them and use
  `android_ui_keyevent ENTER` where a newline is intended.
- **A literal `%s` or `%` in text looks wrong** — `android_ui_type_text` splits around
  each `%` into separate `input text` calls, so a literal `%s` is typed as written.
- **`android_ui_describe` says the dump failed** — the screen may be blank, a secure
  window may be in front, or another dump on the same device ended this one. The
  provider serializes dumps per serial and retries a displaced dump once; retry after
  the app has settled.
- **No `android_ui_*` output on this device** — `android_ui_status` reports
  `uiAutomator` and `adbInput` separately; plain tap/swipe/type/key still work without
  device-side UI Automator.

## Devices and emulators

- **`adb` says `unauthorized`** — accept the RSA prompt on the phone; if none appears,
  revoke USB debugging authorizations and reconnect. Never copy private adb keys.
- **More than one device or emulator is ready** — pass `serial` (or set
  `defaultSerial`). The implicit pick refuses ambiguous candidates instead of taking
  the first. Passing both `serial` and `avd` requires them to name the same running
  emulator.
- **An AVD start fails quickly on architecture** — the emulator cannot run an x86/x86_64
  system image on an arm64 host, nor an arm image on an x86/x86_64 host. Use an image
  matching the host; `android_list_avds` and `android_preflight` report the ABI.
- **Emulator boot timeout** — read the emulator log path in the error, check that
  `emulator -accel-check` succeeds, and give the first cold start more time instead of
  retrying blindly. A boot that times out terminates the emulator it started so it
  cannot hold the AVD lock.
- **Physical phone not offered by the IDE/UVC** — confirm USB debugging is on and the
  USB mode allows data. Common paths: Pixel: Settings → About phone → tap Build
  number seven times → Developer options → USB debugging. Xiaomi HyperOS/MIUI:
  Settings → About phone → tap OS version; enable USB debugging and
  "Install via USB" (may require a signed-in account). OPPO/OnePlus/realme
  ColorOS: Settings → About device → Version → tap Build number; Developer options.
  vivo OriginOS: Settings → About phone → Version information → Software version;
  Developer options. Samsung: Settings → About phone → Software information → tap
  Build number; Developer options. Huawei/Honor: Settings → About phone → tap Build
  number; Developer options → USB debugging.
- **First install needs a connected device** — if none is attached and no AVD is
  usable, generate source and disclose that build/run could not be performed; do not
  invent a runtime result.

## Evidence discipline

Keep the four claims separate: the build succeeded; the APK installed; the launcher
verified a running foreground process; and a human/model actually inspected a fresh
screenshot and repeated interaction. Only the last is UI verification. After any tap,
typing or navigation, fetch the tree/screenshot again before claiming the state
changed. Never deliver an old APK or screenshot as the current build's evidence.
