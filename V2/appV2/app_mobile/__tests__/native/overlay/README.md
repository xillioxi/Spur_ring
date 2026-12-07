# Cross-app transcript overlay regression

Run from the mobile project with a disposable, unlocked Android Emulator and a Spur APK signed with the project's Android debug key. The runner uses Python 3, a JDK, Android platform tools and build tools. It reads the SDK location from `--sdk`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, or `android/local.properties`.

```sh
python __tests__/native/overlay/run.py --serial emulator-5554 --apk /path/to/spur.apk
```

The fixture uses synthetic transcript strings. It starts a session inside Spur, switches to a separate foreground app, and starts a second session there. For both sessions it checks the window type, the words attached to the window, screenshot pixels over the foreground app, and input focus. The scenarios cover permission to display over other apps, receiving that permission during an active session, an accessibility-only grant, and neither grant. The `lostWindow` scenario also removes an attached window to simulate Android losing its host and checks that the bar returns before another transcript arrives. The candidate must report the same last background window after Spur resumes.

Use `--modes lostWindow` for the recovery case alone, `--baseline` with the 1.0.36 APK, or `--build-only` to compile the test helpers offline without connecting to a device. Builds go in the system temporary directory. The device runner installs the supplied APK and both helpers, temporarily puts the emulator offline, and restores its overlay and accessibility settings afterward.

Use `--modes dismissPanel dismissApp dismissAccess` to test touch dismissal inside Spur, over another app with overlay permission, and over another app with accessibility permission. Each case injects a physical-style touchscreen down/up pair outside the bar and another inside it after the next recording starts. An outside tap reaches the underlying button once. An inside tap leaves the bar visible. An upward swipe starting on the bar dismisses it. Late transcript updates, the same recording's saved-audio fallback, and returning to the host are checked before starting the next recording.

Use `--build-only --out <directory>` to keep the two signed APKs. Pass `--helpers <directory>` to run from those files.

Use `--modes opacityPanel opacityApp opacityAccess` to verify 80% window opacity, subject to Android's cross-app touch-through limit. The tests measure the share of the underlying light and dark areas visible through the rendered caption and also exercise tap dismissal.

Use `--modes activeApp activeAccess` to test an executing command over another app. The driver checks that touches reach the underlying app once, the running window remains visible during a quiet tool wait and wallet navigation, progress text changes, and terminal results dismiss. It also tests a command admitted after the early transcript was dismissed, a question that stays visible beyond the result timer, and late updates after completion.
