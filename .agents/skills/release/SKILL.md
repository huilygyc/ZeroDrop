---
name: release
description: Repository-admin-only release procedure for merging future into main, bumping versions across Web/Electron/Android, tagging vX.Y.Z, and verifying GitHub Actions multi-platform installers.
---

# ZeroDrop Official Release SOP (Admin Only)

Only execute this skill when explicitly instructed by the repository owner (`huilygyc`). Collaborators must NOT bump versions or push `v*` tags.

## 1. Sync & Merge `future` into `main`
- Ensure all target PRs into `future` have green CI (`Typecheck & Production Build`).
- Merge `future` into `main` (via PR on GitHub or admin fast-forward/merge after local QA).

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
