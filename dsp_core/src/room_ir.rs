use crate::contract::{
    ROOM_IR_DURATION_SEC, ROOM_IR_GAIN_SCALE, ROOM_IR_HPF_HZ, ROOM_IR_PRE_DELAY_SEC, ROOM_IR_SEED,
    ROOM_IR_TAU_SEC,
};
use crate::filters::{ftz_f32, Biquad64, SQRT_2_INV};

#[inline]
fn xorshift64_next(state: &mut u64) -> f64 {
    let mut x = *state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *state = x;
    let y = x.wrapping_mul(0x2545_F491_4F6C_DD1D_u64);
    // Map upper 53 bits to [-1.0, 1.0)
    let u = (y >> 11) as f64 / (1_u64 << 53) as f64;
    u * 2.0 - 1.0
}

pub fn room_ir_frame_count(sample_rate: u32) -> usize {
    ((sample_rate.max(8000) as f64) * ROOM_IR_DURATION_SEC).round() as usize
}

/// Generate the deterministic stereo room impulse response (`normalize = false`).
/// Shared between Web Audio `ConvolverNode` and Python offline `exporter.py`.
pub fn generate_room_ir(sample_rate: u32, out_l: &mut [f32], out_r: &mut [f32]) -> usize {
    let sr = sample_rate.max(8000) as f64;
    let total = room_ir_frame_count(sample_rate).min(out_l.len()).min(out_r.len());
    if total == 0 {
        return 0;
    }

    let pre_delay = (sr * ROOM_IR_PRE_DELAY_SEC).round() as usize;
    let fade_in = (sr * 0.001).round().max(1.0) as usize;
    let tau_samples = (sr * ROOM_IR_TAU_SEC).max(1.0);
    // Keep perceptual wet level consistent across sample rates (energy ~ sqrt(44100/sr))
    let sr_norm = (44100.0 / sr).sqrt();
    let scale = ROOM_IR_GAIN_SCALE * sr_norm;

    let mut rng_l = ROOM_IR_SEED;
    let mut rng_r = ROOM_IR_SEED ^ 0x9E37_79B9_7F4A_7C15_u64;

    let mut hpf_l = Biquad64::identity();
    let mut hpf_r = Biquad64::identity();
    hpf_l.set_hpf(sr, ROOM_IR_HPF_HZ, SQRT_2_INV);
    hpf_r.set_hpf(sr, ROOM_IR_HPF_HZ, SQRT_2_INV);

    for i in 0..total {
        if i < pre_delay {
            out_l[i] = 0.0;
            out_r[i] = 0.0;
            continue;
        }
        let d = i - pre_delay;
        let onset = if d < fade_in {
            d as f64 / fade_in as f64
        } else {
            1.0
        };
        let env = onset * (-(d as f64) / tau_samples).exp();
        let wl = hpf_l.process(xorshift64_next(&mut rng_l) * env * scale);
        let wr = hpf_r.process(xorshift64_next(&mut rng_r) * env * scale);
        out_l[i] = ftz_f32(wl as f32);
        out_r[i] = ftz_f32(wr as f32);
    }

    total
}
