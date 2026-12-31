use std::f64::consts::PI;

use crate::contract::{
    master_idx, MASTER_PARAM_COUNT, MASTER_PARAM_DEFAULTS, MASTER_PARAM_MAXS, MASTER_PARAM_MINS,
};
use crate::filters::{
    configure_eq_band, configure_hpf_bank, configure_lpf_bank, db_to_lin, eq_sat_sample_2x,
    fast_tanh, ftz, ftz_f32, lin_to_db, AutoMakeupCoeffs, AutoMakeupStage, Biquad64,
    EqSatBlockCtx, LinearRamp, Lr4Crossover4Band, SQRT_2_INV,
};

const DEFAULT_MASTER_ORDER: [u8; 4] = [0, 1, 2, 3]; // tape, eq, buscomp, multiband

/// 4x linear-oversampled tape waveshaper (keeps legacy symbol name for callers).
#[inline(always)]
fn soft_tape_sat_2x(
    x: f64,
    k_drive: f64,
    bias: f64,
    tanh_bias: f64,
    inv_norm: f64,
    wet: f64,
    prev: &mut f64,
) -> f64 {
    let p = *prev;
    *prev = x;
    let s1 = p + 0.25 * (x - p);
    let s2 = 0.5 * (p + x);
    let s3 = p + 0.75 * (x - p);
    let y0 = (fast_tanh(s1 * k_drive + bias) - tanh_bias) * inv_norm;
    let y1 = (fast_tanh(s2 * k_drive + bias) - tanh_bias) * inv_norm;
    let y2 = (fast_tanh(s3 * k_drive + bias) - tanh_bias) * inv_norm;
    let y3 = (fast_tanh(x * k_drive + bias) - tanh_bias) * inv_norm;
    let sat = 0.25 * (y0 + y1 + y2 + y3);
    x + (sat - x) * wet
}

#[inline]
fn compute_bus_comp_gain_db(level_db: f64, thresh_db: f64, ratio: f64, knee_db: f64) -> f64 {
    if ratio <= 1.001 {
        return 0.0;
    }
    let slope = 1.0 - 1.0 / ratio;
    let half_knee = knee_db.max(0.0) * 0.5;
    let diff = level_db - thresh_db;
    if half_knee <= 1e-6 {
        if diff > 0.0 {
            -slope * diff
        } else {
            0.0
        }
    } else if diff <= -half_knee {
        0.0
    } else if diff >= half_knee {
        -slope * diff
    } else {
        let t = diff + half_knee;
        -slope * (t * t) / (4.0 * half_knee)
    }
}

/// Pre-expanded 4x Catmull-Rom true-peak estimator with exact L1-norm (1.25x) fast-skip.
#[inline]
fn estimate_true_peak_4x_thresh(
    hist_l: &mut [f64; 4],
    hist_r: &mut [f64; 4],
    x_l: f64,
    x_r: f64,
    threshold: f64,
) -> f64 {
    hist_l[0] = hist_l[1];
    hist_l[1] = hist_l[2];
    hist_l[2] = hist_l[3];
    hist_l[3] = x_l;

    hist_r[0] = hist_r[1];
    hist_r[1] = hist_r[2];
    hist_r[2] = hist_r[3];
    hist_r[3] = x_r;

    let max_l = hist_l[0]
        .abs()
        .max(hist_l[1].abs())
        .max(hist_l[2].abs())
        .max(hist_l[3].abs());
    let max_r = hist_r[0]
        .abs()
        .max(hist_r[1].abs())
        .max(hist_r[2].abs())
        .max(hist_r[3].abs());
    let mut peak = hist_l[2]
        .abs()
        .max(hist_r[2].abs())
        .max(x_l.abs())
        .max(x_r.abs());

    // Exact L1 norm of Catmull-Rom at t in {0.25, 0.5, 0.75} is <= 1.25
    if max_l.max(max_r) * 1.25 <= threshold {
        return peak;
    }
    if max_l * 1.25 > threshold {
        let (y0, y1, y2, y3) = (hist_l[0], hist_l[1], hist_l[2], hist_l[3]);
        let p25 = (-0.0703125 * y0 + 0.8671875 * y1 + 0.2265625 * y2 - 0.0234375 * y3).abs();
        let p50 = (-0.0625 * y0 + 0.5625 * y1 + 0.5625 * y2 - 0.0625 * y3).abs();
        let p75 = (-0.0234375 * y0 + 0.2265625 * y1 + 0.8671875 * y2 - 0.0703125 * y3).abs();
        peak = peak.max(p25).max(p50).max(p75);
    }
    if max_r * 1.25 > threshold {
        let (y0, y1, y2, y3) = (hist_r[0], hist_r[1], hist_r[2], hist_r[3]);
        let p25 = (-0.0703125 * y0 + 0.8671875 * y1 + 0.2265625 * y2 - 0.0234375 * y3).abs();
        let p50 = (-0.0625 * y0 + 0.5625 * y1 + 0.5625 * y2 - 0.0625 * y3).abs();
        let p75 = (-0.0234375 * y0 + 0.2265625 * y1 + 0.8671875 * y2 - 0.0703125 * y3).abs();
        peak = peak.max(p25).max(p50).max(p75);
    }
    peak
}

#[derive(Copy, Clone, Debug)]
struct MasterFrameCtx {
    ceiling_lin: f64,
    lim_att_coeff: f64,
    lim_rel_coeff: f64,
    tape_k_drive: f64,
    tape_bias: f64,
    tape_tanh_bias: f64,
    tape_inv_norm: f64,
    tape_wet: f64,
    tape_do_sat: bool,
    tape_width: f64,
    tape_do_mono_bass: bool,
    dc_r: f64,
    bus_th: f64,
    bus_ratio: f64,
    bus_makeup_db: f64,
    bus_makeup_lin: f64,
    bus_par_mix: f64,
    bus_att_c: f64,
    bus_rel_c: f64,
    eq_sat: EqSatBlockCtx,
    tape_am: bool,
    eq_am: bool,
    bus_am: bool,
    mb_am: bool,
    am_coeffs: AutoMakeupCoeffs,
    band_th: [f64; 4],
    band_ratio: [f64; 4],
    band_makeup_db: [f64; 4],
    band_att_c: [f64; 4],
    band_rel_c: [f64; 4],
}

impl MasterFrameCtx {
    fn from_params(
        sr: f64,
        latency_samples: usize,
        dc_r: f64,
        params: &[f64; MASTER_PARAM_COUNT],
    ) -> Self {
        let drive = params[master_idx::TAPE_DRIVE].clamp(0.0, 1.0);
        let tape_do_sat = drive > 1e-4;
        let tape_k_drive = 1.0 + drive * 4.0 + drive * drive * 8.0;
        let tape_bias = 0.08 * drive + 0.08 * drive * drive;
        let tape_wet = (drive / 0.08).min(1.0);
        let tape_tanh_bias = if tape_do_sat { fast_tanh(tape_bias) } else { 0.0 };
        let tape_inv_norm = if tape_do_sat {
            let ref_pos = fast_tanh(tape_k_drive + tape_bias) - tape_tanh_bias;
            let ref_neg = tape_tanh_bias - fast_tanh(-tape_k_drive + tape_bias);
            let denom = (0.5 * (ref_pos + ref_neg)).max(1e-6);
            let comp = 1.0 / (1.0 + 0.14 * (tape_k_drive - 1.0)).powf(0.35);
            comp / denom
        } else {
            1.0
        };
        let bus_makeup_db = params[master_idx::BUS_COMP_MAKEUP_DB];
        let bus_makeup_lin = if bus_makeup_db.abs() < 1e-6 {
            1.0
        } else {
            db_to_lin(bus_makeup_db)
        };
        let bases = [
            master_idx::BAND_LOW_THRESHOLD_DB,
            master_idx::BAND_MID_THRESHOLD_DB,
            master_idx::BAND_HIGH_MID_THRESHOLD_DB,
            master_idx::BAND_HIGH_THRESHOLD_DB,
        ];
        let mut band_th = [0.0; 4];
        let mut band_ratio = [1.0; 4];
        let mut band_makeup_db = [0.0; 4];
        let mut band_att_c = [0.0; 4];
        let mut band_rel_c = [0.0; 4];
        for (b, &base) in bases.iter().enumerate() {
            band_th[b] = params[base];
            band_ratio[b] = params[base + 1];
            band_att_c[b] = (-1.0 / (sr * params[base + 2] * 0.001).max(1.0)).exp();
            band_rel_c[b] = (-1.0 / (sr * params[base + 3] * 0.001).max(1.0)).exp();
            band_makeup_db[b] = params[base + 4];
        }
        Self {
            ceiling_lin: db_to_lin(params[master_idx::LIMITER_CEILING_DBTP]),
            lim_att_coeff: (-1.0 / (latency_samples as f64 * 0.20).max(1.0)).exp(),
            lim_rel_coeff: (-1.0 / (sr * 0.060).max(1.0)).exp(),
            tape_k_drive,
            tape_bias,
            tape_tanh_bias,
            tape_inv_norm,
            tape_wet,
            tape_do_sat,
            tape_width: params[master_idx::STEREO_WIDTH].clamp(0.0, 2.0),
            tape_do_mono_bass: params[master_idx::MONO_BASS_HZ] > 20.5,
            dc_r,
            bus_th: params[master_idx::BUS_COMP_THRESHOLD_DB],
            bus_ratio: params[master_idx::BUS_COMP_RATIO],
            bus_makeup_db,
            bus_makeup_lin,
            bus_par_mix: params[master_idx::BUS_COMP_MIX].clamp(0.0, 1.0),
            bus_att_c: (-1.0 / (sr * params[master_idx::BUS_COMP_ATTACK_MS] * 0.001).max(1.0)).exp(),
            bus_rel_c: (-1.0 / (sr * params[master_idx::BUS_COMP_RELEASE_MS] * 0.001).max(1.0)).exp(),
            eq_sat: EqSatBlockCtx::new(
                sr,
                params[master_idx::EQ_SAT_DRIVE],
                params[master_idx::EQ_SAT_MODE] > 0.5,
            ),
            tape_am: params[master_idx::TAPE_AUTO_MAKEUP] > 0.5,
            eq_am: params[master_idx::EQ_AUTO_MAKEUP] > 0.5,
            bus_am: params[master_idx::BUS_COMP_AUTO_MAKEUP] > 0.5,
            mb_am: params[master_idx::MB_AUTO_MAKEUP] > 0.5,
            am_coeffs: AutoMakeupCoeffs::new(sr),
            band_th,
            band_ratio,
            band_makeup_db,
            band_att_c,
            band_rel_c,
        }
    }
}

#[derive(Copy, Clone, Debug)]
struct BandLimiterState {
    env_db: f64,
    gr_db: f64,
    cached_total_db: f64,
    cached_gain_lin: f64,
}

impl Default for BandLimiterState {
    fn default() -> Self {
        Self {
            env_db: -96.0,
            gr_db: 0.0,
            cached_total_db: f64::NAN,
            cached_gain_lin: 1.0,
        }
    }
}

struct MasterFrontState {
    order: [u8; 4], // permutation of 0=tape, 1=eq, 2=buscomp, 3=multiband

    // Tape & Stereo Width (Studer A800 / Neve Portico MBP)
    tape_bump_l: Biquad64,
    tape_bump_r: Biquad64,
    tape_tone_l: Biquad64,
    tape_tone_r: Biquad64,
    tape_prev_l: f64,
    tape_prev_r: f64,
    dc_x_l: f64,
    dc_x_r: f64,
    dc_y_l: f64,
    dc_y_r: f64,
    mono_bass_hpf: Biquad64,
    tape_auto_makeup: AutoMakeupStage,

    // Pre-EQ Tube/Transistor saturation state
    eq_sat_prev_l: f64,
    eq_sat_prev_r: f64,
    eq_dc_x_l: f64,
    eq_dc_x_r: f64,
    eq_dc_y_l: f64,
    eq_dc_y_r: f64,

    // Master EQ: 4-stage HPF + 4-stage LPF + 4 parametric bands
    eq_hpf_l: [Biquad64; 4],
    eq_hpf_r: [Biquad64; 4],
    eq_lpf_l: [Biquad64; 4],
    eq_lpf_r: [Biquad64; 4],
    eq_b_l: [Biquad64; 4],
    eq_b_r: [Biquad64; 4],
    eq_auto_makeup: AutoMakeupStage,

    // Mix Bus Compressor (SSL G-Series stereo glue)
    bus_sc_hpf_l: Biquad64,
    bus_sc_hpf_r: Biquad64,
    bus_env_db: f64,
    bus_gr_db: f64,
    cached_bus_gr_db: f64,
    cached_bus_gr_lin: f64,
    cached_bus_manual_db: f64,
    cached_bus_manual_lin: f64,
    bus_auto_makeup: AutoMakeupStage,

    // LR4 4-band crossover (kept running always to eliminate phase-cancellation bypass notch)
    xover_l: Lr4Crossover4Band,
    xover_r: Lr4Crossover4Band,
    band_states: [BandLimiterState; 4],
    mb_auto_makeup: AutoMakeupStage,
}

impl MasterFrontState {
    fn new(sr: f64, order: [u8; 4]) -> Self {
        Self {
            order,
            tape_bump_l: Biquad64::identity(),
            tape_bump_r: Biquad64::identity(),
            tape_tone_l: Biquad64::identity(),
            tape_tone_r: Biquad64::identity(),
            tape_prev_l: 0.0,
            tape_prev_r: 0.0,
            dc_x_l: 0.0,
            dc_x_r: 0.0,
            dc_y_l: 0.0,
            dc_y_r: 0.0,
            mono_bass_hpf: Biquad64::identity(),
            tape_auto_makeup: AutoMakeupStage::new(),
            eq_sat_prev_l: 0.0,
            eq_sat_prev_r: 0.0,
            eq_dc_x_l: 0.0,
            eq_dc_x_r: 0.0,
            eq_dc_y_l: 0.0,
            eq_dc_y_r: 0.0,
            eq_hpf_l: [Biquad64::identity(); 4],
            eq_hpf_r: [Biquad64::identity(); 4],
            eq_lpf_l: [Biquad64::identity(); 4],
            eq_lpf_r: [Biquad64::identity(); 4],
            eq_b_l: [Biquad64::identity(); 4],
            eq_b_r: [Biquad64::identity(); 4],
            eq_auto_makeup: AutoMakeupStage::new(),
            bus_sc_hpf_l: Biquad64::identity(),
            bus_sc_hpf_r: Biquad64::identity(),
            bus_env_db: -96.0,
            bus_gr_db: 0.0,
            cached_bus_gr_db: f64::NAN,
            cached_bus_gr_lin: 1.0,
            cached_bus_manual_db: f64::NAN,
            cached_bus_manual_lin: 1.0,
            bus_auto_makeup: AutoMakeupStage::new(),
            xover_l: Lr4Crossover4Band::new(sr, 160.0, 800.0, 3500.0),
            xover_r: Lr4Crossover4Band::new(sr, 160.0, 800.0, 3500.0),
            band_states: [BandLimiterState::default(); 4],
            mb_auto_makeup: AutoMakeupStage::new(),
        }
    }

    fn reset_signal_state(&mut self) {
        self.tape_bump_l.reset();
        self.tape_bump_r.reset();
        self.tape_tone_l.reset();
        self.tape_tone_r.reset();
        self.tape_prev_l = 0.0;
        self.tape_prev_r = 0.0;
        self.dc_x_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_l = 0.0;
        self.dc_y_r = 0.0;
        self.mono_bass_hpf.reset();
        self.tape_auto_makeup.reset();
        self.eq_sat_prev_l = 0.0;
        self.eq_sat_prev_r = 0.0;
        self.eq_dc_x_l = 0.0;
        self.eq_dc_x_r = 0.0;
        self.eq_dc_y_l = 0.0;
        self.eq_dc_y_r = 0.0;
        for s in 0..4 {
            self.eq_hpf_l[s].reset();
            self.eq_hpf_r[s].reset();
            self.eq_lpf_l[s].reset();
            self.eq_lpf_r[s].reset();
        }
        for b in 0..4 {
            self.eq_b_l[b].reset();
            self.eq_b_r[b].reset();
        }
        self.eq_auto_makeup.reset();
        self.bus_sc_hpf_l.reset();
        self.bus_sc_hpf_r.reset();
        self.bus_env_db = -96.0;
        self.bus_gr_db = 0.0;
        self.cached_bus_gr_db = f64::NAN;
        self.cached_bus_gr_lin = 1.0;
        self.cached_bus_manual_db = f64::NAN;
        self.cached_bus_manual_lin = 1.0;
        self.bus_auto_makeup.reset();
        self.xover_l.reset();
        self.xover_r.reset();
        self.band_states = [BandLimiterState::default(); 4];
        self.mb_auto_makeup.reset();
    }

    fn reset_auto_makeups(&mut self) {
        self.tape_auto_makeup.reset();
        self.eq_auto_makeup.reset();
        self.bus_auto_makeup.reset();
        self.mb_auto_makeup.reset();
    }

    fn warm_copy_dynamics_from(&mut self, src: &MasterFrontState) {
        self.tape_auto_makeup = src.tape_auto_makeup;
        self.eq_auto_makeup = src.eq_auto_makeup;
        self.bus_auto_makeup = src.bus_auto_makeup;
        self.mb_auto_makeup = src.mb_auto_makeup;
        self.bus_env_db = src.bus_env_db;
        self.bus_gr_db = src.bus_gr_db;
        self.cached_bus_gr_db = src.cached_bus_gr_db;
        self.cached_bus_gr_lin = src.cached_bus_gr_lin;
        self.cached_bus_manual_db = src.cached_bus_manual_db;
        self.cached_bus_manual_lin = src.cached_bus_manual_lin;
        self.band_states = src.band_states;
    }

    fn flush_denormals(&mut self) {
        self.tape_bump_l.flush_denormals();
        self.tape_bump_r.flush_denormals();
        self.tape_tone_l.flush_denormals();
        self.tape_tone_r.flush_denormals();
        self.tape_prev_l = ftz(self.tape_prev_l);
        self.tape_prev_r = ftz(self.tape_prev_r);
        self.dc_x_l = ftz(self.dc_x_l);
        self.dc_x_r = ftz(self.dc_x_r);
        self.dc_y_l = ftz(self.dc_y_l);
        self.dc_y_r = ftz(self.dc_y_r);
        self.mono_bass_hpf.flush_denormals();
        self.tape_auto_makeup.flush_denormals();
        self.eq_sat_prev_l = ftz(self.eq_sat_prev_l);
        self.eq_sat_prev_r = ftz(self.eq_sat_prev_r);
        self.eq_dc_x_l = ftz(self.eq_dc_x_l);
        self.eq_dc_x_r = ftz(self.eq_dc_x_r);
        self.eq_dc_y_l = ftz(self.eq_dc_y_l);
        self.eq_dc_y_r = ftz(self.eq_dc_y_r);
        for s in 0..4 {
            self.eq_hpf_l[s].flush_denormals();
            self.eq_hpf_r[s].flush_denormals();
            self.eq_lpf_l[s].flush_denormals();
            self.eq_lpf_r[s].flush_denormals();
        }
        for b in 0..4 {
            self.eq_b_l[b].flush_denormals();
            self.eq_b_r[b].flush_denormals();
        }
        self.eq_auto_makeup.flush_denormals();
        self.bus_sc_hpf_l.flush_denormals();
        self.bus_sc_hpf_r.flush_denormals();
        self.bus_auto_makeup.flush_denormals();
        self.xover_l.flush_denormals();
        self.xover_r.flush_denormals();
        self.mb_auto_makeup.flush_denormals();
    }

    fn sync_coeffs(&mut self, sr: f64, params: &[f64; MASTER_PARAM_COUNT]) {
        // Tape head-bump, tone shelf & M/S mono-bass filter
        let drive = params[master_idx::TAPE_DRIVE].clamp(0.0, 1.0);
        if drive <= 1e-4 {
            self.tape_prev_l = 0.0;
            self.tape_prev_r = 0.0;
            self.dc_x_l = 0.0;
            self.dc_x_r = 0.0;
            self.dc_y_l = 0.0;
            self.dc_y_r = 0.0;
        }
        if params[master_idx::EQ_SAT_DRIVE].clamp(0.0, 1.0) <= 1e-4 {
            self.eq_sat_prev_l = 0.0;
            self.eq_sat_prev_r = 0.0;
            self.eq_dc_x_l = 0.0;
            self.eq_dc_x_r = 0.0;
            self.eq_dc_y_l = 0.0;
            self.eq_dc_y_r = 0.0;
        }
        let tone = params[master_idx::TAPE_TONE].clamp(-1.0, 1.0);
        let bump_db = 2.4 * drive;
        if bump_db.abs() > 1e-4 {
            self.tape_bump_l.set_low_shelf_q(sr, 85.0, SQRT_2_INV, bump_db);
            self.tape_bump_r.set_low_shelf_q(sr, 85.0, SQRT_2_INV, bump_db);
        } else {
            self.tape_bump_l.set_identity();
            self.tape_bump_r.set_identity();
        }
        let tone_db = 2.5 * tone;
        if tone_db.abs() > 1e-4 {
            self.tape_tone_l.set_high_shelf_q(sr, 4500.0, SQRT_2_INV, tone_db);
            self.tape_tone_r.set_high_shelf_q(sr, 4500.0, SQRT_2_INV, tone_db);
        } else {
            self.tape_tone_l.set_identity();
            self.tape_tone_r.set_identity();
        }
        let mono_hz = params[master_idx::MONO_BASS_HZ];
        if mono_hz > 20.5 {
            self.mono_bass_hpf.set_hpf(sr, mono_hz, SQRT_2_INV);
        } else {
            self.mono_bass_hpf.set_identity();
        }

        // Mix Bus Compressor sidechain HPF
        let sc_hz = params[master_idx::BUS_COMP_SC_HPF_HZ];
        if sc_hz > 20.5 {
            self.bus_sc_hpf_l.set_hpf(sr, sc_hz, SQRT_2_INV);
            self.bus_sc_hpf_r.set_hpf(sr, sc_hz, SQRT_2_INV);
        } else {
            self.bus_sc_hpf_l.set_identity();
            self.bus_sc_hpf_r.set_identity();
        }

        let hpf = params[master_idx::EQ_HPF_HZ];
        let hpf_slope = params[master_idx::EQ_HPF_SLOPE].round().clamp(0.0, 7.0) as u8;
        configure_hpf_bank(&mut self.eq_hpf_l, sr, hpf, hpf_slope);
        configure_hpf_bank(&mut self.eq_hpf_r, sr, hpf, hpf_slope);

        let lpf = params[master_idx::EQ_LPF_HZ];
        let lpf_slope = params[master_idx::EQ_LPF_SLOPE].round().clamp(0.0, 7.0) as u8;
        configure_lpf_bank(&mut self.eq_lpf_l, sr, lpf, lpf_slope);
        configure_lpf_bank(&mut self.eq_lpf_r, sr, lpf, lpf_slope);

        let band_bases = [
            (master_idx::EQ_B1_HZ, master_idx::EQ_B1_TYPE),
            (master_idx::EQ_B2_HZ, master_idx::EQ_B2_TYPE),
            (master_idx::EQ_B3_HZ, master_idx::EQ_B3_TYPE),
            (master_idx::EQ_B4_HZ, master_idx::EQ_B4_TYPE),
        ];
        for (b, &(base, type_idx)) in band_bases.iter().enumerate() {
            let hz = params[base];
            let db = params[base + 1];
            let q = params[base + 2];
            let btype = params[type_idx].round().clamp(0.0, 3.0) as u8;
            configure_eq_band(&mut self.eq_b_l[b], sr, hz, db, q, btype);
            configure_eq_band(&mut self.eq_b_r[b], sr, hz, db, q, btype);
        }

        let fl = params[master_idx::MB_F_LOW_HZ];
        let fm = params[master_idx::MB_F_MID_HZ].max(fl * 1.5);
        let fh = params[master_idx::MB_F_HIGH_HZ].max(fm * 1.5);
        self.xover_l.set_frequencies(sr, fl, fm, fh);
        self.xover_r.set_frequencies(sr, fl, fm, fh);
    }

    #[inline(always)]
    fn process_tape(
        &mut self,
        in_l: f64,
        in_r: f64,
        tape_mix: f64,
        ctx: &MasterFrameCtx,
    ) -> (f64, f64) {
        if tape_mix <= 1e-6 {
            self.tape_auto_makeup.reset();
            return (in_l, in_r);
        }
        let mut tl = self.tape_bump_l.process(in_l);
        let mut tr = self.tape_bump_r.process(in_r);
        tl = self.tape_tone_l.process(tl);
        tr = self.tape_tone_r.process(tr);

        // Gate 1st-order DC blocker behind do_sat so Stereo Width without drive stays flat at 20 Hz
        let (yl, yr) = if ctx.tape_do_sat {
            tl = soft_tape_sat_2x(
                tl, ctx.tape_k_drive, ctx.tape_bias, ctx.tape_tanh_bias, ctx.tape_inv_norm,
                ctx.tape_wet, &mut self.tape_prev_l,
            );
            tr = soft_tape_sat_2x(
                tr, ctx.tape_k_drive, ctx.tape_bias, ctx.tape_tanh_bias, ctx.tape_inv_norm,
                ctx.tape_wet, &mut self.tape_prev_r,
            );
            let yl = ftz(tl - self.dc_x_l + ctx.dc_r * self.dc_y_l);
            self.dc_x_l = tl;
            self.dc_y_l = yl;
            let yr = ftz(tr - self.dc_x_r + ctx.dc_r * self.dc_y_r);
            self.dc_x_r = tr;
            self.dc_y_r = yr;
            (yl, yr)
        } else {
            (tl, tr)
        };

        // M/S stereo width + mono-bass HPF on Side channel
        let mid = 0.5 * (yl + yr);
        let mut side = 0.5 * (yl - yr);
        if ctx.tape_do_mono_bass {
            side = self.mono_bass_hpf.process(side);
        }
        side *= ctx.tape_width;
        let (out_l, out_r) = self.tape_auto_makeup.process(
            in_l, in_r, mid + side, mid - side, ctx.tape_am, ctx.am_coeffs,
        );

        (
            in_l * (1.0 - tape_mix) + out_l * tape_mix,
            in_r * (1.0 - tape_mix) + out_r * tape_mix,
        )
    }

    #[inline(always)]
    fn process_bus_comp(
        &mut self,
        in_l: f64,
        in_r: f64,
        bus_mix: f64,
        ctx: &MasterFrameCtx,
        worst_bus_gr: &mut f64,
    ) -> (f64, f64) {
        if bus_mix <= 1e-6 {
            self.bus_gr_db = 0.0;
            self.bus_auto_makeup.reset();
            return (in_l, in_r);
        }
        let sc_l = self.bus_sc_hpf_l.process(in_l);
        let sc_r = self.bus_sc_hpf_r.process(in_r);
        let sc_peak_db = lin_to_db(sc_l.abs().max(sc_r.abs()));
        let coeff = if sc_peak_db > self.bus_env_db {
            ctx.bus_att_c
        } else {
            ctx.bus_rel_c
        };
        self.bus_env_db = ftz(coeff * self.bus_env_db + (1.0 - coeff) * sc_peak_db);

        let raw_gr_db = compute_bus_comp_gain_db(self.bus_env_db, ctx.bus_th, ctx.bus_ratio, 3.0);
        let eff_gr_db = raw_gr_db * bus_mix;
        self.bus_gr_db = eff_gr_db;
        if eff_gr_db < *worst_bus_gr {
            *worst_bus_gr = eff_gr_db;
        }
        let gr_gain = if eff_gr_db.abs() < 1e-6 {
            1.0
        } else if (eff_gr_db - self.cached_bus_gr_db).abs() < 1e-3 {
            self.cached_bus_gr_lin
        } else {
            let g = db_to_lin(eff_gr_db);
            self.cached_bus_gr_db = eff_gr_db;
            self.cached_bus_gr_lin = g;
            g
        };
        let (am_l, am_r) = self.bus_auto_makeup.process(
            in_l, in_r, in_l * gr_gain, in_r * gr_gain, ctx.bus_am, ctx.am_coeffs,
        );
        let manual_lin = if (bus_mix - 1.0).abs() < 1e-9 {
            ctx.bus_makeup_lin
        } else {
            let manual_db = ctx.bus_makeup_db * bus_mix;
            if manual_db.abs() < 1e-6 {
                1.0
            } else if (manual_db - self.cached_bus_manual_db).abs() < 1e-3 {
                self.cached_bus_manual_lin
            } else {
                let g = db_to_lin(manual_db);
                self.cached_bus_manual_db = manual_db;
                self.cached_bus_manual_lin = g;
                g
            }
        };
        let wet_l = am_l * manual_lin;
        let wet_r = am_r * manual_lin;
        let eff_par = ctx.bus_par_mix * bus_mix;
        (
            in_l * (1.0 - eff_par) + wet_l * eff_par,
            in_r * (1.0 - eff_par) + wet_r * eff_par,
        )
    }

    #[inline(always)]
    fn process_eq(
        &mut self,
        in_l: f64,
        in_r: f64,
        eq_mix: f64,
        ctx: &MasterFrameCtx,
    ) -> (f64, f64) {
        if eq_mix <= 1e-6 {
            self.eq_auto_makeup.reset();
            return (in_l, in_r);
        }
        let (sat_l, sat_r) = if ctx.eq_sat.active {
            (
                eq_sat_sample_2x(
                    in_l, &ctx.eq_sat,
                    &mut self.eq_sat_prev_l, &mut self.eq_dc_x_l, &mut self.eq_dc_y_l,
                ),
                eq_sat_sample_2x(
                    in_r, &ctx.eq_sat,
                    &mut self.eq_sat_prev_r, &mut self.eq_dc_x_r, &mut self.eq_dc_y_r,
                ),
            )
        } else {
            (in_l, in_r)
        };
        let mut el = sat_l;
        let mut er = sat_r;
        for s in 0..4 {
            el = self.eq_hpf_l[s].process(el);
            er = self.eq_hpf_r[s].process(er);
        }
        for s in 0..4 {
            el = self.eq_lpf_l[s].process(el);
            er = self.eq_lpf_r[s].process(er);
        }
        for b in 0..4 {
            el = self.eq_b_l[b].process(el);
            er = self.eq_b_r[b].process(er);
        }
        let (al, ar) = self.eq_auto_makeup.process(in_l, in_r, el, er, ctx.eq_am, ctx.am_coeffs);
        (
            in_l * (1.0 - eq_mix) + al * eq_mix,
            in_r * (1.0 - eq_mix) + ar * eq_mix,
        )
    }

    #[inline(always)]
    fn band_process(
        &mut self,
        band: usize,
        l: f64,
        r: f64,
        ctx: &MasterFrameCtx,
        gr_mix: f64,
    ) -> (f64, f64, f64) {
        let th = ctx.band_th[band];
        let ratio = ctx.band_ratio[band];
        let makeup_db = ctx.band_makeup_db[band];
        let st = &mut self.band_states[band];
        let peak_db = lin_to_db(l.abs().max(r.abs()));
        let coeff = if peak_db > st.env_db {
            ctx.band_att_c[band]
        } else {
            ctx.band_rel_c[band]
        };
        st.env_db = ftz(coeff * st.env_db + (1.0 - coeff) * peak_db);

        let raw_gr_db = if st.env_db > th && ratio > 1.001 {
            -(1.0 - 1.0 / ratio) * (st.env_db - th)
        } else {
            0.0
        };
        let eff_gr_db = raw_gr_db * gr_mix;
        let eff_makeup_db = makeup_db * gr_mix;
        st.gr_db = eff_gr_db;
        let total_db = eff_gr_db + eff_makeup_db;
        let gain = if total_db.abs() < 1e-6 {
            1.0
        } else if (total_db - st.cached_total_db).abs() < 1e-3 {
            st.cached_gain_lin
        } else {
            let g = db_to_lin(total_db);
            st.cached_total_db = total_db;
            st.cached_gain_lin = g;
            g
        };
        (l * gain, r * gain, eff_gr_db)
    }

    #[inline(always)]
    fn process_mb(
        &mut self,
        in_l: f64,
        in_r: f64,
        any_other_mix: bool,
        mb_mix: f64,
        ctx: &MasterFrameCtx,
        worst_band_gr: &mut [f64; 4],
    ) -> (f64, f64) {
        let (lo_l, lmid_l, hmid_l, hi_l) = self.xover_l.process(in_l);
        let (lo_r, lmid_r, hmid_r, hi_r) = self.xover_r.process(in_r);
        if mb_mix > 1e-6 {
            let (bl, br, gr0) = self.band_process(0, lo_l, lo_r, ctx, mb_mix);
            let (lml, lmr, gr1) = self.band_process(1, lmid_l, lmid_r, ctx, mb_mix);
            let (hml, hmr, gr2) = self.band_process(2, hmid_l, hmid_r, ctx, mb_mix);
            let (hl, hr, gr3) = self.band_process(3, hi_l, hi_r, ctx, mb_mix);
            if gr0 < worst_band_gr[0] { worst_band_gr[0] = gr0; }
            if gr1 < worst_band_gr[1] { worst_band_gr[1] = gr1; }
            if gr2 < worst_band_gr[2] { worst_band_gr[2] = gr2; }
            if gr3 < worst_band_gr[3] { worst_band_gr[3] = gr3; }
            self.mb_auto_makeup.process(
                in_l,
                in_r,
                bl + lml + hml + hl,
                br + lmr + hmr + hr,
                ctx.mb_am,
                ctx.am_coeffs,
            )
        } else if any_other_mix {
            self.mb_auto_makeup.reset();
            // Keep exact unity LR4 phase-aligned output while bypassed
            (lo_l + lmid_l + hmid_l + hi_l, lo_r + lmid_r + hmid_r + hi_r)
        } else {
            self.mb_auto_makeup.reset();
            (in_l, in_r)
        }
    }

    #[inline]
    fn process_sample(
        &mut self,
        in_l: f64,
        in_r: f64,
        tape_mix: f64,
        eq_mix: f64,
        bus_mix: f64,
        mb_mix: f64,
        lim_mix: f64,
        ctx: &MasterFrameCtx,
        worst_band_gr: &mut [f64; 4],
        worst_bus_gr: &mut f64,
    ) -> (f64, f64) {
        let mut l = in_l;
        let mut r = in_r;
        let any_other = tape_mix > 1e-6 || eq_mix > 1e-6 || bus_mix > 1e-6 || lim_mix > 1e-6;
        if self.order == DEFAULT_MASTER_ORDER {
            (l, r) = self.process_tape(l, r, tape_mix, ctx);
            (l, r) = self.process_eq(l, r, eq_mix, ctx);
            (l, r) = self.process_bus_comp(l, r, bus_mix, ctx, worst_bus_gr);
            return self.process_mb(l, r, any_other, mb_mix, ctx, worst_band_gr);
        }
        for slot in 0..4 {
            match self.order[slot] {
                0 => {
                    (l, r) = self.process_tape(l, r, tape_mix, ctx);
                }
                1 => {
                    (l, r) = self.process_eq(l, r, eq_mix, ctx);
                }
                2 => {
                    (l, r) = self.process_bus_comp(l, r, bus_mix, ctx, worst_bus_gr);
                }
                _ => {
                    (l, r) = self.process_mb(l, r, any_other, mb_mix, ctx, worst_band_gr);
                }
            }
        }
        (l, r)
    }
}

pub struct MasterBusCore {
    sr: f64,
    latency_samples: usize,
    params: [f64; MASTER_PARAM_COUNT],

    tape_ramp: LinearRamp,
    eq_ramp: LinearRamp,
    bus_comp_ramp: LinearRamp,
    mb_gr_ramp: LinearRamp,
    lim_ramp: LinearRamp,

    // Reorderable pre-limiter stages: {Tape, EQ, BusComp, Multiband}
    active_front: Box<MasterFrontState>,
    shadow_front: Box<MasterFrontState>,
    has_processed: bool,
    xfading: bool,
    xfade_pos: usize,
    xfade_len: usize,
    pending_order: Option<[u8; 4]>,

    // Pinned constant-lookahead L_master true-peak limiter (never swapped or cleared mid-stream)
    delay_l: Vec<f64>,
    delay_r: Vec<f64>,
    deque_idx: Vec<usize>,
    deque_val: Vec<f64>,
    deque_head: usize,
    deque_len: usize,
    sample_counter: usize,
    ring_pos: usize,
    tp_hist_l: [f64; 4],
    tp_hist_r: [f64; 4],
    out_tp_hist_l: [f64; 4],
    out_tp_hist_r: [f64; 4],
    lim_gain: f64,

    // Cached coefficients & per-param frame context
    dc_r: f64,
    frame_ctx: MasterFrameCtx,

    // Meters: [low_gr_db, low_mid_gr_db, high_gr_db, limiter_gr_db, output_tp_dbtp, bus_comp_gr_db, high_mid_gr_db]
    meters: [f32; 7],
}

impl MasterBusCore {
    pub fn new(sample_rate: u32) -> Self {
        let sr = (sample_rate.max(8000)) as f64;
        let latency_samples = (sr * 0.003).round().max(1.0) as usize;
        let xfade_len = (sr * 0.012).round().max(16.0) as usize;
        let dc_r = (1.0 - (2.0 * PI * 10.0 / sr)).clamp(0.95, 0.9999);
        let frame_ctx = MasterFrameCtx::from_params(sr, latency_samples, dc_r, &MASTER_PARAM_DEFAULTS);
        let mut s = Self {
            sr,
            latency_samples,
            params: MASTER_PARAM_DEFAULTS,
            tape_ramp: LinearRamp::new(0.0),
            eq_ramp: LinearRamp::new(0.0),
            bus_comp_ramp: LinearRamp::new(0.0),
            mb_gr_ramp: LinearRamp::new(0.0),
            lim_ramp: LinearRamp::new(0.0),
            active_front: Box::new(MasterFrontState::new(sr, DEFAULT_MASTER_ORDER)),
            shadow_front: Box::new(MasterFrontState::new(sr, DEFAULT_MASTER_ORDER)),
            has_processed: false,
            xfading: false,
            xfade_pos: 0,
            xfade_len,
            pending_order: None,
            delay_l: vec![0.0; latency_samples],
            delay_r: vec![0.0; latency_samples],
            deque_idx: vec![0; latency_samples + 1],
            deque_val: vec![1.0; latency_samples + 1],
            deque_head: 0,
            deque_len: 0,
            sample_counter: 0,
            ring_pos: 0,
            tp_hist_l: [0.0; 4],
            tp_hist_r: [0.0; 4],
            out_tp_hist_l: [0.0; 4],
            out_tp_hist_r: [0.0; 4],
            lim_gain: 1.0,
            dc_r,
            frame_ctx,
            meters: [0.0, 0.0, 0.0, 0.0, -96.0, 0.0, 0.0],
        };
        s.update_coefficients();
        s
    }

    pub fn latency_samples(&self) -> u32 {
        self.latency_samples as u32
    }

    pub fn reset(&mut self) {
        self.active_front.reset_signal_state();
        self.shadow_front.reset_signal_state();
        self.has_processed = false;
        self.xfading = false;
        self.xfade_pos = 0;
        self.pending_order = None;
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.deque_head = 0;
        self.deque_len = 0;
        self.sample_counter = 0;
        self.ring_pos = 0;
        self.tp_hist_l = [0.0; 4];
        self.tp_hist_r = [0.0; 4];
        self.out_tp_hist_l = [0.0; 4];
        self.out_tp_hist_r = [0.0; 4];
        self.lim_gain = 1.0;
        self.meters = [0.0, 0.0, 0.0, 0.0, -96.0, 0.0, 0.0];
    }

    fn update_coefficients(&mut self) {
        self.active_front.sync_coeffs(self.sr, &self.params);
        if self.xfading {
            self.shadow_front.sync_coeffs(self.sr, &self.params);
        }
        self.frame_ctx = MasterFrameCtx::from_params(
            self.sr,
            self.latency_samples,
            self.dc_r,
            &self.params,
        );

        let master_on = self.params[master_idx::ENABLED] > 0.5;
        let tape_on = master_on && self.params[master_idx::TAPE_ENABLED] > 0.5;
        let eq_on = master_on && self.params[master_idx::EQ_ENABLED] > 0.5;
        let bus_on = master_on && self.params[master_idx::BUS_COMP_ENABLED] > 0.5;
        let mb_on = master_on && self.params[master_idx::MB_ENABLED] > 0.5;
        // Decision 2: pinned true-peak limiter is always active whenever Master is enabled
        let lim_on = master_on;

        self.tape_ramp.set_target(if tape_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.eq_ramp.set_target(if eq_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.bus_comp_ramp.set_target(if bus_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.mb_gr_ramp.set_target(if mb_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        if !self.has_processed {
            self.lim_ramp.set_immediate(if lim_on { 1.0 } else { 0.0 });
        } else {
            self.lim_ramp.set_target(if lim_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        }
    }

    fn start_shadow_xfade(&mut self, target_order: [u8; 4]) {
        self.shadow_front.reset_signal_state();
        self.shadow_front.warm_copy_dynamics_from(&self.active_front);
        self.shadow_front.order = target_order;
        self.shadow_front.sync_coeffs(self.sr, &self.params);
        self.xfade_pos = 0;
        self.xfading = true;
    }

    pub fn set_params(&mut self, incoming: &[f64]) -> i32 {
        if incoming.len() != MASTER_PARAM_COUNT {
            return -1;
        }
        for i in 0..MASTER_PARAM_COUNT {
            if !incoming[i].is_finite() {
                return -2;
            }
        }
        let slot_indices = [
            master_idx::ORDER_SLOT_0,
            master_idx::ORDER_SLOT_1,
            master_idx::ORDER_SLOT_2,
            master_idx::ORDER_SLOT_3,
        ];
        let mut incoming_order = [0u8; 4];
        let mut mask = 0u8;
        for (slot, &idx) in slot_indices.iter().enumerate() {
            let raw = incoming[idx];
            let rounded = raw.round();
            if (raw - rounded).abs() > 1e-3 || rounded < 0.0 || rounded > 3.0 {
                return -4;
            }
            let val = rounded as u8;
            let bit = 1u8 << val;
            if (mask & bit) != 0 {
                return -4;
            }
            mask |= bit;
            incoming_order[slot] = val;
        }
        if mask != 0b1111 {
            return -4;
        }

        for i in 0..MASTER_PARAM_COUNT {
            self.params[i] = incoming[i].clamp(MASTER_PARAM_MINS[i], MASTER_PARAM_MAXS[i]);
        }
        // Force limiter param consistency when Master is enabled
        if self.params[master_idx::ENABLED] > 0.5 {
            self.params[master_idx::LIMITER_ENABLED] = 1.0;
        }
        // Enforce 3-crossover separation invariant (1.5x minimum ratio between adjacent splits)
        let fl = self.params[master_idx::MB_F_LOW_HZ];
        if self.params[master_idx::MB_F_MID_HZ] < fl * 1.5 {
            self.params[master_idx::MB_F_MID_HZ] =
                (fl * 1.5).min(MASTER_PARAM_MAXS[master_idx::MB_F_MID_HZ]);
        }
        let fm = self.params[master_idx::MB_F_MID_HZ];
        if self.params[master_idx::MB_F_HIGH_HZ] < fm * 1.5 {
            self.params[master_idx::MB_F_HIGH_HZ] =
                (fm * 1.5).min(MASTER_PARAM_MAXS[master_idx::MB_F_HIGH_HZ]);
        }

        let current_target = if self.xfading {
            self.pending_order.unwrap_or(self.shadow_front.order)
        } else {
            self.active_front.order
        };
        if incoming_order != current_target {
            let front_idle = self.tape_ramp.is_settled_at(0.0)
                && self.eq_ramp.is_settled_at(0.0)
                && self.bus_comp_ramp.is_settled_at(0.0)
                && self.mb_gr_ramp.is_settled_at(0.0);
            if !self.has_processed || front_idle {
                self.active_front.order = incoming_order;
                self.xfading = false;
                self.xfade_pos = 0;
                self.pending_order = None;
            } else if !self.xfading {
                self.start_shadow_xfade(incoming_order);
                self.pending_order = None;
            } else {
                self.pending_order = Some(incoming_order);
            }
        }

        self.update_coefficients();
        0
    }

    pub fn get_meters(&self, out: &mut [f32]) -> i32 {
        if out.len() < 7 {
            return -1;
        }
        out[..7].copy_from_slice(&self.meters);
        0
    }

    #[inline]
    fn process_limiter_sample(
        &mut self,
        l: f64,
        r: f64,
        lim_mix: f64,
        ctx: &MasterFrameCtx,
        min_lim_gain: &mut f64,
        out_tp: &mut f64,
    ) -> (f32, f32) {
        let req_g = if lim_mix > 1e-6 {
            let tp_in = estimate_true_peak_4x_thresh(
                &mut self.tp_hist_l,
                &mut self.tp_hist_r,
                l,
                r,
                ctx.ceiling_lin,
            );
            if tp_in > ctx.ceiling_lin {
                ctx.ceiling_lin / tp_in
            } else {
                1.0
            }
        } else {
            1.0
        };

        let pos = self.ring_pos;
        let delayed_l = self.delay_l[pos];
        let delayed_r = self.delay_r[pos];
        self.delay_l[pos] = l;
        self.delay_r[pos] = r;
        self.ring_pos = if pos + 1 >= self.latency_samples { 0 } else { pos + 1 };

        let cap = self.deque_idx.len();
        let cur_idx = self.sample_counter;
        self.sample_counter = cur_idx.wrapping_add(1);
        while self.deque_len > 0 {
            let front_idx = self.deque_idx[self.deque_head];
            if cur_idx.wrapping_sub(front_idx) >= self.latency_samples {
                self.deque_head = (self.deque_head + 1) % cap;
                self.deque_len -= 1;
            } else {
                break;
            }
        }
        while self.deque_len > 0 {
            let back_pos = (self.deque_head + self.deque_len - 1) % cap;
            if self.deque_val[back_pos] >= req_g {
                self.deque_len -= 1;
            } else {
                break;
            }
        }
        let push_pos = (self.deque_head + self.deque_len) % cap;
        self.deque_idx[push_pos] = cur_idx;
        self.deque_val[push_pos] = req_g;
        self.deque_len += 1;

        let (y_l, y_r) = if lim_mix > 1e-6 {
            let min_req_g = self.deque_val[self.deque_head];
            let coeff = if min_req_g < self.lim_gain {
                ctx.lim_att_coeff
            } else {
                ctx.lim_rel_coeff
            };
            self.lim_gain = ftz(coeff * self.lim_gain + (1.0 - coeff) * min_req_g);
            let em_peak = delayed_l.abs().max(delayed_r.abs());
            let max_allowed = if em_peak > ctx.ceiling_lin {
                ctx.ceiling_lin / em_peak
            } else {
                1.0
            };
            let g_eff = self.lim_gain.min(max_allowed);
            let g_blended = 1.0 * (1.0 - lim_mix) + g_eff * lim_mix;
            if g_blended < *min_lim_gain {
                *min_lim_gain = g_blended;
            }
            (delayed_l * g_blended, delayed_r * g_blended)
        } else {
            self.lim_gain = 1.0;
            (delayed_l, delayed_r)
        };

        let sample_tp = estimate_true_peak_4x_thresh(
            &mut self.out_tp_hist_l,
            &mut self.out_tp_hist_r,
            y_l,
            y_r,
            *out_tp,
        );
        if sample_tp > *out_tp {
            *out_tp = sample_tp;
        }
        (ftz_f32(y_l as f32), ftz_f32(y_r as f32))
    }

    pub fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let frames = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        if frames == 0 {
            return;
        }
        self.has_processed = true;

        // Fast delay-only path when all 5 ramps are settled at 0.0 and not crossfading
        if !self.xfading
            && self.tape_ramp.is_settled_at(0.0)
            && self.eq_ramp.is_settled_at(0.0)
            && self.bus_comp_ramp.is_settled_at(0.0)
            && self.mb_gr_ramp.is_settled_at(0.0)
            && self.lim_ramp.is_settled_at(0.0)
        {
            self.active_front.reset_auto_makeups();
            self.lim_gain = 1.0;
            self.deque_head = 0;
            self.deque_len = 0;
            self.tp_hist_l = [0.0; 4];
            self.tp_hist_r = [0.0; 4];
            let mut out_tp = 0.0_f64;
            let lat = self.latency_samples;
            let mut pos = self.ring_pos;
            for i in 0..frames {
                let raw_l = ftz(in_l[i] as f64);
                let raw_r = ftz(in_r[i] as f64);
                let delayed_l = self.delay_l[pos];
                let delayed_r = self.delay_r[pos];
                self.delay_l[pos] = raw_l;
                self.delay_r[pos] = raw_r;
                pos += 1;
                if pos >= lat {
                    pos = 0;
                }
                let sample_tp = estimate_true_peak_4x_thresh(
                    &mut self.out_tp_hist_l,
                    &mut self.out_tp_hist_r,
                    delayed_l,
                    delayed_r,
                    out_tp,
                );
                if sample_tp > out_tp {
                    out_tp = sample_tp;
                }
                out_l[i] = ftz_f32(delayed_l as f32);
                out_r[i] = ftz_f32(delayed_r as f32);
            }
            self.ring_pos = pos;
            self.sample_counter = self.sample_counter.wrapping_add(frames);
            for k in 0..4 {
                self.out_tp_hist_l[k] = ftz(self.out_tp_hist_l[k]);
                self.out_tp_hist_r[k] = ftz(self.out_tp_hist_r[k]);
            }
            self.meters = [
                0.0,
                0.0,
                0.0,
                0.0,
                if out_tp > 1e-12 { lin_to_db(out_tp) as f32 } else { -96.0 },
                0.0,
                0.0,
            ];
            return;
        }

        let ctx = self.frame_ctx;
        let mut worst_band_gr = [0.0_f64; 4];
        let mut worst_bus_gr_db = 0.0_f64;
        let mut min_lim_gain = 1.0_f64;
        let mut out_tp = 0.0_f64;

        let mut offset = 0_usize;
        while offset < frames {
            let end = (offset + 256).min(frames);
            if !self.xfading {
                let all_settled = self.tape_ramp.is_settled()
                    && self.eq_ramp.is_settled()
                    && self.bus_comp_ramp.is_settled()
                    && self.mb_gr_ramp.is_settled()
                    && self.lim_ramp.is_settled();
                if all_settled {
                    let tape_mix = self.tape_ramp.value();
                    let eq_mix = self.eq_ramp.value();
                    let bus_mix = self.bus_comp_ramp.value();
                    let mb_mix = self.mb_gr_ramp.value();
                    let lim_mix = self.lim_ramp.value();
                    for i in offset..end {
                        let raw_l = ftz(in_l[i] as f64);
                        let raw_r = ftz(in_r[i] as f64);
                        let (l, r) = self.active_front.process_sample(
                            raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                            &ctx, &mut worst_band_gr, &mut worst_bus_gr_db,
                        );
                        let (yl, yr) = self.process_limiter_sample(
                            l, r, lim_mix, &ctx, &mut min_lim_gain, &mut out_tp,
                        );
                        out_l[i] = yl;
                        out_r[i] = yr;
                    }
                } else {
                    for i in offset..end {
                        let raw_l = ftz(in_l[i] as f64);
                        let raw_r = ftz(in_r[i] as f64);
                        let tape_mix = self.tape_ramp.next();
                        let eq_mix = self.eq_ramp.next();
                        let bus_mix = self.bus_comp_ramp.next();
                        let mb_mix = self.mb_gr_ramp.next();
                        let lim_mix = self.lim_ramp.next();
                        let (l, r) = self.active_front.process_sample(
                            raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                            &ctx, &mut worst_band_gr, &mut worst_bus_gr_db,
                        );
                        let (yl, yr) = self.process_limiter_sample(
                            l, r, lim_mix, &ctx, &mut min_lim_gain, &mut out_tp,
                        );
                        out_l[i] = yl;
                        out_r[i] = yr;
                    }
                }
            } else {
                for i in offset..end {
                    let raw_l = ftz(in_l[i] as f64);
                    let raw_r = ftz(in_r[i] as f64);
                    let tape_mix = self.tape_ramp.next();
                    let eq_mix = self.eq_ramp.next();
                    let bus_mix = self.bus_comp_ramp.next();
                    let mb_mix = self.mb_gr_ramp.next();
                    let lim_mix = self.lim_ramp.next();

                    let (l, r) = if !self.xfading {
                        self.active_front.process_sample(
                            raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                            &ctx, &mut worst_band_gr, &mut worst_bus_gr_db,
                        )
                    } else {
                        let mut dummy_gr = [0.0_f64; 4];
                        let mut dummy_bus_gr = 0.0_f64;
                        let (old_l, old_r) = self.active_front.process_sample(
                            raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                            &ctx, &mut dummy_gr, &mut dummy_bus_gr,
                        );
                        let (new_l, new_r) = self.shadow_front.process_sample(
                            raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                            &ctx, &mut worst_band_gr, &mut worst_bus_gr_db,
                        );
                        // Raised-cosine complementary crossfade (w_old + w_new == 1.0, zero +3 dB surge)
                        let t = (self.xfade_pos as f64 / self.xfade_len as f64).clamp(0.0, 1.0);
                        let w_new = 0.5 * (1.0 - (PI * t).cos());
                        let w_old = 1.0 - w_new;

                        self.xfade_pos += 1;
                        if self.xfade_pos >= self.xfade_len {
                            std::mem::swap(&mut self.active_front, &mut self.shadow_front);
                            self.xfading = false;
                            self.xfade_pos = 0;
                            if let Some(next_order) = self.pending_order.take() {
                                if next_order != self.active_front.order {
                                    self.start_shadow_xfade(next_order);
                                }
                            }
                        }
                        (old_l * w_old + new_l * w_new, old_r * w_old + new_r * w_new)
                    };

                    let (yl, yr) = self.process_limiter_sample(
                        l, r, lim_mix, &ctx, &mut min_lim_gain, &mut out_tp,
                    );
                    out_l[i] = yl;
                    out_r[i] = yr;
                }
            }
            self.active_front.flush_denormals();
            if self.xfading {
                self.shadow_front.flush_denormals();
            }
            for k in 0..4 {
                self.tp_hist_l[k] = ftz(self.tp_hist_l[k]);
                self.tp_hist_r[k] = ftz(self.tp_hist_r[k]);
                self.out_tp_hist_l[k] = ftz(self.out_tp_hist_l[k]);
                self.out_tp_hist_r[k] = ftz(self.out_tp_hist_r[k]);
            }
            offset = end;
        }

        let worst_lim_gr_db = if min_lim_gain < 0.999999 {
            lin_to_db(min_lim_gain).min(0.0)
        } else {
            0.0
        };
        self.meters[0] = worst_band_gr[0] as f32;
        self.meters[1] = worst_band_gr[1] as f32;
        self.meters[2] = worst_band_gr[3] as f32;
        self.meters[3] = worst_lim_gr_db as f32;
        self.meters[4] = if out_tp > 1e-12 { lin_to_db(out_tp) as f32 } else { -96.0 };
        self.meters[5] = worst_bus_gr_db as f32;
        self.meters[6] = worst_band_gr[2] as f32;
    }
}
