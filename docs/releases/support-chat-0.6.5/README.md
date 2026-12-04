# Meldiq Android 0.6.5 (45)

This patch is for the portable Android 0.6.4 (44) source used for the 4 December 2026 internal release. The preceding Git branch contains an older version of the app. Its tree alone cannot be used as the version 44 baseline.

The patch adds support notifications through the messages channel, inline photos, voice recording and playback, the grouped conversation layout, localised labels and focused tests. It contains only changes made for this release. The accompanying source-files.json records the input and output SHA-256 values. The release workspace already includes the changes.

To apply on a matching version 44 tree run `git apply --check docs/releases/support-chat-0.6.5/Meldiq-0.6.4-44-to-0.6.5-45.patch` and then repeat without `--check`. Test with `./gradlew :app:testDebugUnitTest --tests '*GriipBuddySupport*' --tests '*VoiceNotesTest'` from the android subdirectory. Build the production bundle with `./gradlew :app:bundleRelease`. Use the existing Play upload key for signing. No app bundle, credentials or signing material are part of this patch.
