# Android Environment Setup

> Companion resource of the `android-dev` skill shipped by
> `@zhz8888/dsh-android-emulator-helper`. Resolve it relative to this skill's base
> directory.


Use this procedure only when `android_preflight` reports that the Android development environment is not ready.

The goal is to make the environment ready with deterministic shell commands, then return to the plugin tools. There is no separate setup tool.

## Requirements

What the tools need, and what only some workflows need:

- **Android SDK with platform-tools** — every device action. `adb` comes from
  the SDK, and the plugin falls back to the SDK's own copy when `adb` is not on
  `PATH`.
- **An SDK platform and build-tools** — every build. The API level and the
  build-tools version come from the configuration page, and a generated project
  pins the build-tools version.
- **A JDK 17 or newer** — every build. The `jdkMajor` setting (17 by default)
  is a preference: the nearest installed major is used when that one is
  missing, and the generated project's JVM target follows the JDK in use,
  clamped to 17–21.
- **Gradle** — a generated project already ships the bundled Gradle 8.11.1
  wrapper (`gradlew` / `gradlew.bat`), so it needs no global Gradle; the first
  build downloads that distribution if it is not already cached. A project that
  ships its own wrapper needs no global Gradle either. Only a hand-written
  project without a wrapper needs global Gradle 8.9 or newer, so
  `android_build_app` can generate one; that wrapper is never below 8.9, the
  floor the bundled Android Gradle Plugin 8.7.3 accepts.
- **`emulator` and one AVD** — emulator workflows only. A ready USB device
  satisfies every device tool; `avdmanager` is only needed to create an AVD.
- **Node.js `^24.22.3` or `>=26.13.1`** — the DSH 0.3 host runtime, which the
  harness provides. The plugin itself needs DSH ≥ 0.3.0-rc.1.

## Configurable Defaults

Open this plugin's page in DSH's **Plugins** panel (Plugins → Installed
plugins → Android Emulator Helper → **Configure**) to edit all 18 settings in
their 6 groups: the Android SDK path, default AVD, JDK major version, Android
API level, build-tools version, system image variant/ABI and the rest.
`android_preflight` reports the effective defaults, and the same page has a
**Run diagnostic** button that runs the whole diagnostic.

The commands in this file read the environment variables below, and the plugin
reads those same seven variables as a fallback for the fields that have one, so
an existing ZCode or CI setup keeps working without editing the configuration
page. The resolution order is always: configuration page → environment variable
→ declared default.

Use those configured values instead of inventing versions. The documented fallback defaults are:

- `ANDROID_PLUGIN_SDK_PATH=` for auto-detection
- `ANDROID_PLUGIN_JDK_MAJOR=17`
- `ANDROID_PLUGIN_BUILD_TOOLS_VERSION=35.0.0`
- `ANDROID_PLUGIN_DEFAULT_AVD=medium_phone`
- `ANDROID_PLUGIN_API_LEVEL=35`
- `ANDROID_PLUGIN_SYSTEM_IMAGE_VARIANT=default`
- `ANDROID_PLUGIN_SYSTEM_IMAGE_ABI=` for host-based auto selection

The Windows PowerShell 7 (`pwsh`) setup commands also accept these shell
environment overrides when you run them directly; they are not plugin user
config and are not settings-page values:

- `ANDROID_PLUGIN_DEFAULT_PROFILE=medium_phone`
- `ANDROID_PLUGIN_WINDOWS_JDK_WINGET_PACKAGE=EclipseAdoptium.Temurin.17.JDK` —
  the winget package the Windows JDK step installs; it follows the configured
  JDK major unless it is set

## Guardrails

- Use explicit long timeouts for install commands, normally 10-30 minutes.
- Do not run `brew`, `sdkmanager`, `avdmanager`, or PowerShell 7 installers in the background.
- Do not pipe long installer output through `tail` only; preserve logs when useful.
- If a command asks for a password, administrator permission, or license acceptance, stop and ask the user to complete or approve that step.
- After each setup phase, re-run `android_preflight` and continue from the latest result.

## What the Diagnostic Checks

`android_preflight` — and the page's **Run diagnostic** button, which runs the
same checks — probes the machine in this order, so fix the first failing check
before moving on:

1. `Host OS` — macOS or Windows; Linux is not supported.
2. `Android SDK root` — the configured `sdkPath`, else `ANDROID_HOME`,
   `ANDROID_SDK_ROOT`, the Windows registry, the project's `local.properties`,
   then the common install paths on every drive.
3. `Android plugin defaults` — always passes; it echoes the effective settings
   (API level, build-tools, system image, JDK major, default AVD, auto-start).
4. `adb`, `emulator`, `sdkmanager`, `avdmanager` — each is looked up in the
   resolved SDK root first and on `PATH` second, then run (`adb version`,
   `emulator -version`, `sdkmanager --version`, `avdmanager list avd`).
5. `Java` — the JDK the plugin would use. The requested major is a preference,
   so a machine with only a newer or an older JDK still reports what it found.
6. `Gradle` — the project's wrapper, or `gradle` on `PATH`.
7. `Emulator acceleration` — Windows only, and only when the emulator binary
   was found (`emulator -accel-check`).
8. `Android Virtual Devices` — the AVD directory first, then
   `emulator -list-avds`.
9. `ADB devices` — the connected devices and emulators.

The emulator-only checks — `emulator`, `avdmanager`, `Android Virtual Devices`
and `Emulator acceleration` — do not fail the verdict while a ready USB device
is attached. `ADB devices` does not fail it either while the plugin could still
start an emulator itself: auto-start on, and the emulator, AVD and acceleration
checks passing.

## Quick Fix: Gradle Not Found

If `android_preflight` only reports `Gradle` as `not found`, do not reinstall the Android SDK. Install Gradle, then re-run `android_preflight`.

macOS:

```bash
brew list gradle >/dev/null 2>&1 || brew install gradle
gradle -v
```

Windows PowerShell 7 (`pwsh`):

```pwsh
winget install --id Gradle.Gradle --exact --source winget --accept-source-agreements --accept-package-agreements --silent
gradle -v
```

Generated projects already include the Gradle 8.11.1 wrapper and need no global Gradle. A project with its own `gradlew` / `gradlew.bat` also needs no global Gradle. Install global Gradle only for a hand-written project without a wrapper, or to let `android_build_app` generate one (pinned to the installed version, never below 8.9).

## macOS

### Detect Current State

```bash
JDK_MAJOR="${ANDROID_PLUGIN_JDK_MAJOR:-17}"
uname -s
command -v brew || true
/usr/libexec/java_home -V 2>&1 || true
test -x "/opt/homebrew/opt/openjdk@$JDK_MAJOR/libexec/openjdk.jdk/Contents/Home/bin/java" && "/opt/homebrew/opt/openjdk@$JDK_MAJOR/libexec/openjdk.jdk/Contents/Home/bin/java" -version
command -v gradle || true
command -v sdkmanager || true
command -v adb || true
command -v emulator || true
echo "ANDROID_HOME=$ANDROID_HOME"
echo "ANDROID_SDK_ROOT=$ANDROID_SDK_ROOT"
```

### Install JDK

Prefer the Homebrew formula. It is more reliable for headless setup than the JDK cask, and the plugin can inject its `JAVA_HOME` into child processes.

The configured major is a preference, not a requirement: the plugin uses the nearest installed JDK — the requested major first, then a newer one, then an older one — so a machine that already has a JDK 21 or 24 builds without this step.

Homebrew `openjdk@<major>` is keg-only. That means `java` and `/usr/libexec/java_home` may still fail until `JAVA_HOME`/`PATH` are set, or until the optional system symlink is created.

```bash
JDK_MAJOR="${ANDROID_PLUGIN_JDK_MAJOR:-17}"
brew list "openjdk@$JDK_MAJOR" >/dev/null 2>&1 || brew install "openjdk@$JDK_MAJOR"
export JAVA_HOME="/opt/homebrew/opt/openjdk@$JDK_MAJOR/libexec/openjdk.jdk/Contents/Home"
export PATH="$JAVA_HOME/bin:/opt/homebrew/bin:$PATH"
java -version
```

If the user wants Java visible to `/usr/libexec/java_home`, ask before running the privileged symlink:

```bash
JDK_MAJOR="${ANDROID_PLUGIN_JDK_MAJOR:-17}"
sudo ln -sfn "/opt/homebrew/opt/openjdk@$JDK_MAJOR/libexec/openjdk.jdk" "/Library/Java/JavaVirtualMachines/openjdk-$JDK_MAJOR.jdk"
```

Only write shell startup files after user confirmation:

```bash
JDK_MAJOR="${ANDROID_PLUGIN_JDK_MAJOR:-17}"
printf '\nexport JAVA_HOME=/opt/homebrew/opt/openjdk@%s/libexec/openjdk.jdk/Contents/Home\nexport PATH="$JAVA_HOME/bin:$PATH"\n' "$JDK_MAJOR" >> ~/.zshrc
```

### Install Gradle

Generated projects include the Gradle 8.11.1 wrapper (`./gradlew` / `gradlew.bat`). Global Gradle is needed only for an older project whose wrapper is missing; `android_build_app` can generate one when `gradle` is available.

```bash
brew list gradle >/dev/null 2>&1 || brew install gradle
```

### Install Android Command-Line Tools

```bash
brew list --cask android-commandlinetools >/dev/null 2>&1 || brew install --cask android-commandlinetools
```

Use the SDK root the configuration page's `sdkPath` names if it is set; otherwise use the Homebrew cask location. The plugin searches the same places — the configured path, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, the project's `local.properties`, then the common install paths — and the first one that really holds an SDK wins:

```bash
JDK_MAJOR="${ANDROID_PLUGIN_JDK_MAJOR:-17}"
export ANDROID_HOME="${ANDROID_PLUGIN_SDK_PATH:-/opt/homebrew/share/android-commandlinetools}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export JAVA_HOME="/opt/homebrew/opt/openjdk@$JDK_MAJOR/libexec/openjdk.jdk/Contents/Home"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:/opt/homebrew/bin:$PATH"
sdkmanager --version
```

### Install SDK Packages

Default to the smaller `default` system image. Use `google_apis` only when the app needs Google APIs.

Image variants trade size for capabilities:

- `default`: smaller, enough for normal build/run testing.
- `google_apis`: larger, use when Google APIs are required.
- `google_apis_playstore`: largest, use only when Play Store services are required.

```bash
ANDROID_API_LEVEL="${ANDROID_PLUGIN_API_LEVEL:-35}"
ANDROID_BUILD_TOOLS_VERSION="${ANDROID_PLUGIN_BUILD_TOOLS_VERSION:-35.0.0}"
SYSTEM_IMAGE_VARIANT="${ANDROID_PLUGIN_SYSTEM_IMAGE_VARIANT:-default}"
if [ -n "${ANDROID_PLUGIN_SYSTEM_IMAGE_ABI:-}" ]; then
  SYSTEM_IMAGE_ABI="$ANDROID_PLUGIN_SYSTEM_IMAGE_ABI"
elif [ "$(uname -m)" = "arm64" ]; then
  SYSTEM_IMAGE_ABI="arm64-v8a"
else
  SYSTEM_IMAGE_ABI="x86_64"
fi
SYSTEM_IMAGE="system-images;android-$ANDROID_API_LEVEL;$SYSTEM_IMAGE_VARIANT;$SYSTEM_IMAGE_ABI"

sdkmanager --sdk_root="$ANDROID_HOME" --install \
  "cmdline-tools;latest" \
  "platform-tools" \
  "emulator" \
  "platforms;android-$ANDROID_API_LEVEL" \
  "build-tools;$ANDROID_BUILD_TOOLS_VERSION" \
  "$SYSTEM_IMAGE"
```

If the system image download times out, retry the exact command with a longer timeout and keep the output log. Avoid launching a second `sdkmanager` for the same package while the first one is still running.

If SDK licenses block installation, ask the user to approve license handling before running:

```bash
sdkmanager --sdk_root="$ANDROID_HOME" --licenses
```

### Create AVD

Only create an AVD when no ready USB device is available and the user needs a
new emulator target. Install the system image first — `avdmanager` asks before
downloading one, and the plugin's own `android_create_avd` always answers `no`
to that question.

```bash
AVD_NAME="${ANDROID_PLUGIN_DEFAULT_AVD:-medium_phone}"
DEVICE_PROFILE="${ANDROID_PLUGIN_DEFAULT_PROFILE:-medium_phone}"

avdmanager create avd \
  --name "$AVD_NAME" \
  --package "$SYSTEM_IMAGE" \
  --device "$DEVICE_PROFILE"
```

The name is the configured `defaultAvd` — the AVD `android_start_emulator` boots
— and the device profile is a separate `avdmanager` id such as `medium_phone`
or `pixel_7`.

If the AVD already exists, do not delete it unless the user explicitly confirms.

## Windows (PowerShell 7)

Run these commands in PowerShell 7 (`pwsh`). If `pwsh` is not installed, either
install it from Microsoft:

```pwsh
winget install --id Microsoft.PowerShell --exact --source winget --accept-source-agreements --accept-package-agreements
```

or run the plain tool invocations (`winget`, `sdkmanager.bat`, `avdmanager.bat`,
`gradle`, `emulator.exe`) directly in `cmd.exe`. The in-box Windows PowerShell
5.1 (`powershell.exe`) is not supported for this procedure: do not use it.

Run these commands step by step. They install the configured JDK and Android
Studio with `winget`, then use the Android SDK tools that Android Studio
installs. Keep the setup visible for review.

### Detect Current State

```pwsh
$PSVersionTable.PSVersion
where.exe java 2>$null
where.exe gradle 2>$null
where.exe sdkmanager 2>$null
where.exe avdmanager 2>$null
where.exe adb 2>$null
where.exe emulator 2>$null
Write-Output "ANDROID_HOME=$env:ANDROID_HOME"
Write-Output "ANDROID_SDK_ROOT=$env:ANDROID_SDK_ROOT"
```

### Install JDK, Gradle, and Android Studio

```pwsh
# Skip the JDK line when the machine already has a JDK 17 or newer: the
# configured major is a preference, and the plugin uses the nearest installed
# one.
$JdkMajor = if ($env:ANDROID_PLUGIN_JDK_MAJOR) { $env:ANDROID_PLUGIN_JDK_MAJOR } else { "17" }
$JdkPackage = if ($env:ANDROID_PLUGIN_WINDOWS_JDK_WINGET_PACKAGE) { $env:ANDROID_PLUGIN_WINDOWS_JDK_WINGET_PACKAGE } else { "EclipseAdoptium.Temurin.$JdkMajor.JDK" }
winget install --id "$JdkPackage" --exact --source winget --accept-source-agreements --accept-package-agreements --silent
winget install --id Gradle.Gradle --exact --source winget --accept-source-agreements --accept-package-agreements --silent
winget install --id Google.AndroidStudio --exact --source winget --accept-source-agreements --accept-package-agreements
```

### Confirm Android Command-Line Tools

Use Android Studio SDK Manager to install Android SDK Command-line Tools,
Android SDK Platform-Tools, Android Emulator, the configured Android platform,
build tools, and a system image. Avoid direct zip URLs here so the guide does
not need to maintain Google command-line tools package identifiers.

```pwsh
# Point this at the SDK root the configuration page's `sdkPath` names. With
# nothing configured the plugin finds %LOCALAPPDATA%\Android\Sdk, then every
# drive root's Android\Sdk — an SDK kept on another drive is found too.
$SdkRoot = if ($env:ANDROID_PLUGIN_SDK_PATH) { $env:ANDROID_PLUGIN_SDK_PATH } else { "$env:LOCALAPPDATA\Android\Sdk" }
if (-not (Test-Path $SdkRoot)) {
  $SdkRoot = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" |
    ForEach-Object { Join-Path $_.DeviceID "Android\Sdk" } |
    Where-Object { Test-Path (Join-Path $_ "platform-tools") } |
    Select-Object -First 1
}
if (-not $SdkRoot) {
  throw "No Android SDK found. Install Android Studio and its SDK, or set ANDROID_PLUGIN_SDK_PATH, then rerun android_preflight."
}
$SdkManager = Join-Path $SdkRoot "cmdline-tools\latest\bin\sdkmanager.bat"
if (-not (Test-Path $SdkManager)) {
  throw "Install Android SDK Command-line Tools from Android Studio SDK Manager, then rerun android_preflight."
}
```

Configure the current session:

```pwsh
$env:ANDROID_HOME = $SdkRoot
$env:ANDROID_SDK_ROOT = $SdkRoot

# A JDK the machine already has wins: the configured major is a preference, and
# the plugin uses the nearest installed one. Look in JAVA_HOME, then the vendor
# folders under Program Files, then a JDK kept on another drive.
$JavaHome = if ($env:JAVA_HOME) { $env:JAVA_HOME } else {
  Get-ChildItem -Path "$env:ProgramFiles\Eclipse Adoptium", "$env:ProgramFiles\Microsoft" -Directory -ErrorAction SilentlyContinue |
    Where-Object Name -Like "jdk*" |
    Sort-Object { [int](($_.Name -replace '^jdk-?', '') -replace '\D.*$', '') } -Descending |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $JavaHome) {
  $JavaHome = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" |
    ForEach-Object { Join-Path $_.DeviceID "Java" } |
    Where-Object { Test-Path $_ } |
    ForEach-Object { Get-ChildItem -Path $_ -Directory -ErrorAction SilentlyContinue } |
    Where-Object Name -Like "jdk*" |
    Sort-Object { [int](($_.Name -replace '^jdk-?', '') -replace '\D.*$', '') } -Descending |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $JavaHome) {
  throw "No JDK found. Install Temurin with winget (the command above), or set JAVA_HOME to a JDK 17 or newer."
}
$env:JAVA_HOME = $JavaHome
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\emulator;$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:Path"
```

Persist user-level environment variables when the user wants future terminals to inherit them:

```pwsh
[Environment]::SetEnvironmentVariable("ANDROID_HOME", $env:ANDROID_HOME, "User")
[Environment]::SetEnvironmentVariable("ANDROID_SDK_ROOT", $env:ANDROID_HOME, "User")
[Environment]::SetEnvironmentVariable("JAVA_HOME", $env:JAVA_HOME, "User")
```

Install SDK packages:

`sdkmanager` needs a JDK: the block above points `JAVA_HOME` at one.
Default to the smaller `default` system image.

```pwsh
$AndroidApiLevel = if ($env:ANDROID_PLUGIN_API_LEVEL) { $env:ANDROID_PLUGIN_API_LEVEL } else { "35" }
$BuildToolsVersion = if ($env:ANDROID_PLUGIN_BUILD_TOOLS_VERSION) { $env:ANDROID_PLUGIN_BUILD_TOOLS_VERSION } else { "35.0.0" }
$SystemImageVariant = if ($env:ANDROID_PLUGIN_SYSTEM_IMAGE_VARIANT) { $env:ANDROID_PLUGIN_SYSTEM_IMAGE_VARIANT } else { "default" }
$Abi = if ($env:ANDROID_PLUGIN_SYSTEM_IMAGE_ABI) { $env:ANDROID_PLUGIN_SYSTEM_IMAGE_ABI } elseif ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64-v8a" } else { "x86_64" }
$SystemImage = "system-images;android-$AndroidApiLevel;$SystemImageVariant;$Abi"

sdkmanager.bat --sdk_root="$env:ANDROID_HOME" --install `
  "cmdline-tools;latest" `
  "platform-tools" `
  "emulator" `
  "platforms;android-$AndroidApiLevel" `
  "build-tools;$BuildToolsVersion" `
  "$SystemImage"
```

If SDK licenses block installation, ask the user to approve license handling before running:

```pwsh
sdkmanager.bat --sdk_root="$env:ANDROID_HOME" --licenses
```

Create an AVD:

Only create an AVD when no ready USB device is available and the user needs a
new emulator target. Install the system image first — `avdmanager` asks before
downloading one, and the plugin's own `android_create_avd` always answers `no`
to that question.

```pwsh
$AvdName = if ($env:ANDROID_PLUGIN_DEFAULT_AVD) { $env:ANDROID_PLUGIN_DEFAULT_AVD } else { "medium_phone" }
$DeviceProfile = if ($env:ANDROID_PLUGIN_DEFAULT_PROFILE) { $env:ANDROID_PLUGIN_DEFAULT_PROFILE } else { "medium_phone" }

avdmanager.bat create avd `
  --name "$AvdName" `
  --package "$SystemImage" `
  --device "$DeviceProfile"
```

### Windows Emulator Acceleration

The command-line flow can install the SDK and create an AVD, but Windows emulator acceleration may still require user or administrator action.

Check acceleration:

```pwsh
emulator.exe -accel-check
```

If acceleration or drivers are missing:

- Ask the user to enable CPU virtualization in BIOS/UEFI if it is disabled.
- Prefer enabling Windows Hypervisor Platform / WHPX when available.
- If the emulator driver still needs setup, install Android Studio and ask the user to finish Device Manager or driver prompts:

```pwsh
winget install --id Google.AndroidStudio --exact --source winget --accept-source-agreements --accept-package-agreements
```

## Project Configuration

Generated projects include `gradle.properties`, create `local.properties` when the plugin can detect the SDK root, and write the bundled Gradle 8.11.1 wrapper under `gradlew`, `gradlew.bat` and `gradle/wrapper/`. If you need to repair an existing Android Gradle root manually:

Create `gradle.properties` when AndroidX or Compose dependencies are present:

```properties
android.useAndroidX=true
android.nonTransitiveRClass=true
org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
```

macOS:

```bash
printf 'sdk.dir=%s\n' "$ANDROID_HOME" > local.properties
```

Windows PowerShell 7 (`pwsh`):

```pwsh
$SdkDir = $env:ANDROID_HOME -replace '\\', '/'
"sdk.dir=$SdkDir" | Set-Content local.properties
```

If an existing project has no Gradle wrapper and global Gradle is installed (generated projects already include the wrapper):

macOS:

```bash
gradle wrapper --gradle-version 8.9
```

Windows PowerShell 7 (`pwsh`):

```pwsh
gradle wrapper --gradle-version 8.9
```

8.9 is the floor the bundled Android Gradle Plugin 8.7.3 accepts; the wrapper
`android_build_app` generates is pinned to the installed Gradle's version, never
below it.

## Final Verification

Re-run `android_preflight`. It is the definition of ready: the host OS, the
SDK root, `adb`, `emulator`, `sdkmanager`, `avdmanager`, Java, Gradle, the
AVDs and the connected devices are each probed, and every failing check prints
its own fix. A ready USB device satisfies the target without an AVD, so the
emulator-only checks do not block it; `ADB devices` may still show zero devices
before an emulator is started.
