//! Password-protected organization payload. V1 stores magic, 16 bytes of KDF
//! salt, 8 bytes of nonce prefix and the plaintext length (big endian), then
//! consecutive 1 MiB ChaCha20-Poly1305 records, each followed by its tag.
//! The authenticated header fixes the record count, including one for empty input.
use super::MAX_TOTAL;
use crate::{paths, shell_fs};
use ring::{aead, pbkdf2};
use std::{
    fs::{self, File},
    io::{Read, Write},
    num::NonZeroU32,
    path::Path,
};
use zeroize::Zeroizing;

const MAGIC: &[u8; 8] = b"ECHOORG1";
const CHUNK: usize = 1024 * 1024;
const DAMAGED: &str = "组织任务备份不完整或格式无效，请重新选择备份。";
const AUTH_ERROR: &str = "备份密码不正确或组织任务备份已损坏，请核对密码后重试。";
const WRITE_ERROR: &str = "无法写入组织任务备份，请检查磁盘空间和文件权限。";
const TOO_LARGE: &str = "组织任务备份超过大小限制，请分批导出。";

pub(super) fn validate_password(password: &str) -> Result<(), String> {
    if !(10..=128).contains(&password.chars().count()) || password.trim().is_empty() {
        return Err("备份密码需要 10 到 128 个字符，不能全为空白。".into());
    }
    Ok(())
}

pub(super) fn seal(input: &Path, output: &Path, password: &str) -> Result<(), String> {
    transfer(input, output, password, Mode::Seal)
}

pub(super) fn open(input: &Path, output: &Path, password: &str) -> Result<(), String> {
    transfer(input, output, password, Mode::Open)
}

#[derive(Clone, Copy)]
enum Mode {
    Seal,
    Open,
}

fn transfer(input: &Path, output: &Path, password: &str, mode: Mode) -> Result<(), String> {
    validate_password(password)?;
    let mut src = shell_fs::open_regular_file_no_follow(input).map_err(|_| DAMAGED)?;
    let len = src.metadata().map_err(|_| DAMAGED)?.len();
    if len > MAX_TOTAL {
        return Err(TOO_LARGE.into());
    }
    let mut header = [0u8; 40];
    let size = match mode {
        Mode::Seal => {
            header[..8].copy_from_slice(MAGIC);
            getrandom::fill(&mut header[8..32]).map_err(|_| "无法生成备份加密参数。")?;
            header[32..].copy_from_slice(&len.to_be_bytes());
            len
        }
        Mode::Open => {
            src.read_exact(&mut header).map_err(|_| DAMAGED)?;
            if &header[..8] != MAGIC {
                return Err(DAMAGED.into());
            }
            u64::from_be_bytes(header[32..].try_into().unwrap())
        }
    };
    if size > MAX_TOTAL {
        return Err(TOO_LARGE.into());
    }
    let count = size.div_ceil(CHUNK as u64).max(1);
    let algorithm = &aead::CHACHA20_POLY1305;
    let tag_len = algorithm.tag_len();
    let sealed_len = header.len() as u64 + size + count * tag_len as u64;
    if sealed_len > MAX_TOTAL {
        return Err(TOO_LARGE.into());
    }
    if matches!(mode, Mode::Open) && len != sealed_len {
        return Err(DAMAGED.into());
    }

    let mut dest = File::create_new(output).map_err(|_| WRITE_ERROR)?;
    let result = (|| -> Result<(), String> {
        paths::harden_private_file(output).map_err(|_| WRITE_ERROR)?;
        if matches!(mode, Mode::Seal) {
            dest.write_all(&header).map_err(|_| WRITE_ERROR)?;
        }
        let mut bytes = Zeroizing::new([0u8; 32]);
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            NonZeroU32::new(600_000).unwrap(),
            &header[8..24],
            password.as_bytes(),
            &mut *bytes,
        );
        let key = aead::UnboundKey::new(algorithm, &*bytes).map_err(|_| "无法创建备份密钥。")?;
        let key = aead::LessSafeKey::new(key);
        let mut buffer = Zeroizing::new(vec![0u8; CHUNK + tag_len]);
        for index in 0..count {
            // At most 8192 records. The counter binds each tag to its position.
            let mut nonce = [0u8; 12];
            nonce[..8].copy_from_slice(&header[24..32]);
            nonce[8..].copy_from_slice(&(index as u32).to_be_bytes());
            let nonce = aead::Nonce::assume_unique_for_key(nonce);
            let aad = aead::Aad::from(&header);
            let n = (size - index * CHUNK as u64).min(CHUNK as u64) as usize;
            let record = &mut buffer[..n + tag_len];
            let data: &[u8] = match mode {
                Mode::Seal => {
                    src.read_exact(&mut record[..n]).map_err(|_| DAMAGED)?;
                    let tag = key
                        .seal_in_place_separate_tag(nonce, aad, &mut record[..n])
                        .map_err(|_| "无法加密组织任务备份。")?;
                    record[n..].copy_from_slice(tag.as_ref());
                    record
                }
                Mode::Open => {
                    src.read_exact(record).map_err(|_| DAMAGED)?;
                    key.open_in_place(nonce, aad, record)
                        .map_err(|_| AUTH_ERROR)?
                }
            };
            dest.write_all(data).map_err(|_| WRITE_ERROR)?;
        }
        if src.read(&mut [0]).map_err(|_| DAMAGED)? != 0 {
            return Err(DAMAGED.into());
        }
        dest.sync_all().map_err(|_| WRITE_ERROR.into())
    })();
    drop(dest);
    if result.is_err() {
        let _ = fs::remove_file(output);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_limits_count_characters() {
        assert!(validate_password(&"密".repeat(9)).is_err());
        assert!(validate_password(&"密".repeat(10)).is_ok());
        assert!(validate_password(&"密".repeat(128)).is_ok());
        assert!(validate_password(&"密".repeat(129)).is_err());
        assert!(validate_password(&"\u{3000}".repeat(10)).is_err());
    }

    #[test]
    fn round_trip_and_reject_damaged_records_without_partial_plaintext() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("input");
        let sealed = dir.path().join("sealed");
        let restored = dir.path().join("restored");
        let password = "  测试备份口令-2026  ";
        let plain = vec![37u8; 2 * CHUNK + 11];
        fs::write(&input, &plain).unwrap();
        seal(&input, &sealed, password).unwrap();
        assert!(seal(&input, &sealed, password).is_err());
        open(&sealed, &restored, password).unwrap();
        assert_eq!(fs::read(&restored).unwrap(), plain);
        fs::remove_file(&restored).unwrap();
        let mut data = fs::read(&sealed).unwrap();
        assert_eq!(
            open(&sealed, &restored, password.trim()).unwrap_err(),
            AUTH_ERROR
        );
        assert!(!restored.exists());
        for n in [0, 40, data.len() - 1] {
            fs::write(&sealed, &data[..n]).unwrap();
            assert!(open(&sealed, &restored, password).is_err());
            assert!(!restored.exists());
        }
        *data.last_mut().unwrap() ^= 1;
        fs::write(&sealed, &data).unwrap();
        assert_eq!(open(&sealed, &restored, password).unwrap_err(), AUTH_ERROR);
        assert!(!restored.exists());
        *data.last_mut().unwrap() ^= 1;
        let block = CHUNK + aead::CHACHA20_POLY1305.tag_len();
        data[40..40 + 2 * block].rotate_left(block);
        fs::write(&sealed, &data).unwrap();
        assert_eq!(open(&sealed, &restored, password).unwrap_err(), AUTH_ERROR);
        assert!(!restored.exists());
    }
}
