use std::f64::consts::{LN_10, PI};

pub const SQRT_2_INV: f64 = std::f64::consts::FRAC_1_SQRT_2;
const DB_TO_LN: f64 = LN_10 / 20.0;

/// Software flush-to-zero and non-finite guard (essential on wasm32 without MXCSR FTZ/DAZ).
#[inline]
pub fn ftz(x: f64) -> f64 {
    if !x.is_finite() || x.abs() < 1e-20 {
        0.0
    } else {
        x
    }
}

#[inline]
pub fn ftz_f32(x: f32) -> f32 {
    if !x.is_finite() || x.abs() < 1e-20 {
        0.0
    } else {
        x
    }
}

#[inline(always)]
pub fn db_to_lin(db: f64) -> f64 {
    (db * DB_TO_LN).exp()
}

#[inline]
pub fn lin_to_db(lin: f64) -> f64 {
    20.0 * lin.max(1e-12).log10()
}

/// Strictly monotonic, C¹-continuous (C² at 0, C∞ on ℝ) tanh approximation bounded in [-1, 1].
/// Uses exact (e^(|x|/2))^4 polynomial factor without cancellation near 0.
#[inline(always)]
pub fn fast_tanh(x: f64) -> f64 {
    let ax = x.abs();
    if ax >= 100.0 {
        return x.signum();
    }
    // d = s - 1 where s = 4th-order Taylor of exp(ax / 2)
    let d = ax * (0.5 + ax * (0.125 + ax * ((1.0 / 48.0) + ax * (1.0 / 384.0))));
    let s2_m1 = d * (2.0 + d);
    let e_m1 = s2_m1 * (2.0 + s2_m1);
    let t = e_m1 / (e_m1 + 2.0);
    if x < 0.0 { -t } else { t }
}

#[inline(always)]
fn trans_curve(u: f64) -> f64 {
    0.42 * fast_tanh(u) + 0.43 * fast_tanh(u * 1.75) + 0.15 * (u / (1.0 + u.abs()))
}

#[inline(always)]
fn tube_curve(u: f64, neg_asym: f64) -> f64 {
    if u >= 0.0 {
        fast_tanh(u)
    } else {
        fast_tanh(u * neg_asym)
    }
}

#[derive(Copy, Clone, Debug)]
pub struct EqSatBlockCtx {
    pub active: bool,
    pub is_transistor: bool,
    pub k_drive: f64,
    pub bias: f64,
    pub neg_asym: f64,
    pub base: f64,
    pub inv_norm: f64,
    pub wet: f64,
    pub dc_r: f64,
}

impl EqSatBlockCtx {
    #[inline]
    pub fn new(sr: f64, drive: f64, is_transistor: bool) -> Self {
        let d = drive.clamp(0.0, 1.0);
        if d <= 1e-4 {
            return Self {
                active: false,
                is_transistor,
                k_drive: 1.0,
                bias: 0.0,
                neg_asym: 1.0,
                base: 0.0,
                inv_norm: 1.0,
                wet: 0.0,
                dc_r: 0.998,
            };
        }
        let wet = (d / 0.08).min(1.0);
        let dc_r = (1.0 - (2.0 * PI * 10.0 / sr.max(8000.0))).clamp(0.95, 0.9999);
        if is_transistor {
            // Aggressive Class-A solid-state console overdrive: crisp odd harmonics, steeper knee
            let k_drive = 1.0 + d * 6.0 + d * d * 15.0;
            let bias = 0.03 * d;
            let base = trans_curve(bias);
            let ref_pos = trans_curve(k_drive + bias) - base;
            let ref_neg = base - trans_curve(-k_drive + bias);
            let denom = (0.5 * (ref_pos + ref_neg)).max(1e-6);
            let comp = 1.0 / (1.0 + 0.16 * (k_drive - 1.0)).powf(0.35);
            Self {
                active: true,
                is_transistor: true,
                k_drive,
                bias,
                neg_asym: 1.0,
                base,
                inv_norm: comp / denom,
                wet,
                dc_r,
            }
        } else {
            // Aggressive asymmetric triode tube overdrive: thick 2nd-harmonic warmth + asymmetric knee
            let k_drive = 1.0 + d * 5.0 + d * d * 11.0;
            let bias = 0.28 * d + 0.24 * d * d;
            let neg_asym = 1.0 + 0.45 * d;
            let base = tube_curve(bias, neg_asym);
            let ref_pos = tube_curve(k_drive + bias, neg_asym) - base;
            let ref_neg = base - tube_curve(-k_drive + bias, neg_asym);
            let denom = (0.5 * (ref_pos + ref_neg)).max(1e-6);
            let comp = 1.0 / (1.0 + 0.14 * (k_drive - 1.0)).powf(0.35);
            Self {
                active: true,
                is_transistor: false,
                k_drive,
                bias,
                neg_asym,
                base,
                inv_norm: comp / denom,
                wet,
                dc_r,
            }
        }
    }
}

#[inline(always)]
fn eval_eq_sat_curve(v: f64, ctx: &EqSatBlockCtx) -> f64 {
    let u = v * ctx.k_drive + ctx.bias;
    let shaped = if ctx.is_transistor {
        trans_curve(u)
    } else {
        tube_curve(u, ctx.neg_asym)
    };
    let sat = (shaped - ctx.base) * ctx.inv_norm;
    v + (sat - v) * ctx.wet
}

/// 4x linear-oversampled Tube/Transistor waveshaper (keeps legacy symbol name for callers).
#[inline(always)]
pub fn eq_sat_sample_2x(
    x: f64,
    ctx: &EqSatBlockCtx,
    prev: &mut f64,
    dc_x: &mut f64,
    dc_y: &mut f64,
) -> f64 {
    let p = *prev;
    *prev = x;
    let s1 = p + 0.25 * (x - p);
    let s2 = 0.5 * (p + x);
    let s3 = p + 0.75 * (x - p);
    let sat = 0.25
        * (eval_eq_sat_curve(s1, ctx)
            + eval_eq_sat_curve(s2, ctx)
            + eval_eq_sat_curve(s3, ctx)
            + eval_eq_sat_curve(x, ctx));
    let y = ftz(sat - *dc_x + ctx.dc_r * *dc_y);
    *dc_x = sat;
    *dc_y = y;
    y
}

/// Direct Form II Transposed biquad filter in Float64 for numerical stability at low frequencies.
#[derive(Copy, Clone, Debug)]
pub struct Biquad64 {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
    is_identity: bool,
}

impl Default for Biquad64 {
    fn default() -> Self {
        Self::identity()
    }
}

impl Biquad64 {
    pub fn identity() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1: 0.0,
            z2: 0.0,
            is_identity: true,
        }
    }

    pub fn set_identity(&mut self) {
        self.b0 = 1.0;
        self.b1 = 0.0;
        self.b2 = 0.0;
        self.a1 = 0.0;
        self.a2 = 0.0;
        self.z1 = 0.0;
        self.z2 = 0.0;
        self.is_identity = true;
    }

    pub fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    fn set_normalized(&mut self, b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) {
        let inv = if a0.abs() > 1e-18 { 1.0 / a0 } else { 1.0 };
        self.b0 = b0 * inv;
        self.b1 = b1 * inv;
        self.b2 = b2 * inv;
        self.a1 = a1 * inv;
        self.a2 = a2 * inv;
        self.is_identity = false;
    }

    #[inline]
    fn clamped_omega(sr: f64, hz: f64) -> (f64, f64) {
        let nyq = sr * 0.49;
        let f = hz.clamp(1.0, nyq.max(20.0));
        let w0 = 2.0 * PI * f / sr.max(1.0);
        (w0.sin(), w0.cos())
    }

    pub fn set_hpf(&mut self, sr: f64, hz: f64, q: f64) {
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.max(0.05));
        let b0 = (1.0 + cos_w) * 0.5;
        let b1 = -(1.0 + cos_w);
        let b2 = b0;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w;
        let a2 = 1.0 - alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_lpf(&mut self, sr: f64, hz: f64, q: f64) {
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.max(0.05));
        let b0 = (1.0 - cos_w) * 0.5;
        let b1 = 1.0 - cos_w;
        let b2 = b0;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w;
        let a2 = 1.0 - alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_hpf_1st(&mut self, sr: f64, hz: f64) {
        let f = hz.clamp(1.0, (sr * 0.49).max(20.0));
        let k = (PI * f / sr.max(1.0)).tan();
        self.set_normalized(1.0, -1.0, 0.0, 1.0 + k, k - 1.0, 0.0);
    }

    pub fn set_lpf_1st(&mut self, sr: f64, hz: f64) {
        let f = hz.clamp(1.0, (sr * 0.49).max(20.0));
        let k = (PI * f / sr.max(1.0)).tan();
        self.set_normalized(k, k, 0.0, 1.0 + k, k - 1.0, 0.0);
    }

    pub fn set_notch(&mut self, sr: f64, hz: f64, q: f64) {
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.clamp(0.4, 30.0));
        self.set_normalized(1.0, -2.0 * cos_w, 1.0, 1.0 + alpha, -2.0 * cos_w, 1.0 - alpha);
    }

    /// Constant 0 dB peak-gain Audio EQ Cookbook bandpass filter (0° phase at center frequency).
    pub fn set_bandpass(&mut self, sr: f64, hz: f64, q: f64) {
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.max(0.1));
        self.set_normalized(alpha, 0.0, -alpha, 1.0 + alpha, -2.0 * cos_w, 1.0 - alpha);
    }

    pub fn set_low_shelf_q(&mut self, sr: f64, hz: f64, q: f64, gain_db: f64) {
        if gain_db.abs() < 1e-4 {
            self.set_identity();
            return;
        }
        let a = db_to_lin(gain_db * 0.5);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.clamp(0.4, 1.4));
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let b0 = a * ((a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha);
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w);
        let b2 = a * ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha);
        let a0 = (a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cos_w);
        let a2 = (a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_high_shelf_q(&mut self, sr: f64, hz: f64, q: f64, gain_db: f64) {
        if gain_db.abs() < 1e-4 {
            self.set_identity();
            return;
        }
        let a = db_to_lin(gain_db * 0.5);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.clamp(0.4, 1.4));
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let b0 = a * ((a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha);
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w);
        let b2 = a * ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha);
        let a0 = (a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha;
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos_w);
        let a2 = (a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_allpass(&mut self, sr: f64, hz: f64, q: f64) {
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.max(0.05));
        let b0 = 1.0 - alpha;
        let b1 = -2.0 * cos_w;
        let b2 = 1.0 + alpha;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w;
        let a2 = 1.0 - alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_low_shelf(&mut self, sr: f64, hz: f64, gain_db: f64) {
        if gain_db.abs() < 1e-4 {
            self.set_identity();
            return;
        }
        let a = 10.0_f64.powf(gain_db / 40.0);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w * SQRT_2_INV; // S = 1 slope
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let b0 = a * ((a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha);
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w);
        let b2 = a * ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha);
        let a0 = (a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cos_w);
        let a2 = (a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_high_shelf(&mut self, sr: f64, hz: f64, gain_db: f64) {
        if gain_db.abs() < 1e-4 {
            self.set_identity();
            return;
        }
        let a = 10.0_f64.powf(gain_db / 40.0);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w * SQRT_2_INV; // S = 1 slope
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let b0 = a * ((a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha);
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w);
        let b2 = a * ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha);
        let a0 = (a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha;
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos_w);
        let a2 = (a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_peak(&mut self, sr: f64, hz: f64, q: f64, gain_db: f64) {
        if gain_db.abs() < 1e-4 {
            self.set_identity();
            return;
        }
        let a = 10.0_f64.powf(gain_db / 40.0);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.clamp(0.4, 12.0));
        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cos_w;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cos_w;
        let a2 = 1.0 - alpha / a;
        self.set_normalized(b0, b1, b2, a0, a1, a2);
    }

    #[inline(always)]
    pub fn process(&mut self, x: f64) -> f64 {
        if self.is_identity {
            return x;
        }
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }

    #[inline]
    pub fn flush_denormals(&mut self) {
        self.z1 = ftz(self.z1);
        self.z2 = ftz(self.z2);
    }
}

const BUTTER6_QS: [f64; 3] = [
    0.5176380902050415,
    SQRT_2_INV,
    1.9318516525781366,
];

const BUTTER8_QS: [f64; 4] = [
    0.5097955791041592,
    0.6013448869350453,
    0.8999762231364157,
    2.562915447741506,
];

/// Configure a 4-biquad HPF bank for slopes 0..=7:
/// 0=6dB/oct, 1=12dB/oct Butter, 2=LR12 (Q=0.5), 3=18dB/oct Butter,
/// 4=24dB/oct Butter, 5=LR24, 6=48dB/oct Butter (8th-order), 7=36dB/oct Butter (6th-order).
pub fn configure_hpf_bank(stages: &mut [Biquad64; 4], sr: f64, hz: f64, slope_code: u8) {
    if hz <= 20.5 {
        for s in stages.iter_mut() {
            s.set_identity();
        }
        return;
    }
    if slope_code == 6 {
        for (i, &q) in BUTTER8_QS.iter().enumerate() {
            stages[i].set_hpf(sr, hz, q);
        }
        return;
    }
    if slope_code == 7 {
        for (i, &q) in BUTTER6_QS.iter().enumerate() {
            stages[i].set_hpf(sr, hz, q);
        }
        stages[3].set_identity();
        return;
    }
    let (s0, rest) = stages.split_at_mut(1);
    configure_hpf_pair(&mut s0[0], &mut rest[0], sr, hz, slope_code);
    rest[1].set_identity();
    rest[2].set_identity();
}

/// Configure a 4-biquad LPF bank for slopes 0..=7:
/// 0=6dB/oct, 1=12dB/oct Butter, 2=LR12 (Q=0.5), 3=18dB/oct Butter,
/// 4=24dB/oct Butter, 5=LR24, 6=48dB/oct Butter (8th-order), 7=36dB/oct Butter (6th-order).
pub fn configure_lpf_bank(stages: &mut [Biquad64; 4], sr: f64, hz: f64, slope_code: u8) {
    if hz >= 19900.0 {
        for s in stages.iter_mut() {
            s.set_identity();
        }
        return;
    }
    if slope_code == 6 {
        for (i, &q) in BUTTER8_QS.iter().enumerate() {
            stages[i].set_lpf(sr, hz, q);
        }
        return;
    }
    if slope_code == 7 {
        for (i, &q) in BUTTER6_QS.iter().enumerate() {
            stages[i].set_lpf(sr, hz, q);
        }
        stages[3].set_identity();
        return;
    }
    let (s0, rest) = stages.split_at_mut(1);
    configure_lpf_pair(&mut s0[0], &mut rest[0], sr, hz, slope_code);
    rest[1].set_identity();
    rest[2].set_identity();
}

/// Configure a 2-biquad HPF pair for slopes 0..=5:
/// 0=6dB/oct, 1=12dB/oct Butter, 2=LR12 (Q=0.5), 3=18dB/oct Butter, 4=24dB/oct Butter, 5=LR24.
#[allow(dead_code)]
pub fn configure_hpf_pair(s1: &mut Biquad64, s2: &mut Biquad64, sr: f64, hz: f64, slope_code: u8) {
    if hz <= 20.5 {
        s1.set_identity();
        s2.set_identity();
        return;
    }
    match slope_code {
        0 => {
            s1.set_hpf_1st(sr, hz);
            s2.set_identity();
        }
        2 => {
            s1.set_hpf(sr, hz, 0.5);
            s2.set_identity();
        }
        3 => {
            s1.set_hpf_1st(sr, hz);
            s2.set_hpf(sr, hz, 1.0);
        }
        4 => {
            s1.set_hpf(sr, hz, 0.541196100146197);
            s2.set_hpf(sr, hz, 1.3065629648763766);
        }
        5 => {
            s1.set_hpf(sr, hz, SQRT_2_INV);
            s2.set_hpf(sr, hz, SQRT_2_INV);
        }
        _ => {
            s1.set_hpf(sr, hz, SQRT_2_INV);
            s2.set_identity();
        }
    }
}

/// Configure a 2-biquad LPF pair for slopes 0..=5:
/// 0=6dB/oct, 1=12dB/oct Butter, 2=LR12 (Q=0.5), 3=18dB/oct Butter, 4=24dB/oct Butter, 5=LR24.
#[allow(dead_code)]
pub fn configure_lpf_pair(s1: &mut Biquad64, s2: &mut Biquad64, sr: f64, hz: f64, slope_code: u8) {
    if hz >= 19900.0 {
        s1.set_identity();
        s2.set_identity();
        return;
    }
    match slope_code {
        0 => {
            s1.set_lpf_1st(sr, hz);
            s2.set_identity();
        }
        2 => {
            s1.set_lpf(sr, hz, 0.5);
            s2.set_identity();
        }
        3 => {
            s1.set_lpf_1st(sr, hz);
            s2.set_lpf(sr, hz, 1.0);
        }
        4 => {
            s1.set_lpf(sr, hz, 0.541196100146197);
            s2.set_lpf(sr, hz, 1.3065629648763766);
        }
        5 => {
            s1.set_lpf(sr, hz, SQRT_2_INV);
            s2.set_lpf(sr, hz, SQRT_2_INV);
        }
        _ => {
            s1.set_lpf(sr, hz, SQRT_2_INV);
            s2.set_identity();
        }
    }
}

/// Configure a parametric EQ band biquad for types 0..=3:
/// 0=bell, 1=low_shelf, 2=high_shelf, 3=notch (always active regardless of gain_db).
pub fn configure_eq_band(
    bq: &mut Biquad64,
    sr: f64,
    hz: f64,
    gain_db: f64,
    q: f64,
    band_type: u8,
) {
    match band_type {
        1 => bq.set_low_shelf_q(sr, hz, q, gain_db),
        2 => bq.set_high_shelf_q(sr, hz, q, gain_db),
        3 => bq.set_notch(sr, hz, q),
        _ => bq.set_peak(sr, hz, q, gain_db),
    }
}

/// Phase-compensated 4-band Linkwitz-Riley 4th-order (LR4) crossover in Float64.
/// Balanced tree split at f_mid, with AP2 phase alignment on each half before sub-splits:
///   (lo, lmid) = split(AP2(f_high) * LP4(f_mid) * x, f_low)
///   (hmid, hi) = split(AP2(f_low)  * HP4(f_mid) * x, f_high)
/// Exact sum identity: lo + lmid + hmid + hi = AP2(f_low) * AP2(f_high) * AP2(f_mid) * x,
/// yielding exact unity magnitude across 20 Hz - 20 kHz.
#[derive(Copy, Clone, Debug)]
pub struct Lr4Crossover4Band {
    lp_mid_1: Biquad64,
    lp_mid_2: Biquad64,
    hp_mid_1: Biquad64,
    hp_mid_2: Biquad64,
    ap_hi_on_lo: Biquad64,
    ap_lo_on_hi: Biquad64,
    lp_lo_1: Biquad64,
    lp_lo_2: Biquad64,
    hp_lo_1: Biquad64,
    hp_lo_2: Biquad64,
    lp_hi_1: Biquad64,
    lp_hi_2: Biquad64,
    hp_hi_1: Biquad64,
    hp_hi_2: Biquad64,
}

impl Lr4Crossover4Band {
    pub fn new(sr: f64, f_low: f64, f_mid: f64, f_high: f64) -> Self {
        let mut s = Self {
            lp_mid_1: Biquad64::identity(),
            lp_mid_2: Biquad64::identity(),
            hp_mid_1: Biquad64::identity(),
            hp_mid_2: Biquad64::identity(),
            ap_hi_on_lo: Biquad64::identity(),
            ap_lo_on_hi: Biquad64::identity(),
            lp_lo_1: Biquad64::identity(),
            lp_lo_2: Biquad64::identity(),
            hp_lo_1: Biquad64::identity(),
            hp_lo_2: Biquad64::identity(),
            lp_hi_1: Biquad64::identity(),
            lp_hi_2: Biquad64::identity(),
            hp_hi_1: Biquad64::identity(),
            hp_hi_2: Biquad64::identity(),
        };
        s.set_frequencies(sr, f_low, f_mid, f_high);
        s
    }

    pub fn set_frequencies(&mut self, sr: f64, f_low: f64, f_mid: f64, f_high: f64) {
        let fl = f_low.clamp(60.0, 600.0);
        let fm = f_mid.max(fl * 1.5).clamp(250.0, 3000.0);
        let fh = f_high.max(fm * 1.5).clamp(1200.0, (sr * 0.45).min(12000.0));
        self.lp_mid_1.set_lpf(sr, fm, SQRT_2_INV);
        self.lp_mid_2.set_lpf(sr, fm, SQRT_2_INV);
        self.hp_mid_1.set_hpf(sr, fm, SQRT_2_INV);
        self.hp_mid_2.set_hpf(sr, fm, SQRT_2_INV);
        self.ap_hi_on_lo.set_allpass(sr, fh, SQRT_2_INV);
        self.ap_lo_on_hi.set_allpass(sr, fl, SQRT_2_INV);
        self.lp_lo_1.set_lpf(sr, fl, SQRT_2_INV);
        self.lp_lo_2.set_lpf(sr, fl, SQRT_2_INV);
        self.hp_lo_1.set_hpf(sr, fl, SQRT_2_INV);
        self.hp_lo_2.set_hpf(sr, fl, SQRT_2_INV);
        self.lp_hi_1.set_lpf(sr, fh, SQRT_2_INV);
        self.lp_hi_2.set_lpf(sr, fh, SQRT_2_INV);
        self.hp_hi_1.set_hpf(sr, fh, SQRT_2_INV);
        self.hp_hi_2.set_hpf(sr, fh, SQRT_2_INV);
    }

    pub fn reset(&mut self) {
        self.lp_mid_1.reset();
        self.lp_mid_2.reset();
        self.hp_mid_1.reset();
        self.hp_mid_2.reset();
        self.ap_hi_on_lo.reset();
        self.ap_lo_on_hi.reset();
        self.lp_lo_1.reset();
        self.lp_lo_2.reset();
        self.hp_lo_1.reset();
        self.hp_lo_2.reset();
        self.lp_hi_1.reset();
        self.lp_hi_2.reset();
        self.hp_hi_1.reset();
        self.hp_hi_2.reset();
    }

    pub fn flush_denormals(&mut self) {
        self.lp_mid_1.flush_denormals();
        self.lp_mid_2.flush_denormals();
        self.hp_mid_1.flush_denormals();
        self.hp_mid_2.flush_denormals();
        self.ap_hi_on_lo.flush_denormals();
        self.ap_lo_on_hi.flush_denormals();
        self.lp_lo_1.flush_denormals();
        self.lp_lo_2.flush_denormals();
        self.hp_lo_1.flush_denormals();
        self.hp_lo_2.flush_denormals();
        self.lp_hi_1.flush_denormals();
        self.lp_hi_2.flush_denormals();
        self.hp_hi_1.flush_denormals();
        self.hp_hi_2.flush_denormals();
    }

    #[inline]
    pub fn process(&mut self, x: f64) -> (f64, f64, f64, f64) {
        let lo_branch = self.ap_hi_on_lo.process(self.lp_mid_2.process(self.lp_mid_1.process(x)));
        let hi_branch = self.ap_lo_on_hi.process(self.hp_mid_2.process(self.hp_mid_1.process(x)));
        let low = self.lp_lo_2.process(self.lp_lo_1.process(lo_branch));
        let low_mid = self.hp_lo_2.process(self.hp_lo_1.process(lo_branch));
        let high_mid = self.lp_hi_2.process(self.lp_hi_1.process(hi_branch));
        let high = self.hp_hi_2.process(self.hp_hi_1.process(hi_branch));
        (low, low_mid, high_mid, high)
    }
}

/// Linear ramp smoother (5-15 ms) preventing clicks on bypass and parameter changes.
#[derive(Copy, Clone, Debug)]
pub struct LinearRamp {
    current: f64,
    target: f64,
    step: f64,
}

impl LinearRamp {
    pub fn new(initial: f64) -> Self {
        Self {
            current: initial,
            target: initial,
            step: 0.0,
        }
    }

    pub fn set_immediate(&mut self, v: f64) {
        self.current = v;
        self.target = v;
        self.step = 0.0;
    }

    pub fn set_target(&mut self, target: f64, sr: f64, time_ms: f64) {
        if (target - self.target).abs() < 1e-12 {
            return;
        }
        self.target = target;
        let samples = (sr * time_ms * 0.001).max(1.0);
        self.step = (target - self.current) / samples;
    }

    #[inline]
    pub fn next(&mut self) -> f64 {
        if (self.target - self.current).abs() <= self.step.abs() || self.step == 0.0 {
            self.current = self.target;
            self.step = 0.0;
        } else {
            self.current += self.step;
        }
        self.current
    }

    #[inline]
    pub fn value(&self) -> f64 {
        self.current
    }

    #[inline]
    pub fn is_settled_at(&self, v: f64) -> bool {
        (self.current - v).abs() < 1e-9 && (self.target - v).abs() < 1e-9
    }

    #[inline]
    pub fn is_settled(&self) -> bool {
        self.step == 0.0 && (self.target - self.current).abs() < 1e-12
    }
}

/// Precomputed per-block smoothing coefficients for bidirectional Auto Makeup Gain (64-sample stride).
#[derive(Copy, Clone, Debug)]
pub struct AutoMakeupCoeffs {
    pub rms_c64: f64,
    pub gate_c64: f64,
    pub smooth_c64: f64,
}

impl AutoMakeupCoeffs {
    #[inline]
    pub fn new(sr: f64) -> Self {
        let safe_sr = sr.max(8000.0);
        Self {
            rms_c64: (-64.0 / (safe_sr * 0.25).max(1.0)).exp(),
            gate_c64: (-64.0 / (safe_sr * 0.03).max(1.0)).exp(),
            smooth_c64: (-64.0 / (safe_sr * 0.12).max(1.0)).exp(),
        }
    }
}

/// Bidirectional RMS-matched Auto Makeup Gain (±18 dB) with -48 dBFS silence gate and decay.
/// Uses 64-sample block accumulation + linear gain interpolation to stay well inside RT CPU budgets.
#[derive(Copy, Clone, Debug)]
pub struct AutoMakeupStage {
    in_pwr: f64,
    out_pwr: f64,
    gate_pwr: f64,
    p_in_acc: f64,
    p_out_acc: f64,
    target_gain: f64,
    gain: f64,
    gain_step: f64,
    counter: u32,
}

impl AutoMakeupStage {
    pub fn new() -> Self {
        Self {
            in_pwr: 0.0,
            out_pwr: 0.0,
            gate_pwr: 0.0,
            p_in_acc: 0.0,
            p_out_acc: 0.0,
            target_gain: 1.0,
            gain: 1.0,
            gain_step: 0.0,
            counter: 0,
        }
    }

    #[inline]
    pub fn reset(&mut self) {
        if self.counter == 0
            && self.gain == 1.0
            && self.target_gain == 1.0
            && self.gain_step == 0.0
            && self.in_pwr == 0.0
            && self.out_pwr == 0.0
            && self.gate_pwr == 0.0
            && self.p_in_acc == 0.0
            && self.p_out_acc == 0.0
        {
            return;
        }
        self.in_pwr = 0.0;
        self.out_pwr = 0.0;
        self.gate_pwr = 0.0;
        self.p_in_acc = 0.0;
        self.p_out_acc = 0.0;
        self.target_gain = 1.0;
        self.gain = 1.0;
        self.gain_step = 0.0;
        self.counter = 0;
    }

    #[inline]
    pub fn flush_denormals(&mut self) {
        self.in_pwr = ftz(self.in_pwr);
        self.out_pwr = ftz(self.out_pwr);
        self.gate_pwr = ftz(self.gate_pwr);
        self.p_in_acc = ftz(self.p_in_acc);
        self.p_out_acc = ftz(self.p_out_acc);
        self.gain_step = ftz(self.gain_step);
        if !self.target_gain.is_finite() {
            self.target_gain = 1.0;
        }
        if !self.gain.is_finite() {
            self.gain = 1.0;
        }
    }

    #[inline(always)]
    pub fn process(
        &mut self,
        in_l: f64,
        in_r: f64,
        out_l: f64,
        out_r: f64,
        enabled: bool,
        coeffs: AutoMakeupCoeffs,
    ) -> (f64, f64) {
        if !enabled && (self.gain - 1.0).abs() < 1e-6 && (self.target_gain - 1.0).abs() < 1e-6 {
            self.reset();
            return (out_l, out_r);
        }
        self.p_in_acc += 0.5 * (in_l * in_l + in_r * in_r);
        self.p_out_acc += 0.5 * (out_l * out_l + out_r * out_r);
        self.counter += 1;

        if self.counter >= 64 {
            let avg_in = self.p_in_acc * (1.0 / 64.0);
            let avg_out = self.p_out_acc * (1.0 / 64.0);
            self.p_in_acc = 0.0;
            self.p_out_acc = 0.0;
            self.counter = 0;
            let one_minus_rms = 1.0 - coeffs.rms_c64;
            self.in_pwr = ftz(coeffs.rms_c64 * self.in_pwr + one_minus_rms * avg_in);
            self.out_pwr = ftz(coeffs.rms_c64 * self.out_pwr + one_minus_rms * avg_out);
            self.gate_pwr = ftz(coeffs.gate_c64 * self.gate_pwr + (1.0 - coeffs.gate_c64) * avg_in);
            if enabled {
                if self.gate_pwr > 1.585e-5 && self.in_pwr > 1.585e-5 && self.out_pwr > 1e-6 {
                    if self.out_pwr < 1e-5 * self.in_pwr {
                        // Extreme attenuation (>50 dB cut, e.g. steep HPF): decay toward 1.0 instead of slamming +24 dB
                        let decayed = coeffs.rms_c64 * self.target_gain + one_minus_rms * 1.0;
                        self.target_gain = if decayed.is_finite() {
                            decayed.clamp(0.0630957344, 1.0)
                        } else {
                            1.0
                        };
                    } else {
                        let eff_out_pwr = if self.out_pwr < self.in_pwr * 0.25 {
                            self.out_pwr.max(avg_out * 0.25).min(self.in_pwr)
                        } else {
                            self.out_pwr
                        };
                        let ratio = (self.in_pwr / eff_out_pwr).sqrt();
                        self.target_gain = if ratio.is_finite() {
                            ratio.clamp(0.0630957344, 15.84893192) // -24 dB .. +24 dB
                        } else {
                            1.0
                        };
                    }
                } else {
                    // Below -48 dBFS input or -60 dBFS output: slowly decay target_gain toward 1.0
                    let decayed = coeffs.rms_c64 * self.target_gain + one_minus_rms * 1.0;
                    self.target_gain = if decayed.is_finite() {
                        decayed.clamp(0.0630957344, 15.84893192)
                    } else {
                        1.0
                    };
                }
            } else {
                self.target_gain = 1.0;
            }
            if !self.gain.is_finite() {
                self.gain = 1.0;
            }
            let raw_next = coeffs.smooth_c64 * self.gain + (1.0 - coeffs.smooth_c64) * self.target_gain;
            let next_g = if raw_next.is_finite() {
                raw_next.clamp(0.0630957344, 15.84893192)
            } else {
                1.0
            };
            self.gain_step = ftz((next_g - self.gain) * (1.0 / 64.0));
        }
        self.gain += self.gain_step;
        (out_l * self.gain, out_r * self.gain)
    }
}
