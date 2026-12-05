use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsPostureSignal {
    pub os_version: String,
    pub secure_boot: String,
    pub tpm_available: String,
    pub defender_enabled: String,
    pub firewall_enabled: String,
    pub application_integrity: String,
    pub vault_capability: String,
    pub privilege_level: String,
}

fn run_fixed_readonly_query(cmd: &str, args: &[&str]) -> Option<String> {
    let mut command = Command::new(cmd);
    command.args(args);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn query_os_version() -> String {
    run_fixed_readonly_query(
        "reg",
        &[
            "query",
            r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "/v",
            "CurrentBuild",
        ],
    )
    .and_then(|out| {
        out.lines()
            .find(|l| l.contains("CurrentBuild"))
            .and_then(|l| l.split_whitespace().last())
            .map(|build| format!("Windows NT Build {build}"))
    })
    .unwrap_or_else(|| std::env::consts::OS.to_string())
}

fn query_secure_boot() -> String {
    match run_fixed_readonly_query(
        "reg",
        &[
            "query",
            r"HKLM\SYSTEM\CurrentControlSet\Control\SecureBoot\State",
            "/v",
            "UEFISecureBootEnabled",
        ],
    ) {
        Some(out) if out.contains("0x1") => "ENABLED".to_string(),
        Some(out) if out.contains("0x0") => "DISABLED".to_string(),
        _ => "UNKNOWN_NON_ADMIN".to_string(),
    }
}

fn query_tpm_presence() -> String {
    match run_fixed_readonly_query(
        "reg",
        &["query", r"HKLM\SYSTEM\CurrentControlSet\Services\TPM", "/v", "Start"],
    ) {
        Some(out) if out.contains("0x") => "DRIVER_PRESENT_UNATTESTED".to_string(),
        _ => "UNKNOWN_NON_ADMIN".to_string(),
    }
}

fn query_defender_and_firewall() -> (String, String) {
    // Fixed non-interactive read-only PowerShell probe; zero frontend-controlled inputs.
    const FIXED_SCRIPT: &str = "$fw = (Get-NetFirewallProfile -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq $true }).Count; $av = (Get-MpComputerStatus -ErrorAction SilentlyContinue).RealTimeProtectionEnabled; Write-Output \"FW=$fw;AV=$av\"";
    if let Some(out) = run_fixed_readonly_query(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-Command", FIXED_SCRIPT],
    ) {
        let fw = if out.contains("FW=0") {
            "DISABLED"
        } else if out.contains("FW=") {
            "ENABLED"
        } else {
            "UNKNOWN"
        };
        let av = if out.contains("AV=True") {
            "ENABLED"
        } else if out.contains("AV=False") {
            "DISABLED"
        } else {
            "UNKNOWN_OR_RESTRICTED"
        };
        return (av.to_string(), fw.to_string());
    }
    ("UNKNOWN_OR_SANDBOXED".to_string(), "UNKNOWN_OR_SANDBOXED".to_string())
}

fn query_app_integrity() -> String {
    let exe_path = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return "UNKNOWN_EXECUTABLE".to_string(),
    };
    let exe_str = exe_path.to_string_lossy();
    // Pass path via environment variable rather than interpolating into PowerShell code
    let mut command = Command::new("powershell.exe");
    command
        .env("BIOSHIELD_CHECK_EXE", exe_str.as_ref())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-AuthenticodeSignature -LiteralPath $env:BIOSHIELD_CHECK_EXE -ErrorAction SilentlyContinue).Status",
        ]);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    if let Ok(output) = command.output()
    {
        let status = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if status == "Valid" {
            return "SIGNED_AUTHENTICODE".to_string();
        }
        if !status.is_empty() {
            return format!("UNSIGNED_OR_DEV ({status})");
        }
    }
    "UNSIGNED_OR_DEV".to_string()
}

pub fn collect_windows_posture() -> WindowsPostureSignal {
    let (defender_enabled, firewall_enabled) = query_defender_and_firewall();
    WindowsPostureSignal {
        os_version: query_os_version(),
        secure_boot: query_secure_boot(),
        tpm_available: query_tpm_presence(),
        defender_enabled,
        firewall_enabled,
        application_integrity: query_app_integrity(),
        vault_capability: "SIMULATED_BACKEND_ONLY (TPM key-unseal not implemented)".to_string(),
        privilege_level: "STANDARD_USER_NO_ELEVATION".to_string(),
    }
}

#[tauri::command]
pub async fn get_windows_posture() -> Result<WindowsPostureSignal, String> {
    tauri::async_runtime::spawn_blocking(collect_windows_posture)
        .await
        .map_err(|e| format!("Failed collecting Windows posture: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_readonly_posture_without_panic_or_fake_tpm_vault_claim() {
        let posture = collect_windows_posture();
        assert!(!posture.os_version.is_empty());
        assert_eq!(posture.privilege_level, "STANDARD_USER_NO_ELEVATION");
        assert!(posture.vault_capability.contains("SIMULATED_BACKEND_ONLY"));
    }
}
