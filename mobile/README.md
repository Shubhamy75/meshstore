# MeshStore Mobile (Capacitor)

Lightweight Capacitor wrapper around `../public` with Android Foreground Service support for keeping P2P storage active in the background.

## 1. Install dependencies

```bash
cd meshstore/mobile
npm install
```

## 2. Choose bundled web assets or remote HTTPS server

By default, `capacitor.config.json` bundles `../public`. To load MeshStore directly from your deployed HTTPS signaling URL instead (so signaling and updates work without rebuilding), add a `server` block to `capacitor.config.json`:

```jsonc
{
  "appId": "com.meshstore.app",
  "appName": "MeshStore",
  "webDir": "../public",
  // "server": {
  //   "url": "https://your-meshstore-server.example.com",
  //   "cleartext": false
  // }
}
```

> Replace the placeholder with your HTTPS URL and remove the `//` comments when enabling it.

## 3. Optional Android Foreground Service bridge

Copy `android-foreground-bridge.js` into `../public/js/` (or include it in your web bundle) and call:

```js
await window.MeshStoreAndroidBridge.start();
// Later, when disconnecting / pausing storage:
await window.MeshStoreAndroidBridge.stop();
```

On web and iOS, the helper safely no-ops.

## 4. Build & install Android APK

```bash
npm run android
```

Merge the `<uses-permission>` entries and `<service>` snippet from `AndroidManifest.permissions.xml` into `android/app/src/main/AndroidManifest.xml`.

```bash
npm run sync
npm run open:android
```

In Android Studio:
1. Wait for Gradle sync to finish.
2. Connect an Android device (or start an emulator) and press **Run** — or use **Build → Build Bundle(s) / APK(s) → Build APK(s)** to export an APK.
3. On the device, allow **Notifications** and set Battery usage to **Unrestricted** so the Foreground Service stays alive.

## 5. Build & install iOS app (macOS + Xcode required)

```bash
npm run ios
npm run open:ios
```

In Xcode:
1. Select your **Signing & Capabilities** team under the `App` target.
2. Connect an iPhone/iPad and click **Run**.

### Honest note on iOS background limits

iOS does **not** allow persistent foreground services for WebRTC/P2P storage inside WKWebView or PWAs. When the user locks the screen or switches apps, iOS suspends networking and JavaScript execution after a short grace period (typically seconds to a few minutes). Peers will reconnect automatically when MeshStore returns to the foreground.

For zero-install mobile access on iOS, users can also open the deployed HTTPS URL in Safari and tap **Share → Add to Home Screen** (PWA), which carries the same OS background suspension limits.
