use std::f64::consts::PI;

pub const SQRT_2_INV: f64 = std::f64::consts::FRAC_1_SQRT_2;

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

#[inline]
pub fn db_to_lin(db: f64) -> f64 {
    10.0_f64.powf(db / 20.0)
}

#[inline]
pub fn lin_to_db(lin: f64) -> f64 {
    20.0 * lin.max(1e-12).log10()
}

#[inline(always)]
pub fn fast_tanh(x: f64) -> f64 {
    if x >= 4.0 {
        return 1.0;
    }
    if x <= -4.0 {
        return -1.0;
    }
    let x2 = x * x;
    let x4 = x2 * x2;
    x * (945.0 + 105.0 * x2 + x4) / (945.0 + 420.0 * x2 + 15.0 * x4)
}

#[derive(Copy, Clone, Debug)]
pub struct EqSatBlockCtx {
    pub active: bool,
    pub is_transistor: bool,
    pub k_drive: f64,
    pub bias: f64,
    pub tanh_bias: f64,
    pub inv_norm: f64,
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
                tanh_bias: 0.0,
                inv_norm: 1.0,
                dc_r: 0.998,
            };
        }
        let dc_r = (1.0 - (2.0 * PI * 10.0 / sr.max(8000.0))).clamp(0.95, 0.9999);
        if is_transistor {
            // Class-A solid-state: crisp symmetric blend of 0.78*tanh + 0.22*algebraic soft-clip
            let k_drive = 1.0 + d * 3.6;
            let bias = 0.02 * d;
            let ref_t = fast_tanh(k_drive + bias);
            let ref_a = (k_drive + bias) / (1.0 + (k_drive + bias).abs());
            let base_t = fast_tanh(bias);
            let base_a = bias / (1.0 + bias.abs());
            let denom = (0.78 * (ref_t - base_t) + 0.22 * (ref_a - base_a)).max(1e-6);
            Self {
                active: true,
                is_transistor: true,
                k_drive,
                bias,
                tanh_bias: base_t,
                inv_norm: 1.0 / denom,
                dc_r,
            }
        } else {
            // Triode tube: warm asymmetric even-harmonic saturation
            let k_drive = 1.0 + d * 2.8;
            let bias = 0.14 * d;
            let base_t = fast_tanh(bias);
            let denom = (fast_tanh(k_drive + bias) - base_t).max(1e-6);
            Self {
                active: true,
                is_transistor: false,
                k_drive,
                bias,
                tanh_bias: base_t,
                inv_norm: 1.0 / denom,
                dc_r,
            }
        }
    }
}

#[inline(always)]
fn eval_eq_sat_curve(v: f64, ctx: &EqSatBlockCtx) -> f64 {
    let u = v * ctx.k_drive + ctx.bias;
    if ctx.is_transistor {
        let t = fast_tanh(u) - ctx.tanh_bias;
        let a = u / (1.0 + u.abs()) - ctx.bias / (1.0 + ctx.bias.abs());
        (0.78 * t + 0.22 * a) * ctx.inv_norm
    } else {
        (fast_tanh(u) - ctx.tanh_bias) * ctx.inv_norm
    }
}

#[inline(always)]
pub fn eq_sat_sample_2x(
    x: f64,
    ctx: &EqSatBlockCtx,
    prev: &mut f64,
    dc_x: &mut f64,
    dc_y: &mut f64,
) -> f64 {
    let mid = 0.5 * (*prev + x);
    *prev = x;
    let y0 = eval_eq_sat_curve(mid, ctx);
    let y1 = eval_eq_sat_curve(x, ctx);
    let sat = 0.5 * (y0 + y1);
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
        let alpha = sin_w / (2.0 * q.max(0.1));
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
        let a = 10.0_f64.powf(gain_db / 40.0);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.max(0.25));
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
        let a = 10.0_f64.powf(gain_db / 40.0);
        let (sin_w, cos_w) = Self::clamped_omega(sr, hz);
        let alpha = sin_w / (2.0 * q.max(0.25));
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
        let alpha = sin_w / (2.0 * q.max(0.1));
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

/// Configure a 2-biquad HPF pair for slopes 0..=5:
/// 0=6dB/oct, 1=12dB/oct Butter, 2=LR12 (Q=0.5), 3=18dB/oct Butter, 4=24dB/oct Butter, 5=LR24.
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

/// Phase-compensated 3-band Linkwitz-Riley 4th-order (LR4) crossover in Float64.
/// Identity: AP2(f_high)*LP4(f_low) + LP4(f_high)*HP4(f_low) + HP4(f_high)*HP4(f_low)
///         = AP2(f_high)*AP2(f_low), yielding exact unity magnitude across 20 Hz - 20 kHz.
#[derive(Copy, Clone, Debug)]
pub struct Lr4Crossover3Band {
    lp_lo_1: Biquad64,
    lp_lo_2: Biquad64,
    hp_lo_1: Biquad64,
    hp_lo_2: Biquad64,
    ap_hi_on_lo: Biquad64,
    lp_hi_1: Biquad64,
    lp_hi_2: Biquad64,
    hp_hi_1: Biquad64,
    hp_hi_2: Biquad64,
}

impl Lr4Crossover3Band {
    pub fn new(sr: f64, f_low: f64, f_high: f64) -> Self {
        let mut s = Self {
            lp_lo_1: Biquad64::identity(),
            lp_lo_2: Biquad64::identity(),
            hp_lo_1: Biquad64::identity(),
            hp_lo_2: Biquad64::identity(),
            ap_hi_on_lo: Biquad64::identity(),
            lp_hi_1: Biquad64::identity(),
            lp_hi_2: Biquad64::identity(),
            hp_hi_1: Biquad64::identity(),
            hp_hi_2: Biquad64::identity(),
        };
        s.set_frequencies(sr, f_low, f_high);
        s
    }

    pub fn set_frequencies(&mut self, sr: f64, f_low: f64, f_high: f64) {
        let fl = f_low.clamp(60.0, 800.0);
        let fh = f_high.max(fl * 2.0).clamp(1000.0, (sr * 0.45).min(12000.0));
        self.lp_lo_1.set_lpf(sr, fl, SQRT_2_INV);
        self.lp_lo_2.set_lpf(sr, fl, SQRT_2_INV);
        self.hp_lo_1.set_hpf(sr, fl, SQRT_2_INV);
        self.hp_lo_2.set_hpf(sr, fl, SQRT_2_INV);
        self.ap_hi_on_lo.set_allpass(sr, fh, SQRT_2_INV);
        self.lp_hi_1.set_lpf(sr, fh, SQRT_2_INV);
        self.lp_hi_2.set_lpf(sr, fh, SQRT_2_INV);
        self.hp_hi_1.set_hpf(sr, fh, SQRT_2_INV);
        self.hp_hi_2.set_hpf(sr, fh, SQRT_2_INV);
    }

    pub fn reset(&mut self) {
        self.lp_lo_1.reset();
        self.lp_lo_2.reset();
        self.hp_lo_1.reset();
        self.hp_lo_2.reset();
        self.ap_hi_on_lo.reset();
        self.lp_hi_1.reset();
        self.lp_hi_2.reset();
        self.hp_hi_1.reset();
        self.hp_hi_2.reset();
    }

    pub fn flush_denormals(&mut self) {
        self.lp_lo_1.flush_denormals();
        self.lp_lo_2.flush_denormals();
        self.hp_lo_1.flush_denormals();
        self.hp_lo_2.flush_denormals();
        self.ap_hi_on_lo.flush_denormals();
        self.lp_hi_1.flush_denormals();
        self.lp_hi_2.flush_denormals();
        self.hp_hi_1.flush_denormals();
        self.hp_hi_2.flush_denormals();
    }

    #[inline]
    pub fn process(&mut self, x: f64) -> (f64, f64, f64) {
        let lo_raw = self.lp_lo_2.process(self.lp_lo_1.process(x));
        let lo = self.ap_hi_on_lo.process(lo_raw);
        let mh = self.hp_lo_2.process(self.hp_lo_1.process(x));
        let mid = self.lp_hi_2.process(self.lp_hi_1.process(mh));
        let hi = self.hp_hi_2.process(self.hp_hi_1.process(mh));
        (lo, mid, hi)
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
}

/// Precomputed per-block smoothing coefficients for bidirectional Auto Makeup Gain (64-sample stride).
#[derive(Copy, Clone, Debug)]
pub struct AutoMakeupCoeffs {
    pub rms_c64: f64,
    pub smooth_c64: f64,
}

impl AutoMakeupCoeffs {
    #[inline]
    pub fn new(sr: f64) -> Self {
        let safe_sr = sr.max(8000.0);
        Self {
            rms_c64: (-64.0 / (safe_sr * 0.25).max(1.0)).exp(),
            smooth_c64: (-64.0 / (safe_sr * 0.12).max(1.0)).exp(),
        }
    }
}

/// Bidirectional RMS-matched Auto Makeup Gain (±18 dB) with -48 dBFS silence gate.
/// Uses 64-sample block accumulation + linear gain interpolation to stay well inside RT CPU budgets.
#[derive(Copy, Clone, Debug)]
pub struct AutoMakeupStage {
    in_pwr: f64,
    out_pwr: f64,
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
            p_in_acc: 0.0,
            p_out_acc: 0.0,
            target_gain: 1.0,
            gain: 1.0,
            gain_step: 0.0,
            counter: 0,
        }
    }

    pub fn reset(&mut self) {
        self.in_pwr = 0.0;
        self.out_pwr = 0.0;
        self.p_in_acc = 0.0;
        self.p_out_acc = 0.0;
        self.target_gain = 1.0;
        self.gain = 1.0;
        self.gain_step = 0.0;
        self.counter = 0;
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
            if enabled {
                if self.in_pwr > 1.585e-5 && self.out_pwr > 1e-9 {
                    self.target_gain = (self.in_pwr / self.out_pwr)
                        .sqrt()
                        .clamp(0.12589254, 7.94328235); // -18 dB .. +18 dB
                }
            } else {
                self.target_gain = 1.0;
            }
            let next_g = ftz(
                coeffs.smooth_c64 * self.gain + (1.0 - coeffs.smooth_c64) * self.target_gain,
            );
            self.gain_step = (next_g - self.gain) * (1.0 / 64.0);
        }
        self.gain += self.gain_step;
        (out_l * self.gain, out_r * self.gain)
    }
}
