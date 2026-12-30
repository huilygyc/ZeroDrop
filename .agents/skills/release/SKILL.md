---
name: release
description: Repository-admin-only release procedure for merging future into main, bumping versions across Web/Electron/Android, tagging vX.Y.Z, and verifying GitHub Actions multi-platform installers.
---

# ZeroDrop Official Release SOP (Admin Only)

Only execute this skill when explicitly instructed by the repository owner (`huilygyc`). Collaborators must NOT bump versions or push `v*` tags.

## 1. Sync & Merge `future` into `main`
- Ensure all target PRs into `future` have green CI (`Typecheck & Production Build`).
- Merge `future` into `main` (via PR on GitHub or admin fast-forward/merge after local QA).

## 1.5 Android Release Signing Prerequisites (Mandatory)
`.github/workflows/release.yml` fails closed if Android release signing is missing and **never** falls back to `assembleDebug`. Before tagging a release, verify these 4 repository Actions **Secrets** are configured in **Settings -> Secrets and variables -> Actions**:
- `ANDROID_KEYSTORE_BASE64`: Base64-encoded PKCS12/JKS release keystore (`zerodrop-release.keystore`).
- `ANDROID_KEYSTORE_PASSWORD` *(alias `ZERODROP_KEYSTORE_PASSWORD` also accepted)*: Keystore password.
- `ANDROID_KEY_ALIAS` *(alias `ZERODROP_KEY_ALIAS` also accepted)*: Signing key alias (e.g. `zerodrop-release`).
- `ANDROID_KEY_PASSWORD` *(alias `ZERODROP_KEY_PASSWORD` also accepted)*: Key password (same as keystore password for PKCS12).
- *(Optional, strongly recommended)* `ANDROID_SIGNING_CERT_SHA256` (Actions **Variable** or **Secret**): 64-hex SHA-256 certificate fingerprint (colons/case normalized) to pin the exact signing certificate in CI.

**One-time keystore generation & offline backup (never commit `*.keystore` / `*.jks`):**
```bash
keytool -genkeypair -v -storetype PKCS12 -keystore zerodrop-release.keystore \
  -alias zerodrop-release -keyalg RSA -keysize 4096 -validity 10000
base64 -w 0 zerodrop-release.keystore > zerodrop-release.keystore.b64
keytool -list -v -keystore zerodrop-release.keystore -alias zerodrop-release | grep SHA256
```
Store `zerodrop-release.keystore`, its passwords, alias, and SHA-256 fingerprint in an encrypted offline password manager/backup immediately, then delete the temporary `.b64` file. Losing this keystore permanently breaks in-place Android upgrades.

> **Upgrade-Safety Note (Legacy Debug Builds):** Users currently running an earlier CI debug-signed APK (e.g. `v1.5.0` or early `v1.5.1`) cannot upgrade in-place to the release-signed APK due to Android signature mismatch. **NEVER** advise users to uninstall the old app before exporting/verifying any files stored only in the in-app Local File Vault (`本地文件库`), because uninstalling permanently deletes WebView IndexedDB and app-private storage. Files already saved to shared `Documents/ZeroDrop` survive uninstall, but Vault-only items must be exported first.

## 2. Bump Version Consistently in All 4 Locations
Update `X.Y.Z` identically in:
1. `package.json` (`"version": "X.Y.Z"`)
2. `package-lock.json` (both top-level `"version"` and `packages[""].version`)
3. `android/app/build.gradle` (increment `versionCode` by +1, set `versionName "X.Y.Z"`)
4. `src/components/Header.tsx` (`desktopBridge?.appVersion || 'X.Y.Z'`)

## 3. Final Pre-Release Build Check
```bash
npm run typecheck
npm run build
node scripts/sync-android-ffmpeg.mjs
```
Confirm `dist/ort/ort-wasm-simd-threaded.wasm` exists and builds complete with 0 errors.

## 4. Commit, Tag, Push & Sync Back to `future`
```bash
git commit -m "chore(release): bump version to vX.Y.Z"
git tag -a vX.Y.Z -m "Release vX.Y.Z"
git push origin main
git push origin vX.Y.Z
# Keep future aligned with released main
git checkout future && git merge main && git push origin future && git checkout main
```

## 5. Verify GitHub Actions & All 7 Release Assets
Monitor `.github/workflows/release.yml` and confirm all 5 jobs succeed and attach 7 assets:
- `ZeroDrop-Android-X.Y.Z.apk`
- `ZeroDrop-Windows-Setup-X.Y.Z.exe`
- `ZeroDrop-Windows-Portable-X.Y.Z.exe`
- `ZeroDrop-macOS-arm64-X.Y.Z.dmg`
- `ZeroDrop-macOS-x64-X.Y.Z.dmg`
- `ZeroDrop-Linux-amd64-X.Y.Z.deb`
- `ZeroDrop-Linux-x86_64-X.Y.Z.AppImage`
