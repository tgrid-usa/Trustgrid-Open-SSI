# Trustgrid-Open-SSI

Example React Native (Expo) app for the TrustGrid Open SSI SDK, `@tgrid-usa/trustgrid-ssi-sdk`. It shows how to set up a mobile wallet agent and how to issue, hold, verify and share verifiable credentials.

## What the app covers

The app opens on a **flow** that runs the SDK's main calls in order:

1. **Initialize SDK**: `TrustgridSsiSdk.initSdk(fcmToken, license)` checks the license and registers the device's push token.
2. **Initialize Agent**: `TrustgridSsiSdk.useMobileAgentInitializer(...)` sets up wallet storage, DIDComm, the mediator and the DID resolver.
3. **DID & Holder**: `createDid`, `createHolder` and `connectToNetwork` register a DID on the TrustGrid ledger and connect the holder to a network.
4. **Services**: `servicesByNetwork` lists the issuance and verification services of that network.
5. **Issue / Verify**: issue a credential to the wallet, or answer a verifier's proof request.

From there you can also open the wallet (credential list with revocation status) and share credentials with a nearby phone over BLE or NFC.

## Requirements

- Node.js 20 or later
- Yarn (Berry, `node-modules` linker; see `.yarnrc.yml`)
- Android Studio with an Android SDK, for Android builds
- Xcode and CocoaPods on macOS, for iOS builds
- A physical device to test the camera, BLE and NFC features

The app uses native modules (Askar, AnonCreds, Indy VDR), so it does not run in Expo Go. Use a development build.

## Setup

1. Point the SDK dependency in `package.json` at your copy of the SDK. It currently refers to a local package archive:

   ```json
   "@tgrid-usa/trustgrid-ssi-sdk": "^0.1.0"
   ```

2. Install the dependencies:

   ```bash
   yarn install
   ```

3. Build and run on a device or emulator:

   ```bash
   yarn android   # expo run:android
   yarn ios       # expo run:ios (generates the ios/ folder on first run)
   ```

4. After the first native build, start Metro alone with:

   ```bash
   yarn start
   ```

### Other scripts

| Script | Purpose |
| --- | --- |
| `yarn build:android` | Debug APK with Gradle (`android/app/build/outputs/apk/debug/`) |
| `yarn build:ios` | Debug simulator build with `xcodebuild` |
| `yarn web` / `yarn build:web` | Web target (native wallet features are not available on web) |

## Project layout

```
src/
  App.tsx            Navigation; wraps the app in MobileAgentProvider
  flow/              Guided flow screens (Init SDK → Agent → Holder → Services → Issue / Verify)
android/             Native Android project
assets/              App icons and splash screen
```
