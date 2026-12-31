use std::f64::consts::PI;

use crate::contract::{
    strip_idx, STEM_POLISH_CURVES, STEM_TYPE_COUNT, STRIP_PARAM_COUNT, STRIP_PARAM_DEFAULTS,
    STRIP_PARAM_MAXS, STRIP_PARAM_MINS,
};
use crate::filters::{
    configure_eq_band, configure_hpf_bank, configure_lpf_bank, db_to_lin, eq_sat_sample_2x,
    fast_tanh, ftz, ftz_f32, lin_to_db, AutoMakeupCoeffs, AutoMakeupStage, Biquad64,
    EqSatBlockCtx, LinearRamp, SQRT_2_INV,
};

const DEFAULT_ORDER: [u8; 4] = [0, 1, 2, 3]; // polish, eq, gate, comp

#[inline]
fn soft_asymm_exciter_2x(
    x: f64,
    drive: f64,
    bias: f64,
    tanh_bias: f64,
    inv_norm: f64,
    prev: &mut f64,
) -> f64 {
    let mid = 0.5 * (*prev + x);
    *prev = x;
    let y0 = (fast_tanh(mid * drive + bias) - tanh_bias) * inv_norm;
    let y1 = (fast_tanh(x * drive + bias) - tanh_bias) * inv_norm;
    0.5 * (y0 + y1)
}

#[inline]
fn compute_comp_gain_db(level_db: f64, thresh_db: f64, ratio: f64, knee_db: f64) -> f64 {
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

#[derive(Copy, Clone)]
struct StripFrameCtx {
    curve_exc_drive: f64,
    curve_exc_bias: f64,
    curve_exc_tanh_bias: f64,
    curve_exc_inv_norm: f64,
    curve_exc_wet: f64,
    pol_dc_r: f64,
    pol_amt: f64,
    pol_body: f64,
    pol_body_drive: f64,
    pol_body_inv_norm: f64,
    pol_punch: f64,
    pol_deharsh: f64,
    pol_tr_fast_att: f64,
    pol_tr_fast_rel: f64,
    pol_tr_slow_att: f64,
    pol_tr_slow_rel: f64,
    pol_tr_smooth: f64,
    pol_dh_att: f64,
    pol_dh_rel: f64,
    pol_dh_ref_att: f64,
    pol_dh_ref_rel: f64,
    pol_dh_duck_smooth: f64,
    pol_auto_makeup: bool,
    eq_auto_makeup: bool,
    comp_auto_makeup: bool,
    am_coeffs: AutoMakeupCoeffs,
    gate_open_sq: f64,
    gate_close_sq: f64,
    gate_floor_lin: f64,
    gate_att_coeff: f64,
    gate_rel_coeff: f64,
    gate_hold_samples: usize,
    gate_rms_coeff: f64,
    comp_th: f64,
    comp_ratio: f64,
    comp_knee: f64,
    comp_knee_lo_db: f64,
    comp_att_coeff: f64,
    comp_rel_coeff: f64,
    comp_makeup_lin: f64,
    comp_clamp: bool,
    clamp_lin: f64,
    eq_sat: EqSatBlockCtx,
}

impl StripFrameCtx {
    fn from_params(sr: f64, params: &[f64; STRIP_PARAM_COUNT], stem_index: usize) -> Self {
        let curve = STEM_POLISH_CURVES[stem_index];
        let pol_amt = params[strip_idx::POLISH_AMOUNT].clamp(0.0, 1.0);
        let pol_body = params[strip_idx::POLISH_BODY].clamp(0.0, 1.0);
        let pol_punch = params[strip_idx::POLISH_PUNCH].clamp(-1.0, 1.0);
        let pol_deharsh = params[strip_idx::POLISH_DEHARSH].clamp(0.0, 1.0);
        let pol_body_drive = 1.0 + 2.5 * pol_body;
        let pol_body_inv_norm = 1.0 / fast_tanh(pol_body_drive).max(1e-6);
        let exc_drive = 1.0 + (curve.exciter_drive_max.clamp(1.0, 6.0) - 1.0) * pol_amt;
        let exc_bias = 0.16 * pol_amt;
        let exc_tanh_bias = fast_tanh(exc_bias);
        let exc_inv_norm = 1.0 / (fast_tanh(exc_drive + exc_bias) - exc_tanh_bias).max(1e-6);
        let pol_dc_r = (1.0 - (2.0 * PI * 10.0 / sr)).clamp(0.95, 0.9999);
        let gate_open_th = params[strip_idx::GATE_THRESHOLD_DB];
        let comp_th = params[strip_idx::COMP_THRESHOLD_DB];
        let comp_knee = params[strip_idx::COMP_KNEE_DB];
        let pol_dh_att = (-1.0 / (sr * 0.005).max(1.0)).exp();

        Self {
            curve_exc_drive: exc_drive,
            curve_exc_bias: exc_bias,
            curve_exc_tanh_bias: exc_tanh_bias,
            curve_exc_inv_norm: exc_inv_norm,
            curve_exc_wet: curve.exciter_wet_max * pol_amt,
            pol_dc_r,
            pol_amt,
            pol_body,
            pol_body_drive,
            pol_body_inv_norm,
            pol_punch,
            pol_deharsh,
            pol_tr_fast_att: (-1.0 / (sr * 0.0015).max(1.0)).exp(),
            pol_tr_fast_rel: (-1.0 / (sr * 0.035).max(1.0)).exp(),
            pol_tr_slow_att: (-1.0 / (sr * 0.025).max(1.0)).exp(),
            pol_tr_slow_rel: (-1.0 / (sr * 0.120).max(1.0)).exp(),
            pol_tr_smooth: (-1.0 / (sr * 0.002).max(1.0)).exp(),
            pol_dh_att,
            pol_dh_rel: (-1.0 / (sr * 0.055).max(1.0)).exp(),
            pol_dh_ref_att: pol_dh_att,
            pol_dh_ref_rel: (-1.0 / (sr * 0.080).max(1.0)).exp(),
            pol_dh_duck_smooth: (-1.0 / (sr * 0.004).max(1.0)).exp(),
            pol_auto_makeup: params[strip_idx::POLISH_AUTO_MAKEUP] > 0.5,
            eq_auto_makeup: params[strip_idx::EQ_AUTO_MAKEUP] > 0.5,
            comp_auto_makeup: params[strip_idx::COMP_AUTO_MAKEUP] > 0.5,
            am_coeffs: AutoMakeupCoeffs::new(sr),
            gate_open_sq: db_to_lin(gate_open_th).powi(2),
            gate_close_sq: db_to_lin(gate_open_th - 2.0).powi(2),
            gate_floor_lin: db_to_lin(params[strip_idx::GATE_RANGE_DB].min(0.0)),
            gate_att_coeff: (-1.0 / (sr * params[strip_idx::GATE_ATTACK_MS] * 0.001).max(1.0)).exp(),
            gate_rel_coeff: (-1.0 / (sr * params[strip_idx::GATE_RELEASE_MS] * 0.001).max(1.0)).exp(),
            gate_hold_samples: (sr * params[strip_idx::GATE_HOLD_MS] * 0.001).round() as usize,
            gate_rms_coeff: (-1.0 / (sr * 0.005)).exp(),
            comp_th,
            comp_ratio: params[strip_idx::COMP_RATIO],
            comp_knee,
            comp_knee_lo_db: comp_th - comp_knee.max(0.0) * 0.5,
            comp_att_coeff: (-1.0 / (sr * params[strip_idx::COMP_ATTACK_MS] * 0.001).max(1.0)).exp(),
            comp_rel_coeff: (-1.0 / (sr * params[strip_idx::COMP_RELEASE_MS] * 0.001).max(1.0)).exp(),
            comp_makeup_lin: db_to_lin(params[strip_idx::COMP_MAKEUP_DB]),
            comp_clamp: params[strip_idx::COMP_PEAK_CLAMP] > 0.5,
            clamp_lin: db_to_lin(-0.3),
            eq_sat: EqSatBlockCtx::new(
                sr,
                params[strip_idx::EQ_SAT_DRIVE],
                params[strip_idx::EQ_SAT_MODE] > 0.5,
            ),
        }
    }
}

#[derive(Clone)]
struct StripChainState {
    order: [u8; 4],

    // Polimento filters
    pol_hpf_l: Biquad64,
    pol_hpf_r: Biquad64,
    pol_low_l: Biquad64,
    pol_low_r: Biquad64,
    pol_body_lpf_l: Biquad64,
    pol_body_lpf_r: Biquad64,
    pol_shelf_l: Biquad64,
    pol_shelf_r: Biquad64,
    pol_exc_hpf_l: Biquad64,
    pol_exc_hpf_r: Biquad64,
    pol_dh_bpf_l: Biquad64,
    pol_dh_bpf_r: Biquad64,
    pol_punch_sc_hpf_l: Biquad64,
    pol_punch_sc_hpf_r: Biquad64,
    pol_exc_prev_l: f64,
    pol_exc_prev_r: f64,
    pol_dc_x_l: f64,
    pol_dc_x_r: f64,
    pol_dc_y_l: f64,
    pol_dc_y_r: f64,
    pol_tr_fast: f64,
    pol_tr_slow: f64,
    pol_tr_gain: f64,
    pol_dh_env: f64,
    pol_dh_ref: f64,
    pol_dh_duck: f64,
    pol_auto_makeup: AutoMakeupStage,

    // Pre-EQ Tube/Transistor saturation state
    eq_sat_prev_l: f64,
    eq_sat_prev_r: f64,
    eq_dc_x_l: f64,
    eq_dc_x_r: f64,
    eq_dc_y_l: f64,
    eq_dc_y_r: f64,

    // EQ filters: 4-stage HPF + 4-stage LPF + 4 parametric bands
    eq_hpf_l: [Biquad64; 4],
    eq_hpf_r: [Biquad64; 4],
    eq_lpf_l: [Biquad64; 4],
    eq_lpf_r: [Biquad64; 4],
    eq_b_l: [Biquad64; 4],
    eq_b_r: [Biquad64; 4],
    eq_auto_makeup: AutoMakeupStage,

    // Gate state (stereo-linked RMS with 2.0 dB hysteresis)
    gate_rms_sq: f64,
    gate_open_state: bool,
    gate_hold_counter: usize,
    gate_gain: f64,

    // Compressor state (zero-lookahead feed-forward stereo-linked)
    comp_env_db: f64,
    comp_gr_db: f64,
    cached_comp_gr_db: f64,
    cached_comp_gain_lin: f64,
    comp_auto_makeup: AutoMakeupStage,
}

impl StripChainState {
    fn new(order: [u8; 4]) -> Self {
        Self {
            order,
            pol_hpf_l: Biquad64::identity(),
            pol_hpf_r: Biquad64::identity(),
            pol_low_l: Biquad64::identity(),
            pol_low_r: Biquad64::identity(),
            pol_body_lpf_l: Biquad64::identity(),
            pol_body_lpf_r: Biquad64::identity(),
            pol_shelf_l: Biquad64::identity(),
            pol_shelf_r: Biquad64::identity(),
            pol_exc_hpf_l: Biquad64::identity(),
            pol_exc_hpf_r: Biquad64::identity(),
            pol_dh_bpf_l: Biquad64::identity(),
            pol_dh_bpf_r: Biquad64::identity(),
            pol_punch_sc_hpf_l: Biquad64::identity(),
            pol_punch_sc_hpf_r: Biquad64::identity(),
            pol_exc_prev_l: 0.0,
            pol_exc_prev_r: 0.0,
            pol_dc_x_l: 0.0,
            pol_dc_x_r: 0.0,
            pol_dc_y_l: 0.0,
            pol_dc_y_r: 0.0,
            pol_tr_fast: 0.0,
            pol_tr_slow: 0.0,
            pol_tr_gain: 1.0,
            pol_dh_env: 0.0,
            pol_dh_ref: 0.0,
            pol_dh_duck: 0.0,
            pol_auto_makeup: AutoMakeupStage::new(),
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
            gate_rms_sq: 0.0,
            gate_open_state: true,
            gate_hold_counter: 0,
            gate_gain: 1.0,
            comp_env_db: -96.0,
            comp_gr_db: 0.0,
            cached_comp_gr_db: f64::NAN,
            cached_comp_gain_lin: 1.0,
            comp_auto_makeup: AutoMakeupStage::new(),
        }
    }

    fn reset_signal_state(&mut self) {
        self.pol_hpf_l.reset();
        self.pol_hpf_r.reset();
        self.pol_low_l.reset();
        self.pol_low_r.reset();
        self.pol_body_lpf_l.reset();
        self.pol_body_lpf_r.reset();
        self.pol_shelf_l.reset();
        self.pol_shelf_r.reset();
        self.pol_exc_hpf_l.reset();
        self.pol_exc_hpf_r.reset();
        self.pol_dh_bpf_l.reset();
        self.pol_dh_bpf_r.reset();
        self.pol_punch_sc_hpf_l.reset();
        self.pol_punch_sc_hpf_r.reset();
        self.pol_exc_prev_l = 0.0;
        self.pol_exc_prev_r = 0.0;
        self.pol_dc_x_l = 0.0;
        self.pol_dc_x_r = 0.0;
        self.pol_dc_y_l = 0.0;
        self.pol_dc_y_r = 0.0;
        self.pol_tr_fast = 0.0;
        self.pol_tr_slow = 0.0;
        self.pol_tr_gain = 1.0;
        self.pol_dh_env = 0.0;
        self.pol_dh_ref = 0.0;
        self.pol_dh_duck = 0.0;
        self.pol_auto_makeup.reset();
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
        self.gate_rms_sq = 0.0;
        self.gate_open_state = true;
        self.gate_hold_counter = 0;
        self.gate_gain = 1.0;
        self.comp_env_db = -96.0;
        self.comp_gr_db = 0.0;
        self.cached_comp_gr_db = f64::NAN;
        self.cached_comp_gain_lin = 1.0;
        self.comp_auto_makeup.reset();
    }

    fn reset_auto_makeups(&mut self) {
        self.pol_auto_makeup.reset();
        self.eq_auto_makeup.reset();
        self.comp_auto_makeup.reset();
    }

    fn warm_copy_dynamics_from(&mut self, src: &StripChainState) {
        self.pol_auto_makeup = src.pol_auto_makeup;
        self.eq_auto_makeup = src.eq_auto_makeup;
        self.comp_auto_makeup = src.comp_auto_makeup;
        self.gate_rms_sq = src.gate_rms_sq;
        self.gate_open_state = src.gate_open_state;
        self.gate_hold_counter = src.gate_hold_counter;
        self.gate_gain = src.gate_gain;
        self.comp_env_db = src.comp_env_db;
        self.comp_gr_db = src.comp_gr_db;
        self.cached_comp_gr_db = src.cached_comp_gr_db;
        self.cached_comp_gain_lin = src.cached_comp_gain_lin;
        self.pol_tr_fast = src.pol_tr_fast;
        self.pol_tr_slow = src.pol_tr_slow;
        self.pol_tr_gain = src.pol_tr_gain;
        self.pol_dh_env = src.pol_dh_env;
        self.pol_dh_ref = src.pol_dh_ref;
        self.pol_dh_duck = src.pol_dh_duck;
    }

    fn sync_coeffs(&mut self, sr: f64, params: &[f64; STRIP_PARAM_COUNT], stem_index: usize) {
        let curve = STEM_POLISH_CURVES[stem_index];
        let amount = params[strip_idx::POLISH_AMOUNT].clamp(0.0, 1.0);
        let body = params[strip_idx::POLISH_BODY].clamp(0.0, 1.0);
        let punch = params[strip_idx::POLISH_PUNCH].clamp(-1.0, 1.0);
        let deharsh = params[strip_idx::POLISH_DEHARSH].clamp(0.0, 1.0);
        let raw_tune = params[strip_idx::POLISH_TUNE_HZ];

        let amt_eff = amount.max(body * 0.6);
        if amt_eff > 1e-4 {
            let hpf_hz = 20.0 + (curve.hpf_hz - 20.0) * amt_eff.sqrt();
            self.pol_hpf_l.set_hpf(sr, hpf_hz, SQRT_2_INV);
            self.pol_hpf_r.set_hpf(sr, hpf_hz, SQRT_2_INV);
        } else {
            self.pol_hpf_l.set_identity();
            self.pol_hpf_r.set_identity();
        }

        // Body (decoupled Big Bottom low contour + warm sub-harmonic LPF)
        if body > 1e-4 {
            let body_hz = match stem_index {
                0 | 1 => 95.0,  // drums, bass
                6 => 105.0,     // music
                _ => 125.0,     // guitar, piano, vocals, other
            };
            self.pol_low_l.set_low_shelf(sr, body_hz, 6.0 * body);
            self.pol_low_r.set_low_shelf(sr, body_hz, 6.0 * body);
            self.pol_body_lpf_l.set_lpf_1st(sr, 160.0);
            self.pol_body_lpf_r.set_lpf_1st(sr, 160.0);
        } else {
            self.pol_low_l.set_identity();
            self.pol_low_r.set_identity();
            self.pol_body_lpf_l.set_identity();
            self.pol_body_lpf_r.set_identity();
        }

        if amount > 1e-4 {
            let max_tune = (sr * 0.45).min(8000.0).max(1000.0);
            let tune_hz = if raw_tune <= 1.0 {
                curve.presence_hz.clamp(1000.0, max_tune)
            } else {
                raw_tune.clamp(1000.0, max_tune)
            };
            let pres_db = curve.presence_db_max * amount;
            self.pol_shelf_l.set_high_shelf(sr, tune_hz, pres_db);
            self.pol_shelf_r.set_high_shelf(sr, tune_hz, pres_db);
            // Continuous exc_hpf_hz matching Auto cleanly at curve.presence_hz with zero discontinuity
            let auto_exc_hpf = if stem_index == 1 { 800.0 } else { 1200.0 };
            let exc_ratio = auto_exc_hpf / curve.presence_hz.max(1.0);
            let exc_hpf_hz = (tune_hz * exc_ratio).clamp(450.0, (sr * 0.45).min(3600.0));
            self.pol_exc_hpf_l.set_hpf(sr, exc_hpf_hz, SQRT_2_INV);
            self.pol_exc_hpf_r.set_hpf(sr, exc_hpf_hz, SQRT_2_INV);
        } else {
            self.pol_shelf_l.set_identity();
            self.pol_shelf_r.set_identity();
            self.pol_exc_hpf_l.set_identity();
            self.pol_exc_hpf_r.set_identity();
            self.pol_exc_prev_l = 0.0;
            self.pol_exc_prev_r = 0.0;
            self.pol_dc_x_l = 0.0;
            self.pol_dc_x_r = 0.0;
            self.pol_dc_y_l = 0.0;
            self.pol_dc_y_r = 0.0;
        }

        // De-Harsh (constant 0 dB-peak BPF centered on harshness band per stem)
        if deharsh > 1e-4 {
            let harsh_hz = match stem_index {
                0 => 6500.0, // drums/cymbals
                1 => 3200.0, // bass clank
                _ => 5800.0, // guitar, piano, vocals, other, music
            };
            self.pol_dh_bpf_l.set_bandpass(sr, harsh_hz, 0.9);
            self.pol_dh_bpf_r.set_bandpass(sr, harsh_hz, 0.9);
        } else {
            self.pol_dh_bpf_l.set_identity();
            self.pol_dh_bpf_r.set_identity();
            self.pol_dh_env = 0.0;
            self.pol_dh_ref = 0.0;
            self.pol_dh_duck = 0.0;
        }

        // Punch sidechain HPF (~100 Hz) to reject bass half-cycle ripple/DC
        if punch.abs() > 1e-4 {
            self.pol_punch_sc_hpf_l.set_hpf(sr, 100.0, SQRT_2_INV);
            self.pol_punch_sc_hpf_r.set_hpf(sr, 100.0, SQRT_2_INV);
        } else {
            self.pol_punch_sc_hpf_l.set_identity();
            self.pol_punch_sc_hpf_r.set_identity();
            self.pol_tr_fast = 0.0;
            self.pol_tr_slow = 0.0;
            self.pol_tr_gain = 1.0;
        }

        if params[strip_idx::EQ_SAT_DRIVE].clamp(0.0, 1.0) <= 1e-4 {
            self.eq_sat_prev_l = 0.0;
            self.eq_sat_prev_r = 0.0;
            self.eq_dc_x_l = 0.0;
            self.eq_dc_x_r = 0.0;
            self.eq_dc_y_l = 0.0;
            self.eq_dc_y_r = 0.0;
        }

        let eq_hpf = params[strip_idx::EQ_HPF_HZ];
        let hpf_slope = params[strip_idx::EQ_HPF_SLOPE].round().clamp(0.0, 7.0) as u8;
        configure_hpf_bank(&mut self.eq_hpf_l, sr, eq_hpf, hpf_slope);
        configure_hpf_bank(&mut self.eq_hpf_r, sr, eq_hpf, hpf_slope);

        let eq_lpf = params[strip_idx::EQ_LPF_HZ];
        let lpf_slope = params[strip_idx::EQ_LPF_SLOPE].round().clamp(0.0, 7.0) as u8;
        configure_lpf_bank(&mut self.eq_lpf_l, sr, eq_lpf, lpf_slope);
        configure_lpf_bank(&mut self.eq_lpf_r, sr, eq_lpf, lpf_slope);

        let band_bases = [
            (strip_idx::EQ_B1_HZ, strip_idx::EQ_B1_TYPE),
            (strip_idx::EQ_B2_HZ, strip_idx::EQ_B2_TYPE),
            (strip_idx::EQ_B3_HZ, strip_idx::EQ_B3_TYPE),
            (strip_idx::EQ_B4_HZ, strip_idx::EQ_B4_TYPE),
        ];
        for (b, &(base, type_idx)) in band_bases.iter().enumerate() {
            let hz = params[base];
            let db = params[base + 1];
            let q = params[base + 2];
            let btype = params[type_idx].round().clamp(0.0, 3.0) as u8;
            configure_eq_band(&mut self.eq_b_l[b], sr, hz, db, q, btype);
            configure_eq_band(&mut self.eq_b_r[b], sr, hz, db, q, btype);
        }
    }

    fn flush_denormals(&mut self) {
        self.pol_hpf_l.flush_denormals();
        self.pol_hpf_r.flush_denormals();
        self.pol_low_l.flush_denormals();
        self.pol_low_r.flush_denormals();
        self.pol_body_lpf_l.flush_denormals();
        self.pol_body_lpf_r.flush_denormals();
        self.pol_shelf_l.flush_denormals();
        self.pol_shelf_r.flush_denormals();
        self.pol_exc_hpf_l.flush_denormals();
        self.pol_exc_hpf_r.flush_denormals();
        self.pol_dh_bpf_l.flush_denormals();
        self.pol_dh_bpf_r.flush_denormals();
        self.pol_punch_sc_hpf_l.flush_denormals();
        self.pol_punch_sc_hpf_r.flush_denormals();
        self.pol_exc_prev_l = ftz(self.pol_exc_prev_l);
        self.pol_exc_prev_r = ftz(self.pol_exc_prev_r);
        self.pol_tr_fast = ftz(self.pol_tr_fast);
        self.pol_tr_slow = ftz(self.pol_tr_slow);
        self.pol_tr_gain = if self.pol_tr_gain.is_finite() { self.pol_tr_gain } else { 1.0 };
        self.pol_dh_env = ftz(self.pol_dh_env);
        self.pol_dh_ref = ftz(self.pol_dh_ref);
        self.pol_dh_duck = ftz(self.pol_dh_duck);
        self.pol_dc_x_l = ftz(self.pol_dc_x_l);
        self.pol_dc_x_r = ftz(self.pol_dc_x_r);
        self.pol_dc_y_l = ftz(self.pol_dc_y_l);
        self.pol_dc_y_r = ftz(self.pol_dc_y_r);
        self.pol_auto_makeup.flush_denormals();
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
        self.gate_rms_sq = ftz(self.gate_rms_sq);
        self.gate_gain = ftz(self.gate_gain);
        self.comp_auto_makeup.flush_denormals();
    }

    #[inline(always)]
    fn stage_polish(&mut self, l: f64, r: f64, pol_mix: f64, ctx: &StripFrameCtx) -> (f64, f64) {
        let active = ctx.pol_amt > 1e-4
            || ctx.pol_body > 1e-4
            || ctx.pol_punch.abs() > 1e-4
            || ctx.pol_deharsh > 1e-4;
        if pol_mix <= 1e-6 || !active {
            self.pol_auto_makeup.reset();
            return (l, r);
        }
        // 1) Rumble HPF cleanup
        let mut pl = self.pol_hpf_l.process(l);
        let mut pr = self.pol_hpf_r.process(r);

        // 2) Body (decoupled Big Bottom low shelf + warm parallel sub-harmonic saturation)
        if ctx.pol_body > 1e-4 {
            pl = self.pol_low_l.process(pl);
            pr = self.pol_low_r.process(pr);
            let lo_l = self.pol_body_lpf_l.process(pl);
            let lo_r = self.pol_body_lpf_r.process(pr);
            let body_wet = 0.28 * ctx.pol_body;
            pl += fast_tanh(lo_l * ctx.pol_body_drive) * ctx.pol_body_inv_norm * body_wet;
            pr += fast_tanh(lo_r * ctx.pol_body_drive) * ctx.pol_body_inv_norm * body_wet;
        }

        // 3) Amount (Presence high shelf + high-band asymmetric 2x harmonic exciter)
        if ctx.pol_amt > 1e-4 {
            pl = self.pol_shelf_l.process(pl);
            pr = self.pol_shelf_r.process(pr);
            if ctx.curve_exc_wet > 1e-6 {
                let hi_l = self.pol_exc_hpf_l.process(pl);
                let hi_r = self.pol_exc_hpf_r.process(pr);
                let raw_el = soft_asymm_exciter_2x(
                    hi_l,
                    ctx.curve_exc_drive,
                    ctx.curve_exc_bias,
                    ctx.curve_exc_tanh_bias,
                    ctx.curve_exc_inv_norm,
                    &mut self.pol_exc_prev_l,
                );
                let raw_er = soft_asymm_exciter_2x(
                    hi_r,
                    ctx.curve_exc_drive,
                    ctx.curve_exc_bias,
                    ctx.curve_exc_tanh_bias,
                    ctx.curve_exc_inv_norm,
                    &mut self.pol_exc_prev_r,
                );
                let exc_l = raw_el - self.pol_dc_x_l + ctx.pol_dc_r * self.pol_dc_y_l;
                self.pol_dc_x_l = raw_el;
                self.pol_dc_y_l = exc_l;
                let exc_r = raw_er - self.pol_dc_x_r + ctx.pol_dc_r * self.pol_dc_y_r;
                self.pol_dc_x_r = raw_er;
                self.pol_dc_y_r = exc_r;
                pl += exc_l * ctx.curve_exc_wet;
                pr += exc_r * ctx.curve_exc_wet;
            }
        }

        // 4) De-Harsh (dynamic zero-phase parallel attenuation of harsh upper-mid energy)
        if ctx.pol_deharsh > 1e-4 {
            let h_l = self.pol_dh_bpf_l.process(pl);
            let h_r = self.pol_dh_bpf_r.process(pr);
            let h_pk = h_l.abs().max(h_r.abs());
            let f_pk = pl.abs().max(pr.abs());
            let dh_c = if h_pk > self.pol_dh_env { ctx.pol_dh_att } else { ctx.pol_dh_rel };
            let rf_c = if f_pk > self.pol_dh_ref { ctx.pol_dh_ref_att } else { ctx.pol_dh_ref_rel };
            self.pol_dh_env = dh_c * self.pol_dh_env + (1.0 - dh_c) * h_pk;
            self.pol_dh_ref = rf_c * self.pol_dh_ref + (1.0 - rf_c) * f_pk;
            let ratio = self.pol_dh_env / (self.pol_dh_ref + 0.008);
            let thresh = 0.35 - 0.25 * ctx.pol_deharsh;
            let raw_duck = ((ratio - thresh).max(0.0) * ctx.pol_deharsh * 2.2)
                .clamp(0.0, 0.85 * ctx.pol_deharsh);
            self.pol_dh_duck = ctx.pol_dh_duck_smooth * self.pol_dh_duck
                + (1.0 - ctx.pol_dh_duck_smooth) * raw_duck;
            pl -= h_l * self.pol_dh_duck;
            pr -= h_r * self.pol_dh_duck;
        }

        // 5) Punch (stereo-linked bipolar attack transient shaper with 100 Hz SC HPF & soft clip)
        if ctx.pol_punch.abs() > 1e-4 {
            let sc_l = self.pol_punch_sc_hpf_l.process(pl);
            let sc_r = self.pol_punch_sc_hpf_r.process(pr);
            let peak = sc_l.abs().max(sc_r.abs());
            let fc = if peak > self.pol_tr_fast { ctx.pol_tr_fast_att } else { ctx.pol_tr_fast_rel };
            let sc = if peak > self.pol_tr_slow { ctx.pol_tr_slow_att } else { ctx.pol_tr_slow_rel };
            self.pol_tr_fast = fc * self.pol_tr_fast + (1.0 - fc) * peak;
            self.pol_tr_slow = sc * self.pol_tr_slow + (1.0 - sc) * peak;
            let rel = ((self.pol_tr_fast - self.pol_tr_slow).max(0.0) / (self.pol_tr_slow + 0.015))
                .min(1.5);
            let target = if ctx.pol_punch > 0.0 {
                (1.0 + ctx.pol_punch * 1.45 * rel).min(3.162)
            } else {
                (1.0 / (1.0 + (-ctx.pol_punch) * 1.8 * rel)).max(0.25)
            };
            self.pol_tr_gain = ctx.pol_tr_smooth * self.pol_tr_gain + (1.0 - ctx.pol_tr_smooth) * target;
            pl *= self.pol_tr_gain;
            pr *= self.pol_tr_gain;
            let punch_pk = pl.abs().max(pr.abs());
            if punch_pk > 0.95 {
                let clipped_pk = 0.95 + 0.05 * fast_tanh((punch_pk - 0.95) * 20.0);
                let s = clipped_pk / punch_pk;
                pl *= s;
                pr *= s;
            }
        }

        let (al, ar) = self.pol_auto_makeup.process(
            l, r, pl, pr, ctx.pol_auto_makeup, ctx.am_coeffs,
        );
        (
            l * (1.0 - pol_mix) + al * pol_mix,
            r * (1.0 - pol_mix) + ar * pol_mix,
        )
    }

    #[inline(always)]
    fn stage_eq(&mut self, l: f64, r: f64, eq_mix: f64, ctx: &StripFrameCtx) -> (f64, f64) {
        if eq_mix <= 1e-6 {
            self.eq_auto_makeup.reset();
            return (l, r);
        }
        let (sat_l, sat_r) = if ctx.eq_sat.active {
            (
                eq_sat_sample_2x(
                    l, &ctx.eq_sat,
                    &mut self.eq_sat_prev_l, &mut self.eq_dc_x_l, &mut self.eq_dc_y_l,
                ),
                eq_sat_sample_2x(
                    r, &ctx.eq_sat,
                    &mut self.eq_sat_prev_r, &mut self.eq_dc_x_r, &mut self.eq_dc_y_r,
                ),
            )
        } else {
            (l, r)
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
        let (al, ar) = self.eq_auto_makeup.process(
            l, r, el, er, ctx.eq_auto_makeup, ctx.am_coeffs,
        );
        (
            l * (1.0 - eq_mix) + al * eq_mix,
            r * (1.0 - eq_mix) + ar * eq_mix,
        )
    }

    #[inline(always)]
    fn stage_gate(
        &mut self,
        mut l: f64,
        mut r: f64,
        gate_mix: f64,
        ctx: &StripFrameCtx,
        worst_gate_gain: &mut f64,
    ) -> (f64, f64) {
        let pwr = 0.5 * (l * l + r * r);
        self.gate_rms_sq = ftz(
            ctx.gate_rms_coeff * self.gate_rms_sq + (1.0 - ctx.gate_rms_coeff) * pwr,
        );
        if gate_mix > 1e-6 {
            if self.gate_open_state {
                if self.gate_rms_sq < ctx.gate_close_sq {
                    if self.gate_hold_counter >= ctx.gate_hold_samples {
                        self.gate_open_state = false;
                    } else {
                        self.gate_hold_counter += 1;
                    }
                } else {
                    self.gate_hold_counter = 0;
                }
            } else if self.gate_rms_sq >= ctx.gate_open_sq {
                self.gate_open_state = true;
                self.gate_hold_counter = 0;
            }
            let target_g = if self.gate_open_state {
                1.0
            } else {
                ctx.gate_floor_lin
            };
            let coeff = if target_g > self.gate_gain {
                ctx.gate_att_coeff
            } else {
                ctx.gate_rel_coeff
            };
            self.gate_gain = ftz(coeff * self.gate_gain + (1.0 - coeff) * target_g);
            let g_eff = 1.0 * (1.0 - gate_mix) + self.gate_gain * gate_mix;
            l *= g_eff;
            r *= g_eff;
            if g_eff < *worst_gate_gain {
                *worst_gate_gain = g_eff;
            }
        } else {
            self.gate_open_state = true;
            self.gate_hold_counter = 0;
            self.gate_gain = 1.0;
        }
        (l, r)
    }

    #[inline(always)]
    fn stage_comp(
        &mut self,
        l: f64,
        r: f64,
        comp_mix: f64,
        ctx: &StripFrameCtx,
        worst_comp_gr: &mut f64,
    ) -> (f64, f64) {
        if comp_mix <= 1e-6 {
            self.comp_gr_db = 0.0;
            self.comp_auto_makeup.reset();
            return (l, r);
        }
        let peak = l.abs().max(r.abs());
        let peak_db = if peak > 1e-12 { lin_to_db(peak) } else { -96.0 };
        let coeff = if peak_db > self.comp_env_db {
            ctx.comp_att_coeff
        } else {
            ctx.comp_rel_coeff
        };
        self.comp_env_db = ftz(coeff * self.comp_env_db + (1.0 - coeff) * peak_db);
        let gr_db = if self.comp_env_db <= ctx.comp_knee_lo_db {
            0.0
        } else {
            compute_comp_gain_db(
                self.comp_env_db,
                ctx.comp_th,
                ctx.comp_ratio,
                ctx.comp_knee,
            )
        };
        self.comp_gr_db = gr_db;
        let gr_only_lin = if gr_db == 0.0 {
            1.0
        } else if (gr_db - self.cached_comp_gr_db).abs() < 1e-3 {
            self.cached_comp_gain_lin
        } else {
            let g = db_to_lin(gr_db);
            self.cached_comp_gr_db = gr_db;
            self.cached_comp_gain_lin = g;
            g
        };
        let (mut cl, mut cr) = self.comp_auto_makeup.process(
            l, r, l * gr_only_lin, r * gr_only_lin,
            ctx.comp_auto_makeup, ctx.am_coeffs,
        );
        cl *= ctx.comp_makeup_lin;
        cr *= ctx.comp_makeup_lin;
        if ctx.comp_clamp {
            let post_peak = cl.abs().max(cr.abs());
            if post_peak > ctx.clamp_lin {
                let s = ctx.clamp_lin / post_peak;
                cl *= s;
                cr *= s;
            }
        }
        if gr_db < *worst_comp_gr {
            *worst_comp_gr = gr_db;
        }
        (
            l * (1.0 - comp_mix) + cl * comp_mix,
            r * (1.0 - comp_mix) + cr * comp_mix,
        )
    }

    #[inline]
    fn process_sample(
        &mut self,
        dry_l: f64,
        dry_r: f64,
        en_mix: f64,
        pol_mix: f64,
        eq_mix: f64,
        gate_mix: f64,
        comp_mix: f64,
        ctx: &StripFrameCtx,
        worst_gate_gain: &mut f64,
        worst_comp_gr: &mut f64,
    ) -> (f64, f64) {
        let (mut l, mut r) = (dry_l, dry_r);

        if self.order == DEFAULT_ORDER {
            (l, r) = self.stage_polish(l, r, pol_mix, ctx);
            (l, r) = self.stage_eq(l, r, eq_mix, ctx);
            (l, r) = self.stage_gate(l, r, gate_mix, ctx, worst_gate_gain);
            (l, r) = self.stage_comp(l, r, comp_mix, ctx, worst_comp_gr);
        } else {
            for slot in 0..4 {
                match self.order[slot] {
                    0 => {
                        (l, r) = self.stage_polish(l, r, pol_mix, ctx);
                    }
                    1 => {
                        (l, r) = self.stage_eq(l, r, eq_mix, ctx);
                    }
                    2 => {
                        (l, r) = self.stage_gate(l, r, gate_mix, ctx, worst_gate_gain);
                    }
                    3 => {
                        (l, r) = self.stage_comp(l, r, comp_mix, ctx, worst_comp_gr);
                    }
                    _ => {}
                }
            }
        }

        let y_l = dry_l * (1.0 - en_mix) + l * en_mix;
        let y_r = dry_r * (1.0 - en_mix) + r * en_mix;
        (y_l, y_r)
    }
}

pub struct ChannelStripCore {
    sr: f64,
    params: [f64; STRIP_PARAM_COUNT],

    enabled_ramp: LinearRamp,
    polish_ramp: LinearRamp,
    eq_ramp: LinearRamp,
    gate_ramp: LinearRamp,
    comp_ramp: LinearRamp,
    frame_ctx: StripFrameCtx,

    active_chain: Box<StripChainState>,
    shadow_chain: Box<StripChainState>,
    has_processed: bool,
    xfading: bool,
    xfade_pos: usize,
    xfade_len: usize,
    pending_order: Option<[u8; 4]>,

    // Meters: [gate_open, gate_gr_db, comp_gr_db, reverb_send_linear]
    meter_gate_open: f32,
    meter_gate_gr_db: f32,
    meter_comp_gr_db: f32,
    meter_reverb_send: f32,
}

impl ChannelStripCore {
    pub fn new(sample_rate: u32) -> Self {
        let sr = (sample_rate.max(8000)) as f64;
        let xfade_len = (sr * 0.012).round().max(16.0) as usize;
        let default_stem = (STRIP_PARAM_DEFAULTS[strip_idx::STEM_TYPE].round() as isize)
            .clamp(0, (STEM_TYPE_COUNT - 1) as isize) as usize;
        let frame_ctx = StripFrameCtx::from_params(sr, &STRIP_PARAM_DEFAULTS, default_stem);
        let mut s = Self {
            sr,
            params: STRIP_PARAM_DEFAULTS,
            enabled_ramp: LinearRamp::new(0.0),
            polish_ramp: LinearRamp::new(0.0),
            eq_ramp: LinearRamp::new(0.0),
            gate_ramp: LinearRamp::new(0.0),
            comp_ramp: LinearRamp::new(0.0),
            frame_ctx,
            active_chain: Box::new(StripChainState::new(DEFAULT_ORDER)),
            shadow_chain: Box::new(StripChainState::new(DEFAULT_ORDER)),
            has_processed: false,
            xfading: false,
            xfade_pos: 0,
            xfade_len,
            pending_order: None,
            meter_gate_open: 1.0,
            meter_gate_gr_db: 0.0,
            meter_comp_gr_db: 0.0,
            meter_reverb_send: 0.0,
        };
        s.update_coefficients();
        s
    }

    pub fn reset(&mut self) {
        self.active_chain.reset_signal_state();
        self.shadow_chain.reset_signal_state();
        self.has_processed = false;
        self.xfading = false;
        self.xfade_pos = 0;
        self.pending_order = None;
        self.meter_gate_open = 1.0;
        self.meter_gate_gr_db = 0.0;
        self.meter_comp_gr_db = 0.0;
    }

    fn stem_index(&self) -> usize {
        (self.params[strip_idx::STEM_TYPE].round() as isize).clamp(0, (STEM_TYPE_COUNT - 1) as isize)
            as usize
    }

    fn update_coefficients(&mut self) {
        let idx = self.stem_index();
        self.active_chain.sync_coeffs(self.sr, &self.params, idx);
        if self.xfading {
            self.shadow_chain.sync_coeffs(self.sr, &self.params, idx);
        }
        self.frame_ctx = StripFrameCtx::from_params(self.sr, &self.params, idx);

        let amount = self.params[strip_idx::POLISH_AMOUNT].clamp(0.0, 1.0);
        let body = self.params[strip_idx::POLISH_BODY].clamp(0.0, 1.0);
        let punch = self.params[strip_idx::POLISH_PUNCH].clamp(-1.0, 1.0);
        let deharsh = self.params[strip_idx::POLISH_DEHARSH].clamp(0.0, 1.0);
        let pol_audio_active =
            amount > 1e-4 || body > 1e-4 || punch.abs() > 1e-4 || deharsh > 1e-4;
        let enabled = self.params[strip_idx::ENABLED] > 0.5;
        let pol_on = enabled && self.params[strip_idx::POLISH_ENABLED] > 0.5 && pol_audio_active;
        let eq_on = enabled && self.params[strip_idx::EQ_ENABLED] > 0.5;
        let gate_on = enabled && self.params[strip_idx::GATE_ENABLED] > 0.5;
        let comp_on = enabled && self.params[strip_idx::COMP_ENABLED] > 0.5;

        let any_on = pol_on || eq_on || gate_on || comp_on;
        self.enabled_ramp.set_target(if any_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.polish_ramp.set_target(if pol_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.eq_ramp.set_target(if eq_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.gate_ramp.set_target(if gate_on { 1.0 } else { 0.0 }, self.sr, 10.0);
        self.comp_ramp.set_target(if comp_on { 1.0 } else { 0.0 }, self.sr, 10.0);

        let room_send = self.params[strip_idx::POLISH_REVERB_SEND_OVERRIDE].clamp(0.0, 0.5);
        self.meter_reverb_send = if enabled && self.params[strip_idx::POLISH_ENABLED] > 0.5 {
            ftz_f32(room_send as f32)
        } else {
            0.0
        };
    }

    fn parse_order(incoming: &[f64]) -> Option<[u8; 4]> {
        let slots = [
            incoming[strip_idx::ORDER_SLOT_0],
            incoming[strip_idx::ORDER_SLOT_1],
            incoming[strip_idx::ORDER_SLOT_2],
            incoming[strip_idx::ORDER_SLOT_3],
        ];
        let mut order = [0_u8; 4];
        let mut mask = 0_u8;
        for (i, &val) in slots.iter().enumerate() {
            let rounded = val.round();
            if (val - rounded).abs() > 1e-3 || rounded < 0.0 || rounded > 3.0 {
                return None;
            }
            let id = rounded as u8;
            let bit = 1_u8 << id;
            if (mask & bit) != 0 {
                return None;
            }
            mask |= bit;
            order[i] = id;
        }
        if mask == 0b1111 { Some(order) } else { None }
    }

    fn start_shadow_xfade(&mut self, target_order: [u8; 4]) {
        let idx = self.stem_index();
        self.shadow_chain.reset_signal_state();
        self.shadow_chain.warm_copy_dynamics_from(&self.active_chain);
        self.shadow_chain.order = target_order;
        self.shadow_chain.sync_coeffs(self.sr, &self.params, idx);
        self.xfade_pos = 0;
        self.xfading = true;
    }

    pub fn set_params(&mut self, incoming: &[f64]) -> i32 {
        if incoming.len() != STRIP_PARAM_COUNT {
            return -1;
        }
        for i in 0..STRIP_PARAM_COUNT {
            if !incoming[i].is_finite() {
                return -2;
            }
        }
        let incoming_order = match Self::parse_order(incoming) {
            Some(o) => o,
            None => return -4,
        };
        for i in 0..STRIP_PARAM_COUNT {
            self.params[i] = incoming[i].clamp(STRIP_PARAM_MINS[i], STRIP_PARAM_MAXS[i]);
        }

        let current_target = if self.xfading {
            self.pending_order.unwrap_or(self.shadow_chain.order)
        } else {
            self.active_chain.order
        };

        if incoming_order != current_target {
            if !self.has_processed || self.enabled_ramp.is_settled_at(0.0) {
                self.active_chain.order = incoming_order;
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
        if out.len() < 4 {
            return -1;
        }
        out[0] = self.meter_gate_open;
        out[1] = self.meter_gate_gr_db;
        out[2] = self.meter_comp_gr_db;
        out[3] = self.meter_reverb_send;
        0
    }

    pub fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let frames = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        if frames == 0 {
            return;
        }
        self.has_processed = true;

        if self.enabled_ramp.is_settled_at(0.0) && !self.xfading {
            self.active_chain.reset_auto_makeups();
            for i in 0..frames {
                out_l[i] = ftz_f32(in_l[i]);
                out_r[i] = ftz_f32(in_r[i]);
            }
            self.meter_gate_open = 1.0;
            self.meter_gate_gr_db = 0.0;
            self.meter_comp_gr_db = 0.0;
            return;
        }

        let ctx = self.frame_ctx;
        let mut worst_gate_gain = 1.0_f64;
        let mut worst_comp_gr = 0.0_f64;

        let mut offset = 0_usize;
        while offset < frames {
            let end = (offset + 256).min(frames);
            if !self.xfading {
                let all_settled = self.enabled_ramp.is_settled()
                    && self.polish_ramp.is_settled()
                    && self.eq_ramp.is_settled()
                    && self.gate_ramp.is_settled()
                    && self.comp_ramp.is_settled();
                if all_settled {
                    let en_mix = self.enabled_ramp.value();
                    let pol_mix = self.polish_ramp.value();
                    let eq_mix = self.eq_ramp.value();
                    let gate_mix = self.gate_ramp.value();
                    let comp_mix = self.comp_ramp.value();
                    for i in offset..end {
                        let dry_l = ftz(in_l[i] as f64);
                        let dry_r = ftz(in_r[i] as f64);
                        let (y_l, y_r) = self.active_chain.process_sample(
                            dry_l, dry_r, en_mix, pol_mix, eq_mix, gate_mix, comp_mix,
                            &ctx, &mut worst_gate_gain, &mut worst_comp_gr,
                        );
                        out_l[i] = ftz_f32(y_l as f32);
                        out_r[i] = ftz_f32(y_r as f32);
                    }
                } else {
                    for i in offset..end {
                        let dry_l = ftz(in_l[i] as f64);
                        let dry_r = ftz(in_r[i] as f64);
                        let en_mix = self.enabled_ramp.next();
                        let pol_mix = self.polish_ramp.next();
                        let eq_mix = self.eq_ramp.next();
                        let gate_mix = self.gate_ramp.next();
                        let comp_mix = self.comp_ramp.next();
                        let (y_l, y_r) = self.active_chain.process_sample(
                            dry_l, dry_r, en_mix, pol_mix, eq_mix, gate_mix, comp_mix,
                            &ctx, &mut worst_gate_gain, &mut worst_comp_gr,
                        );
                        out_l[i] = ftz_f32(y_l as f32);
                        out_r[i] = ftz_f32(y_r as f32);
                    }
                }
            } else {
                for i in offset..end {
                    let dry_l = ftz(in_l[i] as f64);
                    let dry_r = ftz(in_r[i] as f64);
                    let en_mix = self.enabled_ramp.next();
                    let pol_mix = self.polish_ramp.next();
                    let eq_mix = self.eq_ramp.next();
                    let gate_mix = self.gate_ramp.next();
                    let comp_mix = self.comp_ramp.next();

                    if !self.xfading {
                        let (y_l, y_r) = self.active_chain.process_sample(
                            dry_l, dry_r, en_mix, pol_mix, eq_mix, gate_mix, comp_mix,
                            &ctx, &mut worst_gate_gain, &mut worst_comp_gr,
                        );
                        out_l[i] = ftz_f32(y_l as f32);
                        out_r[i] = ftz_f32(y_r as f32);
                    } else {
                        let mut g_dummy = 1.0_f64;
                        let mut c_dummy = 0.0_f64;
                        let (old_l, old_r) = self.active_chain.process_sample(
                            dry_l, dry_r, en_mix, pol_mix, eq_mix, gate_mix, comp_mix,
                            &ctx, &mut g_dummy, &mut c_dummy,
                        );
                        let (new_l, new_r) = self.shadow_chain.process_sample(
                            dry_l, dry_r, en_mix, pol_mix, eq_mix, gate_mix, comp_mix,
                            &ctx, &mut worst_gate_gain, &mut worst_comp_gr,
                        );
                        // Raised-cosine complementary crossfade (w_old + w_new == 1.0, zero +3 dB surge)
                        let t = (self.xfade_pos as f64 / self.xfade_len as f64).clamp(0.0, 1.0);
                        let w_new = 0.5 * (1.0 - (PI * t).cos());
                        let w_old = 1.0 - w_new;
                        out_l[i] = ftz_f32((old_l * w_old + new_l * w_new) as f32);
                        out_r[i] = ftz_f32((old_r * w_old + new_r * w_new) as f32);

                        self.xfade_pos += 1;
                        if self.xfade_pos >= self.xfade_len {
                            std::mem::swap(&mut self.active_chain, &mut self.shadow_chain);
                            self.xfading = false;
                            self.xfade_pos = 0;
                            if let Some(next_order) = self.pending_order.take() {
                                if next_order != self.active_chain.order {
                                    self.start_shadow_xfade(next_order);
                                }
                            }
                        }
                    }
                }
            }
            self.active_chain.flush_denormals();
            if self.xfading {
                self.shadow_chain.flush_denormals();
            }
            offset = end;
        }

        self.meter_gate_open = if self.active_chain.gate_open_state { 1.0 } else { 0.0 };
        self.meter_gate_gr_db = if worst_gate_gain < 0.999999 {
            lin_to_db(worst_gate_gain).min(0.0) as f32
        } else {
            0.0
        };
        self.meter_comp_gr_db = worst_comp_gr as f32;
    }
}
