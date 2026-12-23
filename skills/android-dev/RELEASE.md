# Android release and signing hygiene

This plugin builds debug variants by default. Follow this checklist only when the
user explicitly asks for a release build or publication.

## Before building

- Confirm the application id, variant and artefact format (APK or Android App Bundle).
  A debug APK is never a production deliverable.
- A release build needs a signing configuration. Keep the keystore outside the source
  tree and never paste passwords or key material into build files, command arguments,
  logs or chat. Prefer the user's existing Gradle properties/environment-based
  signing setup; do not invent credentials.
- Check that `keystore`, `*.jks`, `*.keystore`, `local.properties` and signing
  passwords are git-ignored before delivering source. Never commit them.

## Verify before delivery

- Build the requested variant with `android_build_app` (for example `variant: release`)
  and read the returned log on failure.
- Verify the produced artefact cryptographically: `apksigner verify --verbose
  --print-certs <apk>` (bundletool validates an AAB). Record the SHA-256 of the exact
  file you deliver.
- If a device target is available, install and launch the release build with the same
  `serial`, then read `launchVerification`, `warning` and `processAlive`. Do not
  present an older binary as verification of a newer build.
- Report only the checks actually run. Disclose skipped signing, installation or
  device verification in plain words.

## Distribution notes

- Google Play requires its own account, listing materials, target API policy and
  review. Publication is a user-authorized action; do not upload to third-party
  services without explicit permission.
- Never automatically uninstall a previously installed app to resolve a signing
  conflict; that destroys app data. Ask the user to uninstall or sign with the same
  key.
- Keep the private signing key secure and backed up by the user. Losing a signing key
  affects update continuity; it is not the same key as an upload key.
