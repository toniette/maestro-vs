use std::f64::consts::{FRAC_PI_2, PI};

use crate::contract::{
    master_idx, MASTER_PARAM_COUNT, MASTER_PARAM_DEFAULTS, MASTER_PARAM_MAXS, MASTER_PARAM_MINS,
};
use crate::filters::{
    configure_eq_band, configure_hpf_pair, configure_lpf_pair, db_to_lin, eq_sat_sample_2x,
    fast_tanh, ftz, ftz_f32, lin_to_db, AutoMakeupCoeffs, AutoMakeupStage, Biquad64,
    EqSatBlockCtx, LinearRamp, Lr4Crossover3Band, SQRT_2_INV,
};

const DEFAULT_MASTER_ORDER: [u8; 4] = [0, 1, 2, 3]; // tape, eq, buscomp, multiband

#[inline(always)]
fn soft_tape_sat_2x(x: f64, k_drive: f64, bias: f64, tanh_bias: f64, inv_norm: f64, prev: &mut f64) -> f64 {
    let mid = 0.5 * (*prev + x);
    *prev = x;
    let y0 = (fast_tanh(mid * k_drive + bias) - tanh_bias) * inv_norm;
    let y1 = (fast_tanh(x * k_drive + bias) - tanh_bias) * inv_norm;
    0.5 * (y0 + y1)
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

#[inline]
fn catmull_rom(y0: f64, y1: f64, y2: f64, y3: f64, t: f64) -> f64 {
    let t2 = t * t;
    let t3 = t2 * t;
    0.5 * ((2.0 * y1)
        + (-y0 + y2) * t
        + (2.0 * y0 - 5.0 * y1 + 4.0 * y2 - y3) * t2
        + (-y0 + 3.0 * y1 - 3.0 * y2 + y3) * t3)
}

#[derive(Copy, Clone, Debug)]
struct BandLimiterState {
    env_db: f64,
    gr_db: f64,
}

impl Default for BandLimiterState {
    fn default() -> Self {
        Self {
            env_db: -96.0,
            gr_db: 0.0,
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

    // Master EQ: 2-stage HPF + 2-stage LPF + 4 parametric bands
    eq_hpf_l: [Biquad64; 2],
    eq_hpf_r: [Biquad64; 2],
    eq_lpf_l: [Biquad64; 2],
    eq_lpf_r: [Biquad64; 2],
    eq_b_l: [Biquad64; 4],
    eq_b_r: [Biquad64; 4],
    eq_auto_makeup: AutoMakeupStage,

    // Mix Bus Compressor (SSL G-Series stereo glue)
    bus_sc_hpf_l: Biquad64,
    bus_sc_hpf_r: Biquad64,
    bus_env_db: f64,
    bus_gr_db: f64,
    bus_auto_makeup: AutoMakeupStage,

    // LR4 3-band crossover (kept running always to eliminate phase-cancellation bypass notch)
    xover_l: Lr4Crossover3Band,
    xover_r: Lr4Crossover3Band,
    band_states: [BandLimiterState; 3],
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
            eq_hpf_l: [Biquad64::identity(); 2],
            eq_hpf_r: [Biquad64::identity(); 2],
            eq_lpf_l: [Biquad64::identity(); 2],
            eq_lpf_r: [Biquad64::identity(); 2],
            eq_b_l: [Biquad64::identity(); 4],
            eq_b_r: [Biquad64::identity(); 4],
            eq_auto_makeup: AutoMakeupStage::new(),
            bus_sc_hpf_l: Biquad64::identity(),
            bus_sc_hpf_r: Biquad64::identity(),
            bus_env_db: -96.0,
            bus_gr_db: 0.0,
            bus_auto_makeup: AutoMakeupStage::new(),
            xover_l: Lr4Crossover3Band::new(sr, 200.0, 2500.0),
            xover_r: Lr4Crossover3Band::new(sr, 200.0, 2500.0),
            band_states: [BandLimiterState::default(); 3],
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
        for s in 0..2 {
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
        self.bus_auto_makeup.reset();
        self.xover_l.reset();
        self.xover_r.reset();
        self.band_states = [BandLimiterState::default(); 3];
        self.mb_auto_makeup.reset();
    }

    fn flush_denormals(&mut self) {
        self.tape_bump_l.flush_denormals();
        self.tape_bump_r.flush_denormals();
        self.tape_tone_l.flush_denormals();
        self.tape_tone_r.flush_denormals();
        self.dc_x_l = ftz(self.dc_x_l);
        self.dc_x_r = ftz(self.dc_x_r);
        self.dc_y_l = ftz(self.dc_y_l);
        self.dc_y_r = ftz(self.dc_y_r);
        self.mono_bass_hpf.flush_denormals();
        self.eq_dc_x_l = ftz(self.eq_dc_x_l);
        self.eq_dc_x_r = ftz(self.eq_dc_x_r);
        self.eq_dc_y_l = ftz(self.eq_dc_y_l);
        self.eq_dc_y_r = ftz(self.eq_dc_y_r);
        for s in 0..2 {
            self.eq_hpf_l[s].flush_denormals();
            self.eq_hpf_r[s].flush_denormals();
            self.eq_lpf_l[s].flush_denormals();
            self.eq_lpf_r[s].flush_denormals();
        }
        for b in 0..4 {
            self.eq_b_l[b].flush_denormals();
            self.eq_b_r[b].flush_denormals();
        }
        self.bus_sc_hpf_l.flush_denormals();
        self.bus_sc_hpf_r.flush_denormals();
        self.xover_l.flush_denormals();
        self.xover_r.flush_denormals();
    }

    fn sync_coeffs(&mut self, sr: f64, params: &[f64; MASTER_PARAM_COUNT]) {
        // Tape head-bump, tone shelf & M/S mono-bass filter
        let drive = params[master_idx::TAPE_DRIVE].clamp(0.0, 1.0);
        let tone = params[master_idx::TAPE_TONE].clamp(-1.0, 1.0);
        let bump_db = 1.2 * drive;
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
        let hpf_slope = params[master_idx::EQ_HPF_SLOPE].round().clamp(0.0, 5.0) as u8;
        let (h0, h1) = self.eq_hpf_l.split_at_mut(1);
        configure_hpf_pair(&mut h0[0], &mut h1[0], sr, hpf, hpf_slope);
        let (hr0, hr1) = self.eq_hpf_r.split_at_mut(1);
        configure_hpf_pair(&mut hr0[0], &mut hr1[0], sr, hpf, hpf_slope);

        let lpf = params[master_idx::EQ_LPF_HZ];
        let lpf_slope = params[master_idx::EQ_LPF_SLOPE].round().clamp(0.0, 5.0) as u8;
        let (l0, l1) = self.eq_lpf_l.split_at_mut(1);
        configure_lpf_pair(&mut l0[0], &mut l1[0], sr, lpf, lpf_slope);
        let (lr0, lr1) = self.eq_lpf_r.split_at_mut(1);
        configure_lpf_pair(&mut lr0[0], &mut lr1[0], sr, lpf, lpf_slope);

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
        let fh = params[master_idx::MB_F_HIGH_HZ].max(fl * 2.0);
        self.xover_l.set_frequencies(sr, fl, fh);
        self.xover_r.set_frequencies(sr, fl, fh);
    }

    #[inline(always)]
    fn process_tape(
        &mut self,
        in_l: f64,
        in_r: f64,
        tape_mix: f64,
        k_drive: f64,
        bias: f64,
        tanh_bias: f64,
        inv_norm: f64,
        do_sat: bool,
        width: f64,
        do_mono_bass: bool,
        dc_r: f64,
        tape_am: bool,
        am_coeffs: AutoMakeupCoeffs,
    ) -> (f64, f64) {
        if tape_mix <= 1e-6 {
            return (in_l, in_r);
        }
        let mut tl = self.tape_bump_l.process(in_l);
        let mut tr = self.tape_bump_r.process(in_r);
        tl = self.tape_tone_l.process(tl);
        tr = self.tape_tone_r.process(tr);

        if do_sat {
            tl = soft_tape_sat_2x(tl, k_drive, bias, tanh_bias, inv_norm, &mut self.tape_prev_l);
            tr = soft_tape_sat_2x(tr, k_drive, bias, tanh_bias, inv_norm, &mut self.tape_prev_r);
        }

        // 1st-order DC blocker (~10 Hz) to remove asymmetry bias cleanly
        let yl = ftz(tl - self.dc_x_l + dc_r * self.dc_y_l);
        self.dc_x_l = tl;
        self.dc_y_l = yl;
        let yr = ftz(tr - self.dc_x_r + dc_r * self.dc_y_r);
        self.dc_x_r = tr;
        self.dc_y_r = yr;

        // M/S stereo width + mono-bass HPF on Side channel
        let mid = 0.5 * (yl + yr);
        let mut side = 0.5 * (yl - yr);
        if do_mono_bass {
            side = self.mono_bass_hpf.process(side);
        }
        side *= width;
        let (out_l, out_r) = self.tape_auto_makeup.process(
            in_l, in_r, mid + side, mid - side, tape_am, am_coeffs,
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
        th: f64,
        ratio: f64,
        makeup_db: f64,
        par_mix: f64,
        bus_att_c: f64,
        bus_rel_c: f64,
        bus_am: bool,
        am_coeffs: AutoMakeupCoeffs,
        worst_bus_gr: &mut f64,
    ) -> (f64, f64) {
        if bus_mix <= 1e-6 {
            self.bus_gr_db = 0.0;
            return (in_l, in_r);
        }
        let sc_l = self.bus_sc_hpf_l.process(in_l);
        let sc_r = self.bus_sc_hpf_r.process(in_r);
        let sc_peak_db = lin_to_db(sc_l.abs().max(sc_r.abs()));
        let coeff = if sc_peak_db > self.bus_env_db {
            bus_att_c
        } else {
            bus_rel_c
        };
        self.bus_env_db = ftz(coeff * self.bus_env_db + (1.0 - coeff) * sc_peak_db);

        let raw_gr_db = compute_bus_comp_gain_db(self.bus_env_db, th, ratio, 3.0);
        let eff_gr_db = raw_gr_db * bus_mix;
        self.bus_gr_db = eff_gr_db;
        if eff_gr_db < *worst_bus_gr {
            *worst_bus_gr = eff_gr_db;
        }
        let gr_gain = if eff_gr_db.abs() < 1e-6 {
            1.0
        } else {
            db_to_lin(eff_gr_db)
        };
        let (am_l, am_r) = self.bus_auto_makeup.process(
            in_l, in_r, in_l * gr_gain, in_r * gr_gain, bus_am, am_coeffs,
        );
        let manual_db = makeup_db * bus_mix;
        let manual_lin = if manual_db.abs() < 1e-6 {
            1.0
        } else {
            db_to_lin(manual_db)
        };
        let wet_l = am_l * manual_lin;
        let wet_r = am_r * manual_lin;
        let eff_par = par_mix * bus_mix;
        (
            in_l * (1.0 - eff_par) + wet_l * eff_par,
            in_r * (1.0 - eff_par) + wet_r * eff_par,
        )
    }

    #[inline]
    fn process_eq(
        &mut self,
        in_l: f64,
        in_r: f64,
        eq_mix: f64,
        eq_sat: &EqSatBlockCtx,
        eq_am: bool,
        am_coeffs: AutoMakeupCoeffs,
    ) -> (f64, f64) {
        if eq_mix <= 1e-6 {
            return (in_l, in_r);
        }
        let (sat_l, sat_r) = if eq_sat.active {
            (
                eq_sat_sample_2x(
                    in_l, eq_sat,
                    &mut self.eq_sat_prev_l, &mut self.eq_dc_x_l, &mut self.eq_dc_y_l,
                ),
                eq_sat_sample_2x(
                    in_r, eq_sat,
                    &mut self.eq_sat_prev_r, &mut self.eq_dc_x_r, &mut self.eq_dc_y_r,
                ),
            )
        } else {
            (in_l, in_r)
        };
        let mut el = self.eq_hpf_l[0].process(sat_l);
        el = self.eq_hpf_l[1].process(el);
        let mut er = self.eq_hpf_r[0].process(sat_r);
        er = self.eq_hpf_r[1].process(er);
        el = self.eq_lpf_l[0].process(el);
        el = self.eq_lpf_l[1].process(el);
        er = self.eq_lpf_r[0].process(er);
        er = self.eq_lpf_r[1].process(er);
        for b in 0..4 {
            el = self.eq_b_l[b].process(el);
            er = self.eq_b_r[b].process(er);
        }
        let (al, ar) = self.eq_auto_makeup.process(in_l, in_r, el, er, eq_am, am_coeffs);
        (
            in_l * (1.0 - eq_mix) + al * eq_mix,
            in_r * (1.0 - eq_mix) + ar * eq_mix,
        )
    }

    #[inline]
    fn band_process(
        &mut self,
        band: usize,
        l: f64,
        r: f64,
        params: &[f64; MASTER_PARAM_COUNT],
        band_att_c: &[f64; 3],
        band_rel_c: &[f64; 3],
        base_idx: usize,
        gr_mix: f64,
    ) -> (f64, f64, f64) {
        let th = params[base_idx];
        let ratio = params[base_idx + 1];
        let makeup_db = params[base_idx + 4];
        let st = &mut self.band_states[band];
        let peak_db = lin_to_db(l.abs().max(r.abs()));
        let coeff = if peak_db > st.env_db {
            band_att_c[band]
        } else {
            band_rel_c[band]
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
        } else {
            db_to_lin(total_db)
        };
        (l * gain, r * gain, eff_gr_db)
    }

    #[inline]
    fn process_mb(
        &mut self,
        in_l: f64,
        in_r: f64,
        any_other_mix: bool,
        mb_mix: f64,
        params: &[f64; MASTER_PARAM_COUNT],
        band_att_c: &[f64; 3],
        band_rel_c: &[f64; 3],
        mb_am: bool,
        am_coeffs: AutoMakeupCoeffs,
        worst_band_gr: &mut [f64; 3],
    ) -> (f64, f64) {
        let (lo_l, mid_l, hi_l) = self.xover_l.process(in_l);
        let (lo_r, mid_r, hi_r) = self.xover_r.process(in_r);
        if mb_mix > 1e-6 {
            let (bl, br, gr0) = self.band_process(
                0, lo_l, lo_r, params, band_att_c, band_rel_c, master_idx::BAND_LOW_THRESHOLD_DB, mb_mix,
            );
            let (ml, mr, gr1) = self.band_process(
                1, mid_l, mid_r, params, band_att_c, band_rel_c, master_idx::BAND_MID_THRESHOLD_DB, mb_mix,
            );
            let (hl, hr, gr2) = self.band_process(
                2, hi_l, hi_r, params, band_att_c, band_rel_c, master_idx::BAND_HIGH_THRESHOLD_DB, mb_mix,
            );
            if gr0 < worst_band_gr[0] { worst_band_gr[0] = gr0; }
            if gr1 < worst_band_gr[1] { worst_band_gr[1] = gr1; }
            if gr2 < worst_band_gr[2] { worst_band_gr[2] = gr2; }
            self.mb_auto_makeup.process(
                in_l, in_r, bl + ml + hl, br + mr + hr, mb_am, am_coeffs,
            )
        } else if any_other_mix {
            // Keep exact unity LR4 phase-aligned output while bypassed
            (lo_l + mid_l + hi_l, lo_r + mid_r + hi_r)
        } else {
            (in_l, in_r)
        }
    }

    #[inline(always)]
    fn process_sample(
        &mut self,
        in_l: f64,
        in_r: f64,
        tape_mix: f64,
        eq_mix: f64,
        bus_mix: f64,
        mb_mix: f64,
        lim_mix: f64,
        tape_ctx: (f64, f64, f64, f64, bool, f64, bool, f64),
        bus_ctx: (f64, f64, f64, f64, f64, f64),
        eq_sat: &EqSatBlockCtx,
        am_flags: (bool, bool, bool, bool),
        am_coeffs: AutoMakeupCoeffs,
        params: &[f64; MASTER_PARAM_COUNT],
        band_att_c: &[f64; 3],
        band_rel_c: &[f64; 3],
        worst_band_gr: &mut [f64; 3],
        worst_bus_gr: &mut f64,
    ) -> (f64, f64) {
        let mut l = in_l;
        let mut r = in_r;
        let any_other = tape_mix > 1e-6 || eq_mix > 1e-6 || bus_mix > 1e-6 || lim_mix > 1e-6;
        if self.order == DEFAULT_MASTER_ORDER {
            if tape_mix > 1e-6 {
                let (nl, nr) = self.process_tape(
                    l, r, tape_mix,
                    tape_ctx.0, tape_ctx.1, tape_ctx.2, tape_ctx.3,
                    tape_ctx.4, tape_ctx.5, tape_ctx.6, tape_ctx.7,
                    am_flags.0, am_coeffs,
                );
                l = nl;
                r = nr;
            }
            if eq_mix > 1e-6 {
                let (nl, nr) = self.process_eq(l, r, eq_mix, eq_sat, am_flags.1, am_coeffs);
                l = nl;
                r = nr;
            }
            if bus_mix > 1e-6 {
                let (nl, nr) = self.process_bus_comp(
                    l, r, bus_mix,
                    bus_ctx.0, bus_ctx.1, bus_ctx.2, bus_ctx.3, bus_ctx.4, bus_ctx.5,
                    am_flags.2, am_coeffs,
                    worst_bus_gr,
                );
                l = nl;
                r = nr;
            }
            return self.process_mb(
                l, r, any_other, mb_mix, params, band_att_c, band_rel_c,
                am_flags.3, am_coeffs, worst_band_gr,
            );
        }
        for slot in 0..4 {
            match self.order[slot] {
                0 => {
                    if tape_mix > 1e-6 {
                        let (nl, nr) = self.process_tape(
                            l, r, tape_mix,
                            tape_ctx.0, tape_ctx.1, tape_ctx.2, tape_ctx.3,
                            tape_ctx.4, tape_ctx.5, tape_ctx.6, tape_ctx.7,
                            am_flags.0, am_coeffs,
                        );
                        l = nl;
                        r = nr;
                    }
                }
                1 => {
                    if eq_mix > 1e-6 {
                        let (nl, nr) = self.process_eq(l, r, eq_mix, eq_sat, am_flags.1, am_coeffs);
                        l = nl;
                        r = nr;
                    }
                }
                2 => {
                    if bus_mix > 1e-6 {
                        let (nl, nr) = self.process_bus_comp(
                            l, r, bus_mix,
                            bus_ctx.0, bus_ctx.1, bus_ctx.2, bus_ctx.3, bus_ctx.4, bus_ctx.5,
                            am_flags.2, am_coeffs,
                            worst_bus_gr,
                        );
                        l = nl;
                        r = nr;
                    }
                }
                _ => {
                    let (nl, nr) = self.process_mb(
                        l, r, any_other, mb_mix, params, band_att_c, band_rel_c,
                        am_flags.3, am_coeffs, worst_band_gr,
                    );
                    l = nl;
                    r = nr;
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
    lim_gain: f64,

    // Cached coefficients
    dc_r: f64,
    bus_att_c: f64,
    bus_rel_c: f64,
    band_att_c: [f64; 3],
    band_rel_c: [f64; 3],

    // Meters: [low_gr_db, mid_gr_db, high_gr_db, limiter_gr_db, output_tp_dbtp, bus_comp_gr_db]
    meters: [f32; 6],
}

impl MasterBusCore {
    pub fn new(sample_rate: u32) -> Self {
        let sr = (sample_rate.max(8000)) as f64;
        let latency_samples = (sr * 0.003).round().max(1.0) as usize;
        let xfade_len = (sr * 0.012).round().max(16.0) as usize;
        let dc_r = (1.0 - (2.0 * PI * 10.0 / sr)).clamp(0.95, 0.9999);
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
            lim_gain: 1.0,
            dc_r,
            bus_att_c: 0.0,
            bus_rel_c: 0.0,
            band_att_c: [0.0; 3],
            band_rel_c: [0.0; 3],
            meters: [0.0, 0.0, 0.0, 0.0, -96.0, 0.0],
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
        self.lim_gain = 1.0;
        self.meters = [0.0, 0.0, 0.0, 0.0, -96.0, 0.0];
    }

    fn update_coefficients(&mut self) {
        self.active_front.sync_coeffs(self.sr, &self.params);
        if self.xfading {
            self.shadow_front.sync_coeffs(self.sr, &self.params);
        }

        self.bus_att_c = (-1.0 / (self.sr * self.params[master_idx::BUS_COMP_ATTACK_MS] * 0.001).max(1.0)).exp();
        self.bus_rel_c = (-1.0 / (self.sr * self.params[master_idx::BUS_COMP_RELEASE_MS] * 0.001).max(1.0)).exp();

        for (b, base) in [
            master_idx::BAND_LOW_THRESHOLD_DB,
            master_idx::BAND_MID_THRESHOLD_DB,
            master_idx::BAND_HIGH_THRESHOLD_DB,
        ]
        .iter()
        .enumerate()
        {
            self.band_att_c[b] = (-1.0 / (self.sr * self.params[base + 2] * 0.001).max(1.0)).exp();
            self.band_rel_c[b] = (-1.0 / (self.sr * self.params[base + 3] * 0.001).max(1.0)).exp();
        }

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
        self.lim_ramp.set_target(if lim_on { 1.0 } else { 0.0 }, self.sr, 10.0);
    }

    fn start_shadow_xfade(&mut self, target_order: [u8; 4]) {
        self.shadow_front.reset_signal_state();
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
        // Enforce crossover separation invariant
        let fl = self.params[master_idx::MB_F_LOW_HZ];
        if self.params[master_idx::MB_F_HIGH_HZ] < fl * 2.0 {
            self.params[master_idx::MB_F_HIGH_HZ] =
                (fl * 2.0).min(MASTER_PARAM_MAXS[master_idx::MB_F_HIGH_HZ]);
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
        if out.len() < 6 {
            return -1;
        }
        out[..6].copy_from_slice(&self.meters);
        0
    }

    #[inline]
    fn estimate_true_peak_4x(hist_l: &mut [f64; 4], hist_r: &mut [f64; 4], x_l: f64, x_r: f64) -> f64 {
        hist_l[0] = hist_l[1];
        hist_l[1] = hist_l[2];
        hist_l[2] = hist_l[3];
        hist_l[3] = x_l;

        hist_r[0] = hist_r[1];
        hist_r[1] = hist_r[2];
        hist_r[2] = hist_r[3];
        hist_r[3] = x_r;

        let mut peak = hist_l[2].abs().max(hist_r[2].abs());
        for frac in [0.25_f64, 0.50_f64, 0.75_f64] {
            let il = catmull_rom(hist_l[0], hist_l[1], hist_l[2], hist_l[3], frac).abs();
            let ir = catmull_rom(hist_r[0], hist_r[1], hist_r[2], hist_r[3], frac).abs();
            peak = peak.max(il).max(ir);
        }
        peak
    }

    pub fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let frames = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        if frames == 0 {
            return;
        }
        self.has_processed = true;

        let ceiling_lin = db_to_lin(self.params[master_idx::LIMITER_CEILING_DBTP]);
        let lim_att_coeff = (-1.0 / (self.latency_samples as f64 * 0.5).max(1.0)).exp();
        let lim_rel_coeff = (-1.0 / (self.sr * 0.060).max(1.0)).exp();

        let drive = self.params[master_idx::TAPE_DRIVE].clamp(0.0, 1.0);
        let do_sat = drive > 1e-4;
        let k_drive = 1.0 + drive * 2.2;
        let bias = 0.03 * drive;
        let tanh_bias = if do_sat { fast_tanh(bias) } else { 0.0 };
        let inv_norm = if do_sat { 1.0 / fast_tanh(k_drive).max(1e-6) } else { 1.0 };
        let width = self.params[master_idx::STEREO_WIDTH].clamp(0.0, 2.0);
        let do_mono_bass = self.params[master_idx::MONO_BASS_HZ] > 20.5;
        let tape_ctx = (k_drive, bias, tanh_bias, inv_norm, do_sat, width, do_mono_bass, self.dc_r);

        let bus_ctx = (
            self.params[master_idx::BUS_COMP_THRESHOLD_DB],
            self.params[master_idx::BUS_COMP_RATIO],
            self.params[master_idx::BUS_COMP_MAKEUP_DB],
            self.params[master_idx::BUS_COMP_MIX].clamp(0.0, 1.0),
            self.bus_att_c,
            self.bus_rel_c,
        );
        let eq_sat = EqSatBlockCtx::new(
            self.sr,
            self.params[master_idx::EQ_SAT_DRIVE],
            self.params[master_idx::EQ_SAT_MODE] > 0.5,
        );
        let am_flags = (
            self.params[master_idx::TAPE_AUTO_MAKEUP] > 0.5,
            self.params[master_idx::EQ_AUTO_MAKEUP] > 0.5,
            self.params[master_idx::BUS_COMP_AUTO_MAKEUP] > 0.5,
            self.params[master_idx::MB_AUTO_MAKEUP] > 0.5,
        );
        let am_coeffs = AutoMakeupCoeffs::new(self.sr);

        let mut worst_band_gr = [0.0_f64; 3];
        let mut worst_bus_gr_db = 0.0_f64;
        let mut worst_lim_gr_db = 0.0_f64;
        let mut out_tp = 0.0_f64;

        let mut offset = 0_usize;
        while offset < frames {
            let end = (offset + 256).min(frames);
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
                        tape_ctx, bus_ctx, &eq_sat, am_flags, am_coeffs, &self.params,
                        &self.band_att_c, &self.band_rel_c,
                        &mut worst_band_gr, &mut worst_bus_gr_db,
                    )
                } else {
                    let mut dummy_gr = [0.0_f64; 3];
                    let mut dummy_bus_gr = 0.0_f64;
                    let (old_l, old_r) = self.active_front.process_sample(
                        raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                        tape_ctx, bus_ctx, &eq_sat, am_flags, am_coeffs, &self.params,
                        &self.band_att_c, &self.band_rel_c,
                        &mut dummy_gr, &mut dummy_bus_gr,
                    );
                    let (new_l, new_r) = self.shadow_front.process_sample(
                        raw_l, raw_r, tape_mix, eq_mix, bus_mix, mb_mix, lim_mix,
                        tape_ctx, bus_ctx, &eq_sat, am_flags, am_coeffs, &self.params,
                        &self.band_att_c, &self.band_rel_c,
                        &mut worst_band_gr, &mut worst_bus_gr_db,
                    );
                    let t = (self.xfade_pos as f64 / self.xfade_len as f64).clamp(0.0, 1.0);
                    let theta = t * FRAC_PI_2;
                    let w_old = theta.cos();
                    let w_new = theta.sin();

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

                // Pinned constant-lookahead L_master true-peak brickwall limiter
                let tp_in = Self::estimate_true_peak_4x(&mut self.tp_hist_l, &mut self.tp_hist_r, l, r);
                let req_g = if lim_mix > 1e-6 && tp_in > ceiling_lin {
                    ceiling_lin / tp_in
                } else {
                    1.0
                };

                let pos = self.ring_pos;
                let delayed_l = self.delay_l[pos];
                let delayed_r = self.delay_r[pos];
                self.delay_l[pos] = l;
                self.delay_r[pos] = r;
                self.ring_pos = (pos + 1) % self.latency_samples;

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

                if lim_mix > 1e-6 {
                    let min_req_g = self.deque_val[self.deque_head];
                    let coeff = if min_req_g < self.lim_gain { lim_att_coeff } else { lim_rel_coeff };
                    self.lim_gain = ftz(coeff * self.lim_gain + (1.0 - coeff) * min_req_g);
                    let em_peak = delayed_l.abs().max(delayed_r.abs());
                    let max_allowed = if em_peak > ceiling_lin { ceiling_lin / em_peak } else { 1.0 };
                    let g_eff = self.lim_gain.min(max_allowed);
                    let g_blended = 1.0 * (1.0 - lim_mix) + g_eff * lim_mix;
                    let y_l = delayed_l * g_blended;
                    let y_r = delayed_r * g_blended;
                    out_l[i] = ftz_f32(y_l as f32);
                    out_r[i] = ftz_f32(y_r as f32);
                    if g_blended < 0.999999 {
                        let gr_db = lin_to_db(g_blended).min(0.0);
                        if gr_db < worst_lim_gr_db {
                            worst_lim_gr_db = gr_db;
                        }
                    }
                    out_tp = out_tp.max(y_l.abs().max(y_r.abs()));
                } else {
                    self.lim_gain = 1.0;
                    out_l[i] = ftz_f32(delayed_l as f32);
                    out_r[i] = ftz_f32(delayed_r as f32);
                    out_tp = out_tp.max(delayed_l.abs().max(delayed_r.abs()));
                }
            }
            self.active_front.flush_denormals();
            if self.xfading {
                self.shadow_front.flush_denormals();
            }
            offset = end;
        }

        self.meters[0] = worst_band_gr[0] as f32;
        self.meters[1] = worst_band_gr[1] as f32;
        self.meters[2] = worst_band_gr[2] as f32;
        self.meters[3] = worst_lim_gr_db as f32;
        self.meters[4] = if out_tp > 1e-12 { lin_to_db(out_tp) as f32 } else { -96.0 };
        self.meters[5] = worst_bus_gr_db as f32;
    }
}
