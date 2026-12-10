//! PCM16 mono audio constants shared by the streaming ASR providers.

pub(crate) const SAMPLE_RATE: u32 = 16_000;
/// 100 ms of 16 kHz mono PCM16.
pub(crate) const FRAME_BYTES: usize = 3200;
/// 12 seconds of 16 kHz mono PCM16, bounded before transport allocation.
pub(crate) const MAX_LIVE_SEND_PCM_BYTES: usize = 384_000;
pub(crate) const MAX_LIVE_SEND_BASE64_BYTES: usize = ((MAX_LIVE_SEND_PCM_BYTES + 2) / 3) * 4;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_match_the_shared_pcm_stream_contract() {
        assert_eq!(SAMPLE_RATE, 16_000);
        assert_eq!(FRAME_BYTES, 3200);
        assert_eq!(MAX_LIVE_SEND_PCM_BYTES, 384_000);
        assert_eq!(MAX_LIVE_SEND_BASE64_BYTES, 512_000);
        assert_eq!(FRAME_BYTES, SAMPLE_RATE as usize * 2 / 10);
        assert_eq!(MAX_LIVE_SEND_PCM_BYTES, SAMPLE_RATE as usize * 2 * 12);
    }
}
