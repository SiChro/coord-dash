---
name: Mobile app
about: iOS, Android or both
group: Software
---
# Mobile app

Platform and tools: <for example iOS 18 and later, Swift 6, SwiftUI, Xcode 26>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Build: `<build command>`
- Test: `<test command, with the simulator's name>`
- Style: `<lint command>`

## Writing the app
- Follow the platform's own rules for navigation, back, sheets and text sizes before inventing something.
- Nothing slow on the main thread: network, files and pictures load in the background.
- Every screen handles: loading, empty, no network, error, and very long text.
- Support large text, screen readers, dark mode and small phones. Touch targets are at least 44 points (48 dp on Android).
- All text the user sees is in the translation files, not in the code.
- Data survives an update: changes to stored data need a migration and a test with data of the previous version.

## Privacy
- Ask for a permission only at the moment it is needed, with a reason in plain words. The app stays usable if the answer is no.
- Keep tokens in the Keychain or Keystore, never in preferences or logs.

## Check your work
- Build, run the tests, then start the app in a simulator and walk through the change yourself. Take a screenshot of every changed screen, light and dark.
- Turn the network off once and see what happens.

## Limits
- Ask first: new packages, new permissions, a higher minimum version, changes to signing, project settings or purchases.
- Never: commit certificates or keys, upload a build, change the version number without being told to.

## Done means
Builds without new warnings, tests pass, the changed screens are looked at in both modes, and the report says on which device and system version.
