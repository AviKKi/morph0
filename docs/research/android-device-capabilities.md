# Android SMS, sensor and location access for a sideloaded Host on API 36

Research for issue #14. Question: what does Android (Host `targetSdkVersion` 36, sideloaded APK, no Play Store) allow for each **Bridge** device Capability, and what must the **Host** do to get it? Feeds #8 (Bridge API and Capability consent).

## Sources and pins

- **developer.android.com** pages, read 2026-12-02 (linked inline).
- **AOSP** at tag `android-16.0.0_r1` (Android 16 = API 36) unless a line says otherwise. Android 15 code is at `android-15.0.0_r1`. Links point at those tags.

**Verified** means I read it in the docs or in AOSP source at the pinned tag. **Inference** means I reasoned from what I read but did not run it. **Run to settle** names the exact on-device check that would settle an open point. No emulator or device was used.

## Answer in one screen

| Capability | Android permission (Host manifest) | User flow for a sideloaded Host | API | Main gotcha |
|---|---|---|---|---|
| `sms.read` | `READ_SMS` (dangerous, hard-restricted) | On Android 15+, if the APK was installed from a file or browser download: **restricted-settings (ECM) block**. The user must go to App info > ⋮ > *Allow restricted settings*, then grant SMS. | `ContentResolver.query(Telephony.Sms.Inbox.CONTENT_URI, …)` | ECM block. OTP messages are hidden for 3 h on Android 17. RCS chats are probably not in the provider. |
| `sensors` (accel, gyro, magnetometer, light, proximity, pressure…) | none (add `HIGH_SAMPLING_RATE_SENSORS`, normal, install-time) | none | `SensorManager.registerListener` | Events stop when the Host is in the background. Capped at 200 Hz unless the Host declares `HIGH_SAMPLING_RATE_SENSORS`. |
| `sensors` step counter / detector | `ACTIVITY_RECOGNITION` (dangerous, runtime) | Normal runtime dialog ("Physical activity") | same | Without the grant, enabling the sensor is refused. |
| location (foreground only) | `ACCESS_COARSE_LOCATION` + `ACCESS_FINE_LOCATION`, requested together | Normal runtime dialog: Precise/Approximate × While using / Only this time / Don't allow | `LocationManager.getCurrentLocation` / `requestLocationUpdates` with `FUSED_PROVIDER` when present. Play services not needed. | The user may grant only approximate. A downgrade to approximate, or any revoke, kills the Host process. |

One rule applies to every Capability: **revoking any Android runtime permission kills the whole Host process**, which takes down every Mini App with it. A per-Mini App Capability revoke must therefore be enforced only in the Bridge and must never call into Android.

## `sms.read`

### Permission and query shape (verified)

- `READ_SMS` is `protectionLevel="dangerous"` with `permissionFlags="hardRestricted"`: [`core/res/AndroidManifest.xml#1021`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/core/res/AndroidManifest.xml#1021).
- **Hard-restricted is not a blocker for a sideload.** `SessionParams.installFlags` defaults to `INSTALL_ALL_WHITELIST_RESTRICTED_PERMISSIONS` ([`PackageInstaller.java#2741`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/core/java/android/content/pm/PackageInstaller.java#2741)), and the javadoc says "Initially, all restricted permissions are allowlisted" ([`#3133`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/core/java/android/content/pm/PackageInstaller.java#3133)). `adb install` also allowlists everything unless you pass `--restrict-permissions` ([`PackageManagerShellCommand.java#1982`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/services/core/java/com/android/server/pm/PackageManagerShellCommand.java#1982)). Without that allowlist, the system refuses to grant the permission ("Cannot grant hard restricted non-exempt permission", [`PermissionManagerServiceImpl.java#1456`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/services/core/java/com/android/server/pm/permission/PermissionManagerServiceImpl.java#1456)).
- **No default-SMS-app requirement for reading.** "Only the default SMS app … is able to write to the SMS Provider … Other apps that are not selected as the default SMS app can only *read* the SMS Provider" ([`Telephony`](https://developer.android.com/reference/android/provider/Telephony)). The "be the default handler" rule in [requesting permissions](https://developer.android.com/training/permissions/requesting#request-default-handler) applies only to apps published on the Play Store.
- Query: `contentResolver.query(Telephony.Sms.Inbox.CONTENT_URI /* content://sms/inbox */, projection, selection, args, "date DESC")`. Useful columns, from [`Telephony.TextBasedSmsColumns`](https://developer.android.com/reference/android/provider/Telephony.TextBasedSmsColumns): `_id`, `thread_id`, `address`, `body`, `date`, `date_sent`, `read`, `type`, `sub_id`. Gate on `PackageManager.FEATURE_TELEPHONY`; the docs note the provider is not on every device.

### Restricted settings / Enhanced Confirmation Mode (ECM) blocks SMS on Android 15+ (verified)

The Android 13 "restricted settings" covered accessibility and notification listeners. **Android 15 replaced it with Enhanced Confirmation Mode, and ECM explicitly protects the SMS permissions.**

- Protected list (Android 16): `SEND_SMS`, `RECEIVE_SMS`, `READ_SMS`, `RECEIVE_MMS`, `RECEIVE_WAP_PUSH`, `READ_CELL_BROADCASTS`, the whole `SMS` group, plus device admin, accessibility, notification access, overlay, usage stats, and the dialer/SMS roles: [`EnhancedConfirmationService.java#119-138`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-16.0.0_r1/service/java/com/android/ecm/EnhancedConfirmationService.java#119). The list is the same at [`android-15.0.0_r1#120`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-15.0.0_r1/service/java/com/android/ecm/EnhancedConfirmationService.java#120) and on AOSP `main`.
- **Which apps are guarded** ([`isPackageEcmGuarded`, #353-400](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-16.0.0_r1/service/java/com/android/ecm/EnhancedConfirmationService.java#353)):
  - Always trusted: preinstalled apps, and apps signed with an allowlisted certificate.
  - **Always guarded:** `packageSource == PACKAGE_SOURCE_LOCAL_FILE` or `PACKAGE_SOURCE_DOWNLOADED_FILE`.
  - Otherwise, an app is trusted if its immediate installer is preinstalled or allowlisted.
- The system Package Installer sets exactly those sources when the user taps an APK: `DOWNLOADED_FILE` if a referrer URI is present, otherwise `LOCAL_FILE` ([`InstallRepository.kt#388-392`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/packages/PackageInstaller/src/com/android/packageinstaller/v2/model/InstallRepository.kt#388)). **So a Host installed from Files, a browser or a chat attachment is ECM-guarded.**
- **The grant dialog is replaced.** `GrantPermissionsActivity.blockRestrictedPermissions` removes the ECM-restricted permissions from the request and shows the "restricted setting" dialog instead ([`GrantPermissionsActivity.java#473-545`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-16.0.0_r1/PermissionController/src/com/android/permissioncontroller/permission/ui/GrantPermissionsActivity.java#473)). This applies only on Android 15+ with the `enhanced_confirmation_mode_apis_enabled` flag.
  - That dialog sets the app's state to "acknowledged" ([`EnhancedConfirmationDialogActivity.kt#87`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-16.0.0_r1/PermissionController/src/com/android/permissioncontroller/ecm/EnhancedConfirmationDialogActivity.kt#87)).
  - **On every later request, the SMS permissions are dropped silently, with no UI** ([`#513`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-16.0.0_r1/PermissionController/src/com/android/permissioncontroller/permission/ui/GrantPermissionsActivity.java#513), `wasEcmDialogAlreadyShown` → `isClearRestrictionAllowed`).
- The restriction can be lifted only after that acknowledgement: `clearRestriction` throws unless the state is `GUARDED_AND_ACKNOWLEDGED` ([`#289-306`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-16.0.0_r1/service/java/com/android/ecm/EnhancedConfirmationService.java#289)). **So the Host must trigger the dialog once before the user can allow anything.**
- The flag shipped on: `EnhancedConfirmationManager` is present in the finalized Android 15 system API ([`framework-s/api/system-current.txt#4`](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-15.0.0_r1/framework-s/api/system-current.txt#4)). (Inference: a `@FlaggedApi` only lands in a finalized API surface when its flag is enabled in that release.)
- User steps, from [Google's help page](https://support.google.com/android/answer/12623953): Settings > Apps > *the app* > ⋮ More > **Allow restricted settings** > follow the prompts (device credential).

**Host flow for `sms.read` (inference built from the verified pieces above):**

1. The first time a Mini App needs `sms.read`, call `requestPermissions(READ_SMS)`. On an ECM-guarded Host this shows the system "Restricted setting" dialog and returns denied.
2. Show a Host screen explaining the next step, with a button that launches `Settings.ACTION_APPLICATION_DETAILS_SETTINGS` (`package:<host>`). Text: "tap ⋮, then *Allow restricted settings*, then Permissions > SMS > Allow".
3. On return, call `checkSelfPermission(READ_SMS)`. If it is still denied, call `requestPermissions` again; once the restriction is cleared this shows the normal dialog.
4. The Host cannot query ECM state, because `isRestricted` needs the system-only `MANAGE_ENHANCED_CONFIRMATION_STATES` ([API](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-15.0.0_r1/framework-s/api/system-current.txt#8)). Treat "denied, no dialog shown" on Android 15+ as "probably ECM".

**Developer escape hatch (inference):** with `adb install`, the session comes from shell and the installer is recorded as `com.android.shell` ([`PackageInstallerService.java#723-729`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/services/core/java/com/android/server/pm/PackageInstallerService.java#723)). That is a preinstalled system package and the source is not a file source, so the Host should not be guarded. `adb install -g` also grants all runtime permissions up front ([docs](https://developer.android.com/training/permissions/requesting#grant-all)).

### Other SMS gotchas

- **OTP hiding (verified):** on **Android 17 devices, for all apps whatever their target SDK**, WebOTP-format messages (and, as before, SMS-Retriever-hash messages) are withheld for **3 hours**: "SMS provider database queries are filtered" ([Android 17 behaviour changes](https://developer.android.com/about/versions/17/behavior-changes-all#sms-otp-protection)). Standard OTP SMS are filtered too once the app targets 37. The Host targets 36, so only the first part applies. The filtering is silent: the rows are simply absent.
- **New-message events** need `RECEIVE_SMS` for `SMS_RECEIVED_ACTION`, which is also ECM-protected. Inference: a `ContentObserver` on `content://sms` under `READ_SMS` alone is the lighter option. **Run to settle:** register the observer and receive an SMS.
- **RCS / chat messages** in Google Messages are, I believe, not stored in the SMS provider (unverified; no primary source found). **Run to settle:** compare `content://sms` against what Messages shows on an RCS-enabled phone.
- Dual-SIM: filter or label by `sub_id`.

## `sensors`

- **No permission** is needed for sensors without a `requiredPermission`: `canAccessSensor` returns true immediately ([`SensorService.cpp#2309`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#2309)). That covers the accelerometer, gyroscope, magnetometer, light, proximity, pressure, rotation vector and the rest.
- **Step counter / step detector** require `ACTIVITY_RECOGNITION` plus its app-op ([`Sensor.cpp#178-190`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/libs/sensor/Sensor.cpp#178); [docs](https://developer.android.com/develop/sensors-and-location/sensors/sensors_motion#sensors-motion-stepcounter)). It is a dangerous runtime permission ([manifest #1716](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/core/res/AndroidManifest.xml#1716)) and is not ECM-protected.
  - The sensor still appears in `getSensorList` (the list is not filtered, [#1522](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#1522)), but enabling it is refused ("Tried enabling … without holding", [#2047](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#2047)).
  - Inference: `registerListener` returns `false`. **Run to settle:** call it without the grant and log the return value.
- **Heart rate** (out of scope, for reference): on API 36 it needs `android.permission.health.READ_HEART_RATE`, not `BODY_SENSORS` ([Android 16 changes](https://developer.android.com/about/versions/16/behavior-changes-16#health-fitness-permissions); [`Sensor.cpp#123`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/libs/sensor/Sensor.cpp#123)).
- **Rate cap (verified):**
  - **Which sensors:** for target ≥ 31, accelerometer, gyroscope and magnetometer (including the uncalibrated variants) are capped at 200 Hz (a 5 ms period) via `registerListener`, and at `RATE_NORMAL` (about 50 Hz) via `SensorDirectChannel` ([docs](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview#sensors-rate-limiting); [`SensorService.h#71`](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.h#71); [capped set #2668](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#2668)).
  - **How to lift it:** declare `HIGH_SAMPLING_RATE_SENSORS`. It is `protectionLevel="normal"`, so it is granted at install with no prompt ([manifest #1849](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/core/res/AndroidManifest.xml#1849)).
  - **Docs vs source:** the docs say an over-rate request throws `SecurityException`. In source, the request is silently clamped, and an error is returned only for a **debuggable** package ([#2677-2692](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#2677)). So a debug build of the Host can crash where a release build would not.
  - **Mic toggle:** if the user turns the microphone privacy toggle off, the cap applies even with the permission ([#2690](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#2690); docs note).
- **Background (verified):** since Android 9, apps in the background get no events from continuous, on-change or one-shot sensors ([docs](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview#only-gather-sensor-data-in-the-foreground)); it is enforced through the UID-active check ([#535](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#535)). The Bridge should unregister in `onPause` and tell Mini Apps that sensor streams pause.
- **"Sensors Off"** (the global sensor-privacy toggle) disables all sensors for every app ([#2730-2741](https://android.googlesource.com/platform/frameworks/native/+/refs/tags/android-16.0.0_r1/services/sensorservice/SensorService.cpp#2730)). The Host cannot detect it through a permission check.

## Location (foreground only)

- **Request both permissions together.** On target ≥ 31, requesting `ACCESS_FINE_LOCATION` alone is wrong: the system logs "ACCESS_FINE_LOCATION must be requested with ACCESS_COARSE_LOCATION" and some Android 12 builds ignore the request ([docs](https://developer.android.com/develop/sensors-and-location/location/permissions/runtime#approximate-request)).
  - **The dialog:** Precise / Approximate × *While using the app* / *Only this time* / *Don't allow*. Choosing Approximate grants only `ACCESS_COARSE_LOCATION`.
  - **Upgrading:** request both again to get "Change to precise location".
  - **Neither permission is ECM-protected**, so no restricted-settings step is needed.
- **Foreground only:** the system counts access as foreground while an activity is visible, or during a `location`-type foreground service. Do not declare `ACCESS_BACKGROUND_LOCATION` ([docs](https://developer.android.com/develop/sensors-and-location/location/permissions#foreground)).
- **Approximate grant:** if only coarse is granted, "providers will still return location results, but the exact location will be obfuscated to a coarse level of accuracy". The docs put that at roughly 3 km² ([`LocationManager`](https://developer.android.com/reference/android/location/LocationManager); [accuracy](https://developer.android.com/develop/sensors-and-location/location/permissions#accuracy)). The Bridge should report which accuracy it actually has.
- **Without Play Services (verified API facts):**
  - **Provider:** `LocationManager.FUSED_PROVIDER` ("fused", API 31) is "if present". Check it with `hasProvider()` (API 31) and fall back to `GPS_PROVIDER` / `NETWORK_PROVIDER`.
  - **One-shot fix:** `getCurrentLocation(provider, LocationRequest, CancellationSignal, Executor, Consumer)` (API 31) may activate sensors and calls back exactly once, possibly with `null`.
  - **Streaming:** use `requestLocationUpdates(provider, LocationRequest, Executor, LocationListener)`.
  - **Errors:** both throw `SecurityException` without a location permission.
  - **Master switch:** check `isLocationEnabled()` first. If it is off, send the user to `Settings.ACTION_LOCATION_SOURCE_SETTINGS`.
  - **Dependencies:** Google's `FusedLocationProviderClient` is a Play-services library and is not needed.
- **Android 17 location button:** the [location button](https://developer.android.com/guide/topics/permissions/private-alternatives/location-button) is a *Play policy* requirement for target-37 apps with session-only location. It does not bind a sideloaded target-36 Host.

## Revocation while the Host is running (verified)

- **Any revoke kills the process.** When a runtime permission is revoked (from Settings, or a one-time grant expiring), `onPermissionRevoked` kills the app's UID with `KILL_APP_REASON_PERMISSIONS_REVOKED` ([`PermissionManagerServiceImpl.java#343-365`](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-16.0.0_r1/services/core/java/com/android/server/pm/permission/PermissionManagerServiceImpl.java#343)). The docs agree: "if the user revokes … your app's process terminates" ([requesting](https://developer.android.com/training/permissions/requesting#one-time-process-terminates)).
- **Location downgrade also restarts it.** Moving location from precise to approximate restarts the process ([docs caution](https://developer.android.com/develop/sensors-and-location/location/permissions/runtime#approximate-request)).
- **Consequence for the Host:**
  - Persist Mini App state continuously, not on `onDestroy`.
  - On the next launch, `ActivityManager.getHistoricalProcessExitReasons` reports `REASON_PERMISSION_CHANGE`, so the Host can explain what happened.
  - Re-check `checkSelfPermission` before every Bridge call. A grant can also change without a kill, for example through the one-time permission or auto-reset paths.
- **Repeated denials:** denying twice is permanent ("don't ask again"); after that, only Settings can grant ([docs](https://developer.android.com/training/permissions/requesting#handle-denial)).
- **Auto-reset:** permissions of an app unused for a few months are reset ([docs](https://developer.android.com/training/permissions/requesting#auto-reset-permissions-unused-apps)).

## Open points (run to settle)

1. On a Pixel running Android 16, install the Host from Files, then request `READ_SMS`. Confirm the ECM dialog, then the silent deny on the second request, then that the ⋮ *Allow restricted settings* item appears only after the dialog has been shown.
2. Install with `adb install` (no `-g`) and run `adb shell appops get <pkg> ACCESS_RESTRICTED_SETTINGS`. Confirm the Host is not guarded.
3. Log the `registerListener` return value for the step counter without `ACTIVITY_RECOGNITION`.
4. Check whether RCS chats appear in `content://sms`.
5. Check whether a `ContentObserver` on `content://sms` fires under `READ_SMS` alone.
6. OEM skins (Samsung One UI and others) may add their own sideload or permission blocks. None were checked.
