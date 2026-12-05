# BioShield Desktop Build & Release Guide (Windows)

**Target:** Windows 10 / Windows 11 (`x86_64`)  
**Product:** `BioShield Desktop` (`v1.2.0`, identifier `com.bioshield.desktop`)

---

## 1. Prerequisites

| Dependency | Verified Version | Purpose |
| :--- | :--- | :--- |
| **Node.js / npm** | `v24.19.0` / `11.17.0` | Builds React 19 + TypeScript + Vite 6 bundle and runs Vitest suite |
| **Rust / Cargo** | `rustc 1.100.1` / `cargo 1.100.1` | Compiles Tauri v2 native core (`bioshield-desktop`) |
| **Visual Studio 2022 Build Tools / Community** | MSVC `14.44.35207` (`x64`) | Native Win32/DPAPI linking (`link.exe`) |
| **Windows 10/11 SDK** | `10.0.26100.0` | Windows headers & libraries (`Crypt32`, `Advapi32`, `Kernel32`) |
| **Microsoft Edge WebView2** | `158.0.4370.61` | Embedded chromium rendering surface (`downloadBootstrapper` in NSIS) |

---

## 2. Shell Environment Setup (PowerShell)

Ensure Cargo, MSVC `x64`, and Windows SDK `10.0.26100.0` paths are present in your terminal session:

```powershell
$msvc = "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Tools\MSVC\14.44.35207"
$sdk  = "C:\Program Files (x86)\Windows Kits\10"
$ver  = "10.0.26100.0"

$env:PATH    = "$env:USERPROFILE\.cargo\bin;$msvc\bin\Hostx64\x64;$sdk\bin\$ver\x64;$env:PATH"
$env:LIB     = "$msvc\lib\x64;$sdk\Lib\$ver\um\x64;$sdk\Lib\$ver\ucrt\x64"
$env:INCLUDE = "$msvc\include;$sdk\Include\$ver\ucrt;$sdk\Include\$ver\um;$sdk\Include\$ver\shared"
```

---

## 3. Running Backend & Local Desktop Dev

1. Ensure the authoritative backend (`backend/`) is running on `http://127.0.0.1:8080` and includes desktop origins in `CORS_ORIGINS`:
   ```env
   CORS_ORIGINS="http://localhost:3000,http://localhost:1420,http://tauri.localhost,https://tauri.localhost"
   ```
   *(For production, set `CORS_ORIGINS` strictly to your HTTPS backend domains plus `https://tauri.localhost` / `http://tauri.localhost` as needed.)*

2. Launch Tauri dev mode from `bioshield-mfa-2025 v9 31 july/desktop`:
   ```powershell
   npm install
   npx tauri dev
   ```

---

## 4. Verification & Test Suite Commands

```powershell
# Desktop TypeScript, Vite bundle & Vitest unit/security tests
cd "bioshield-mfa-2025 v9 31 july\desktop"
npm test
npx tsc --noEmit
npm run build
npm audit --omit=dev --audit-level=high

# Rust native unit + live DPAPI & Windows Credential Manager persistence tests
cd src-tauri
cargo test -- --nocapture
```

---

## 5. Production Release & NSIS Installer Build

```powershell
cd "bioshield-mfa-2025 v9 31 july\desktop"
npx tauri build --bundles nsis
```

Verified outputs generated during Checkpoint 7:
- **Release Binary:** `desktop/src-tauri/target/release/bioshield-desktop.exe` (`12,313,088` bytes, SHA-256 `9FD39D6765B6BD05EE737477EA3E5F959F6C698B10262C706E359DE433196F92`)
- **NSIS Windows Installer:** `desktop/src-tauri/target/release/bundle/nsis/BioShield Desktop_1.2.0_x64-setup.exe` (`3,042,902` bytes / `2.90 MiB`, SHA-256 `532AE494EEE36B6232C02743AADBA47CD859C56E6B68D50D94BF5283B98D75BE`)

> [!IMPORTANT]
> **Code Signing Limitation:** Current development builds are **unsigned** (`UNSIGNED_OR_DEV`). Before external distribution, sign both `bioshield-desktop.exe` and `BioShield Desktop_1.2.0_x64-setup.exe` with an EV/OV Authenticode code-signing certificate via `signtool` and configure Tauri updater signing keys if auto-update is enabled.
