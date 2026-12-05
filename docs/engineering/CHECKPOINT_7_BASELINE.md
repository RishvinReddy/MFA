# BioShield MFA — Checkpoint 7 Baseline (Windows Desktop / Tauri v2)

**Date:** 2026-12-05  
**Base Branch:** `security/p0-remediation` (`2167743`)  
**Desktop Feature Branch:** `feature/desktop-tauri`  
**Main Branch:** Untouched at `2c2960d`  
**Preserved Stash:** `stash@{0}: On main: pre-p0-remediation-backup-2c2960d`

---

## 1. Repository & Service Baseline

- Clean working tree verified on `security/p0-remediation` (`2167743`) before creating `feature/desktop-tauri`.
- Active local infrastructure daemons:
  - Backend API (`http://127.0.0.1:8080`)
  - Python Biometric Engine (`http://127.0.0.1:5000`)
  - Frontend Web SPA (`http://127.0.0.1:3000`)
  - Ollama Local LLM (`http://127.0.0.1:11434`)
- Baseline contract specs reviewed:
  - `docs/architecture/AUTHENTICATION_CLIENT_CONTRACT.md` (`v1.2.0`)
  - `docs/architecture/DEVICE_AND_SESSION_MODEL.md`
  - `docs/architecture/BIOMETRIC_CLIENT_INTEGRATION.md`
  - `docs/api/openapi.yaml`
  - `docs/security/ROUTE_SECURITY_MATRIX.md`
  - `docs/engineering/CHECKPOINT_6_REPORT.md`

## 2. Windows Build Toolchain Inventory

| Component | Detected Status | Notes |
| :--- | :--- | :--- |
| **Node.js / npm** | `v24.19.0` / `11.17.0` | Ready for Vite + React + `@tauri-apps/cli`. |
| **Rust / Cargo** | `rustc 1.100.1` / `cargo 1.100.1` | Toolchain `stable-x86_64-pc-windows-msvc` installed in `%USERPROFILE%\.cargo\bin`. |
| **MSVC Linker** | Visual Studio 2022 Community (`MSVC 14.44.35207` `x64 link.exe`) | Installed and ready for native Windows compilation. |
| **Edge WebView2 Runtime** | `158.0.4370.61` | Installed system-wide (`HKLM\...\EdgeUpdate`). |

## 3. Baseline Design Constraints

- Existing `backend/` remains the single authoritative authentication & policy engine; existing `frontend/` web SPA remains independent and unbroken.
- `desktop/` will use Tauri v2 (`src-tauri/`) + React 19 + TypeScript + Vite + local bundled Tailwind CSS (no external CDN scripts, strict CSP).
- Refresh tokens will be managed inside Rust using Windows Credential Manager / DPAPI (`keyring` / `windows-sys` DPAPI) and never persisted to `localStorage`, `sessionStorage`, or plaintext JSON; access tokens stay strictly in memory.
- `/api/vault/decrypt` (`isSimulated: true`) and heuristic PAD limitations will remain transparently surfaced until dedicated cryptographic hardware vault/PAD milestones are completed.
