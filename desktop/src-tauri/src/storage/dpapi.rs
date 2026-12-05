use std::ptr;
use thiserror::Error;
use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

const ENTROPY_BYTES: &[u8] = b"BioShield-Desktop-DPAPI-v1";

#[derive(Debug, Error)]
pub enum DpapiError {
    #[error("Cannot DPAPI-protect an empty payload")]
    EmptyInput,
    #[error("Windows DPAPI CryptProtectData failed (win32 error {0})")]
    ProtectFailed(u32),
    #[error("Windows DPAPI CryptUnprotectData failed or payload is corrupted (win32 error {0})")]
    UnprotectFailed(u32),
}

pub fn protect(plaintext: &[u8]) -> Result<Vec<u8>, DpapiError> {
    if plaintext.is_empty() {
        return Err(DpapiError::EmptyInput);
    }

    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: ENTROPY_BYTES.len() as u32,
        pbData: ENTROPY_BYTES.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    // SAFETY: Pointers remain valid for the duration of CryptProtectData and out_blob is freed via LocalFree.
    let ok = unsafe {
        CryptProtectData(
            &mut in_blob,
            ptr::null(),
            &mut entropy_blob,
            ptr::null_mut(),
            ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    if ok == 0 {
        let code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err(DpapiError::ProtectFailed(code));
    }

    let out = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(out_blob.pbData as HLOCAL);
    }
    Ok(out)
}

pub fn unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, DpapiError> {
    if ciphertext.is_empty() {
        return Err(DpapiError::EmptyInput);
    }

    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: ENTROPY_BYTES.len() as u32,
        pbData: ENTROPY_BYTES.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    // SAFETY: Pointers remain valid for the duration of CryptUnprotectData and out_blob is freed via LocalFree.
    let ok = unsafe {
        CryptUnprotectData(
            &mut in_blob,
            ptr::null_mut(),
            &mut entropy_blob,
            ptr::null_mut(),
            ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    if ok == 0 {
        let code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err(DpapiError::UnprotectFailed(code));
    }

    let out = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(out_blob.pbData as HLOCAL);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_encrypts_and_decrypts() {
        let secret = b"bs_rt_example_secret_payload_123456";
        let encrypted = protect(secret).expect("DPAPI protect should succeed on Windows");
        assert_ne!(encrypted, secret);
        let decrypted = unprotect(&encrypted).expect("DPAPI unprotect should succeed");
        assert_eq!(decrypted, secret);
    }

    #[test]
    fn dpapi_rejects_corrupted_ciphertext() {
        let mut encrypted = protect(b"refresh_token_abc").unwrap();
        let last = encrypted.len() - 1;
        encrypted[last] ^= 0xFF;
        let err = unprotect(&encrypted).expect_err("corrupted DPAPI blob must fail");
        assert!(matches!(err, DpapiError::UnprotectFailed(_)));
    }

    #[test]
    fn dpapi_rejects_empty_input() {
        assert!(matches!(protect(b""), Err(DpapiError::EmptyInput)));
        assert!(matches!(unprotect(b""), Err(DpapiError::EmptyInput)));
    }
}
