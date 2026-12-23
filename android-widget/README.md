# ULTRON Android home-screen widget

A lightweight, native Android companion for the existing ULTRON web app, available on Android 6.0 (API 23) and newer. It uses ordinary Android home-screen app widgets (not a WebView or persistent overlay).

- **ULTRON logo / arrow:** open the web app.
- **Ask ULTRON / Chat:** open a new Chat conversation.
- **Research:** open a new Research conversation.
- **Create:** open a new Create conversation.

Mode shortcuts require the matching web update in this branch to be published on the ULTRON GitHub Pages site. Until that happens, all buttons still open the existing site, but the site will ignore the mode fragment. No Cloudflare deployment or backend changes are required.

## Install

1. Install the signed APK on your Android phone. When sideloading, Android may ask whether you trust the file source; only proceed for this APK if you obtained it from a trusted source.
2. Open **ULTRON Widget**, and tap **Add to home screen** if your launcher supports widget pinning. Otherwise, long-press an empty area of the home screen, choose **Widgets**, and drag **ULTRON Quick Actions** onto the home screen.
3. Tap the widget. ULTRON opens in your system browser, where you can sign in normally with Google and use the existing web application.

The widget does not receive messages, create account sessions, hold credentials, send prompts automatically, or act on your phone. It starts the browser with one of four fixed HTTPS destinations, using the app's existing Google sign-in and Worker security. It requires no Android permissions, background process, network service or Android-specific API keys. A widget tap may select a mode in an authenticated workspace; if a browser tab already contains a draft, attachments or a streaming answer, the shortcut leaves that work intact.

## Build from source

Install Android SDK Platform 35 and Build Tools 35.0.0, plus a Java JDK (17 or newer), Bash, and zip. Set `ANDROID_SDK_ROOT` to the SDK directory, then from this folder:

```sh
./build.sh
```

The output is `build/ultron-widget.apk`. The script compiles Android resources and Java sources, builds DEX, aligns and signs the APK, and verifies the result. It generates a development signing key in the ignored `build/` directory. Keep the same signing key to update your sideloaded APK. This is not a Play Store release. For your own release signing, supply `ULTRON_WIDGET_KEYSTORE` and `ULTRON_WIDGET_KEY_ALIAS`; the Android signer handles the password prompt, and the key must never be committed. If a local JDK is unavailable, the script can use a standalone Eclipse Java compiler JAR supplied via `ULTRON_JAVA_COMPILER_JAR`.

## Verify

```sh
node --test ../tests/android-widget.test.mjs
```

Manual device smoke test:
- Add the widget in both portrait and landscape if supported by the launcher.
- Tap the logo and verify the correct ULTRON site opens.
- Tap Chat, Research and Create; sign in if requested; verify the correct mode and a new conversation.
- Confirm opening a shortcut in a tab with unfinished input preserves the draft rather than sending or changing it.
- Verify a normal ULTRON chat works after tapping the widget. The widget never automatically submits prompts.
