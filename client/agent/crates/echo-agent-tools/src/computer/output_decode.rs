//! Decode raw command output bytes into UTF-8 text.
//!
//! On Windows, redirected shell output from PowerShell 5.1 and legacy native
//! tools is encoded in the system OEM code page (CP936/GBK on Chinese Windows),
//! not UTF-8. Decoding those bytes with `from_utf8_lossy` destroys CJK text.
//! The helpers here try strict UTF-8 first and fall back to the active Windows
//! OEM code page only when the bytes are not valid UTF-8. On non-Windows
//! platforms they keep the previous lossy-UTF-8 behavior.

/// Decode a complete output buffer into UTF-8 text.
///
/// A valid UTF-8 prefix is preserved verbatim; the first invalid sequence and
/// everything after it are decoded with the Windows OEM code page (or replaced
/// on non-Windows). An incomplete trailing UTF-8 sequence is dropped because
/// callers use this for display and the caller either retries on the next
/// stream chunk or reports truncation separately.
pub fn decode_output_bytes(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(error) => {
            let valid_up_to = error.valid_up_to();
            // `valid_up_to` always points at valid UTF-8 by contract.
            let mut out = String::from_utf8_lossy(&bytes[..valid_up_to]).into_owned();
            if error.error_len().is_none() {
                // Incomplete trailing multi-byte sequence: wait for more bytes
                // in streaming callers; drop for complete snapshots.
                return out;
            }
            out.push_str(&decode_legacy(&bytes[valid_up_to..]));
            out
        }
    }
}

/// Incremental decoder for a single process output stream (stdout or stderr).
///
/// Bytes can arrive split at arbitrary offsets, including in the middle of a
/// multi-byte UTF-8 or OEM-encoded character. The decoder buffers incomplete
/// tail bytes between calls, then switches to the Windows OEM code page for
/// the remainder of the stream once it sees bytes that are not valid UTF-8.
pub(crate) struct OutputDecoder {
    pending: Vec<u8>,
    #[cfg(windows)]
    legacy: Option<encoding_rs::Decoder>,
    finished: bool,
}

impl OutputDecoder {
    pub(crate) fn new() -> Self {
        Self {
            pending: Vec::new(),
            #[cfg(windows)]
            legacy: None,
            finished: false,
        }
    }

    /// Decode the next chunk of bytes from this stream. Returns UTF-8 text;
    /// incomplete trailing bytes are held for the next call.
    pub(crate) fn decode(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }

        #[cfg(windows)]
        if let Some(decoder) = self.legacy.as_mut() {
            return decode_with_incremental(decoder, bytes, false);
        }

        let combined: std::borrow::Cow<'_, [u8]> = if self.pending.is_empty() {
            std::borrow::Cow::Borrowed(bytes)
        } else {
            let mut buf = std::mem::take(&mut self.pending);
            buf.extend_from_slice(bytes);
            std::borrow::Cow::Owned(buf)
        };

        match std::str::from_utf8(&combined) {
            Ok(text) => text.to_owned(),
            Err(error) => {
                let valid_up_to = error.valid_up_to();
                let mut out = String::from_utf8_lossy(&combined[..valid_up_to]).into_owned();
                if error.error_len().is_none() {
                    // All bytes before the tail are valid UTF-8; hold the
                    // incomplete sequence until the next chunk.
                    self.pending.extend_from_slice(&combined[valid_up_to..]);
                    out
                } else {
                    #[cfg(windows)]
                    {
                        let encoding = oem_encoding();
                        let mut decoder = encoding.new_decoder_without_bom_handling();
                        out.push_str(&decode_with_incremental(
                            &mut decoder,
                            &combined[valid_up_to..],
                            false,
                        ));
                        self.legacy = Some(decoder);
                    }
                    #[cfg(not(windows))]
                    {
                        out.push_str(&String::from_utf8_lossy(&combined[valid_up_to..]));
                    }
                    out
                }
            }
        }
    }

    /// Flush buffered bytes at end-of-stream. Idempotent.
    pub(crate) fn finish(&mut self) -> String {
        if self.finished {
            return String::new();
        }
        self.finished = true;

        #[cfg(windows)]
        if let Some(decoder) = self.legacy.as_mut() {
            return decode_with_incremental(decoder, &[], true);
        }

        if self.pending.is_empty() {
            String::new()
        } else {
            let pending = std::mem::take(&mut self.pending);
            String::from_utf8_lossy(&pending).into_owned()
        }
    }
}

#[cfg(windows)]
fn oem_encoding() -> &'static encoding_rs::Encoding {
    // SAFETY: GetOEMCP takes no arguments and just returns the current OEM
    // code page id.
    let code_page = unsafe { windows::Win32::Globalization::GetOEMCP() };
    match code_page {
        65001 => encoding_rs::UTF_8,
        936 => encoding_rs::GBK,
        54936 => encoding_rs::GB18030,
        950 => encoding_rs::BIG5,
        932 => encoding_rs::SHIFT_JIS,
        949 => encoding_rs::EUC_KR,
        866 => encoding_rs::IBM866,
        1250..=1258 => {
            let label = format!("windows-{code_page}");
            encoding_rs::Encoding::for_label(label.as_bytes()).unwrap_or(encoding_rs::WINDOWS_1252)
        }
        874 => {
            encoding_rs::Encoding::for_label(b"windows-874").unwrap_or(encoding_rs::WINDOWS_1252)
        }
        _ => encoding_rs::WINDOWS_1252,
    }
}

#[cfg(windows)]
fn decode_legacy(bytes: &[u8]) -> String {
    let (decoded, _had_errors) = oem_encoding().decode_without_bom_handling(bytes);
    decoded.into_owned()
}

#[cfg(not(windows))]
fn decode_legacy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(windows)]
fn decode_with_incremental(decoder: &mut encoding_rs::Decoder, src: &[u8], last: bool) -> String {
    let mut out = String::new();
    let mut input = src;
    loop {
        let capacity = decoder
            .max_utf8_buffer_length(input.len())
            .unwrap_or_else(|| input.len().saturating_mul(3).saturating_add(8))
            .max(16);
        out.reserve(capacity);
        let (result, read, _had_errors) = decoder.decode_to_string(input, &mut out, last);
        input = &input[read..];
        if result == encoding_rs::CoderResult::InputEmpty {
            break;
        }
        if input.is_empty() {
            // OutputFull with no remaining input: guarantee room for the next
            // call to flush any pending decoder state.
            out.reserve(16);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_unchanged() {
        let text = "进度 1/20\n";
        assert_eq!(decode_output_bytes(text.as_bytes()), text);
    }

    #[test]
    fn decoder_holds_split_utf8_character_across_chunks() {
        let bytes = "进度 1/20".as_bytes();
        let split = 4; // middle of the second CJK character
        let mut decoder = OutputDecoder::new();
        let mut out = decoder.decode(&bytes[..split]);
        out.push_str(&decoder.decode(&bytes[split..]));
        out.push_str(&decoder.finish());
        assert_eq!(out, "进度 1/20");
    }

    #[test]
    fn decoder_flushes_incomplete_trailing_utf8_at_eof() {
        let mut decoder = OutputDecoder::new();
        let out = decoder.decode(&[0xe8, 0xbf]);
        assert_eq!(out, "");
        assert_eq!(decoder.finish(), "\u{fffd}");
    }

    #[cfg(windows)]
    #[test]
    fn decodes_gbk_output_on_windows() {
        // "进度 1/20" encoded as GBK, as PowerShell 5.1 emits on CP936 Windows.
        let bytes = [0xbd, 0xf8, 0xb6, 0xc8, b' ', b'1', b'/', b'2', b'0'];
        assert_eq!(decode_output_bytes(&bytes), "进度 1/20");
    }

    #[cfg(windows)]
    #[test]
    fn decoder_handles_split_gbk_character_across_chunks() {
        let bytes = [0xbd, 0xf8, 0xb6, 0xc8];
        let mut decoder = OutputDecoder::new();
        let mut out = decoder.decode(&bytes[..3]);
        out.push_str(&decoder.decode(&bytes[3..]));
        out.push_str(&decoder.finish());
        assert_eq!(out, "进度");
    }

    #[cfg(windows)]
    #[test]
    fn decoder_preserves_utf8_prefix_then_decodes_gbk_remainder() {
        let mut bytes = "ok ".as_bytes().to_vec();
        bytes.extend_from_slice(&[0xbd, 0xf8]);
        assert_eq!(decode_output_bytes(&bytes), "ok 进");
    }
}
