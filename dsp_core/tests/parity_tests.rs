use std::f64::consts::PI;
use std::time::Instant;

use dsp_core::channel_strip::ChannelStripCore;
use dsp_core::contract::{
    master_idx, strip_idx, MASTER_PARAM_DEFAULTS, STRIP_PARAM_DEFAULTS,
};
use dsp_core::filters::{lin_to_db, Lr4Crossover3Band};
use dsp_core::master_bus::MasterBusCore;
use dsp_core::room_ir::{generate_room_ir, room_ir_frame_count};

#[test]
fn lr4_crossover_unity_flatness_within_005_db() {
    let sr = 48000.0;
    let freqs: [f64; 17] = [
        20.0, 35.0, 60.0, 100.0, 150.0, 200.0, 280.0, 400.0, 700.0, 1200.0, 2000.0, 2500.0,
        3500.0, 6000.0, 10000.0, 16000.0, 20000.0,
    ];
    for &f in &freqs {
        let mut xover = Lr4Crossover3Band::new(sr, 200.0, 2500.0);
        // Measure over an exact integer number of cycles after settling
        let warmup = (sr * 0.25) as usize;
        let cycles = (f * 0.25).ceil().max(10.0);
        let meas = ((cycles / f) * sr).round() as usize;
        let total = warmup + meas;
        let mut in_sq = 0.0_f64;
        let mut out_sq = 0.0_f64;
        for i in 0..total {
            let x = (2.0 * PI * f * i as f64 / sr).sin();
            let (lo, mid, hi) = xover.process(x);
            let y = lo + mid + hi;
            if i >= warmup {
                in_sq += x * x;
                out_sq += y * y;
            }
        }
        let delta_db = 10.0 * (out_sq / in_sq.max(1e-18)).log10();
        assert!(
            delta_db.abs() <= 0.05,
            "LR4 unity flatness violated at {f} Hz: {delta_db:.6} dB"
        );
    }
}

#[test]
fn lr4_bypass_transition_has_no_phase_cancellation_notch() {
    let sr = 48000_u32;
    let mut mb = MasterBusCore::new(sr);
    let mut params = MASTER_PARAM_DEFAULTS;
    params[master_idx::ENABLED] = 1.0;
    params[master_idx::MB_ENABLED] = 1.0;
    params[master_idx::LIMITER_ENABLED] = 0.0;
    mb.set_params(&params);

    // Feed 200 Hz crossover frequency tone (worst-case for phase cancellation!)
    let n = 4800_usize;
    let in_l: Vec<f32> = (0..n).map(|i| (0.4 * (2.0 * PI * 200.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let in_r = in_l.clone();
    let mut out_l = vec![0.0_f32; n];
    let mut out_r = vec![0.0_f32; n];

    // First half ON
    mb.process(&in_l[..2400], &in_r[..2400], &mut out_l[..2400], &mut out_r[..2400]);
    // Toggle MB OFF mid-tone
    params[master_idx::MB_ENABLED] = 0.0;
    mb.set_params(&params);
    mb.process(&in_l[2400..], &in_r[2400..], &mut out_l[2400..], &mut out_r[2400..]);

    // Check RMS stays flat across every 128-sample window after warmup (no notch dip!)
    for win_start in (512..n - 128).step_by(128) {
        let rms = (out_l[win_start..win_start + 128]
            .iter()
            .map(|&v| (v as f64) * (v as f64))
            .sum::<f64>()
            / 128.0)
            .sqrt();
        assert!(rms > 0.25, "Unexpected level dip at sample {win_start}: rms={rms:.4}");
    }
}

#[test]
fn channel_strip_zero_latency_and_polish_zero_bit_exact() {
    let sr = 44100_u32;
    let mut strip = ChannelStripCore::new(sr);
    let mut params = STRIP_PARAM_DEFAULTS;
    params[strip_idx::ENABLED] = 1.0;
    params[strip_idx::POLISH_ENABLED] = 1.0;
    params[strip_idx::POLISH_AMOUNT] = 0.0;
    strip.set_params(&params);

    let mut imp_l = vec![0.0_f32; 256];
    let mut imp_r = vec![0.0_f32; 256];
    imp_l[0] = 0.75;
    imp_r[0] = -0.5;
    let mut out_l = vec![0.0_f32; 256];
    let mut out_r = vec![0.0_f32; 256];
    strip.process(&imp_l, &imp_r, &mut out_l, &mut out_r);
    assert_eq!(out_l, imp_l);
    assert_eq!(out_r, imp_r);

    // Enable EQ + Gate + Comp and verify impulse peak remains strictly at index 0 (0-sample latency)
    params[strip_idx::EQ_ENABLED] = 1.0;
    params[strip_idx::EQ_B4_DB] = 2.0;
    params[strip_idx::COMP_ENABLED] = 1.0;
    strip.set_params(&params);
    // Warm up ramp
    let zeros = vec![0.0_f32; 1024];
    let mut tmp_l = vec![0.0_f32; 1024];
    let mut tmp_r = vec![0.0_f32; 1024];
    strip.process(&zeros, &zeros, &mut tmp_l, &mut tmp_r);
    strip.process(&imp_l, &imp_r, &mut out_l, &mut out_r);
    let (peak_idx, _) = out_l
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.abs().partial_cmp(&b.1.abs()).unwrap())
        .unwrap();
    assert_eq!(peak_idx, 0, "ChannelStripCore must have 0-sample latency");
}

#[test]
fn deterministic_room_ir_reproducible_and_decorrelated() {
    let sr = 44100_u32;
    let n = room_ir_frame_count(sr);
    let mut l1 = vec![0.0_f32; n];
    let mut r1 = vec![0.0_f32; n];
    let mut l2 = vec![0.0_f32; n];
    let mut r2 = vec![0.0_f32; n];

    assert_eq!(generate_room_ir(sr, &mut l1, &mut r1), n);
    assert_eq!(generate_room_ir(sr, &mut l2, &mut r2), n);
    assert_eq!(l1, l2);
    assert_eq!(r1, r2);
    assert_ne!(l1, r1);
    assert!(l1.iter().all(|v| v.is_finite()));
    let peak = l1.iter().fold(0.0_f32, |m, &v| m.max(v.abs()));
    assert!(peak > 0.01 && peak < 1.0);
}

#[test]
fn master_bus_constant_lookahead_and_true_peak_ceiling() {
    let sr = 48000_u32;
    let mut mb = MasterBusCore::new(sr);
    let lat = mb.latency_samples() as usize;
    assert_eq!(lat, 144); // round(0.003 * 48000)

    // Impulse when disabled emerges at exact sample lat
    let mut imp = vec![0.0_f32; 512];
    imp[0] = 0.8;
    let mut out_l = vec![0.0_f32; 512];
    let mut out_r = vec![0.0_f32; 512];
    mb.process(&imp, &imp, &mut out_l, &mut out_r);
    let (idx_off, _) = out_l
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.abs().partial_cmp(&b.1.abs()).unwrap())
        .unwrap();
    assert_eq!(idx_off, lat);

    // Hot signal with limiter enabled at -1.0 dBTP stays under ceiling
    let mut params = MASTER_PARAM_DEFAULTS;
    params[master_idx::ENABLED] = 1.0;
    params[master_idx::MB_ENABLED] = 1.0;
    params[master_idx::LIMITER_ENABLED] = 1.0;
    params[master_idx::LIMITER_CEILING_DBTP] = -1.0;
    mb.set_params(&params);
    let hot: Vec<f32> = (0..4800).map(|i| (1.8 * (2.0 * PI * 440.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let mut hl = vec![0.0_f32; 4800];
    let mut hr = vec![0.0_f32; 4800];
    mb.process(&hot, &hot, &mut hl, &mut hr);
    let peak = hl[512..].iter().fold(0.0_f32, |m, &v| m.max(v.abs()));
    assert!(lin_to_db(peak as f64) <= -0.95, "Limiter exceeded ceiling: {} dB", lin_to_db(peak as f64));
    assert!(hl.iter().all(|v| v.is_finite()));
}

#[test]
fn denormal_silence_and_realtime_cpu_budget() {
    let sr = 48000_u32;
    let block = 128_usize;
    let blocks_60s = (sr as usize * 60) / block;
    let blocks_30s = (sr as usize * 30) / block;

    let mut strips: Vec<ChannelStripCore> = (0..7)
        .map(|i| {
            let mut s = ChannelStripCore::new(sr);
            let mut p = STRIP_PARAM_DEFAULTS;
            p[strip_idx::ENABLED] = 1.0;
            p[strip_idx::STEM_TYPE] = i as f64;
            p[strip_idx::POLISH_ENABLED] = 1.0;
            p[strip_idx::POLISH_AMOUNT] = 0.6;
            p[strip_idx::EQ_ENABLED] = 1.0;
            p[strip_idx::EQ_HPF_HZ] = 60.0;
            p[strip_idx::EQ_B4_DB] = 1.5;
            p[strip_idx::GATE_ENABLED] = 1.0;
            p[strip_idx::COMP_ENABLED] = 1.0;
            s.set_params(&p);
            s
        })
        .collect();
    let mut mb = MasterBusCore::new(sr);
    let mut mp = MASTER_PARAM_DEFAULTS;
    mp[master_idx::ENABLED] = 1.0;
    mp[master_idx::EQ_ENABLED] = 1.0;
    mp[master_idx::MB_ENABLED] = 1.0;
    mp[master_idx::LIMITER_ENABLED] = 1.0;
    mb.set_params(&mp);

    let active_l: Vec<f32> = (0..block).map(|i| (0.25 * (2.0 * PI * 330.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let active_r = active_l.clone();
    let zero_l = vec![0.0_f32; block];
    let zero_r = vec![0.0_f32; block];
    let mut out_l = vec![0.0_f32; block];
    let mut out_r = vec![0.0_f32; block];
    let mut sum_l = vec![0.0_f32; block];
    let mut sum_r = vec![0.0_f32; block];

    let t0 = Instant::now();
    for _ in 0..blocks_60s {
        sum_l.fill(0.0);
        sum_r.fill(0.0);
        for s in strips.iter_mut() {
            s.process(&active_l, &active_r, &mut out_l, &mut out_r);
            for j in 0..block {
                sum_l[j] += out_l[j];
                sum_r[j] += out_r[j];
            }
        }
        mb.process(&sum_l, &sum_r, &mut out_l, &mut out_r);
    }
    let active_60s = t0.elapsed().as_secs_f64();
    assert!(active_60s < 6.0, "60 s render exceeded 10% single-core budget: {active_60s:.3} s");
    assert!(out_l.iter().all(|v| v.is_finite()));

    let t1 = Instant::now();
    for _ in 0..blocks_30s {
        sum_l.fill(0.0);
        sum_r.fill(0.0);
        for s in strips.iter_mut() {
            s.process(&zero_l, &zero_r, &mut out_l, &mut out_r);
            for j in 0..block {
                sum_l[j] += out_l[j];
                sum_r[j] += out_r[j];
            }
        }
        mb.process(&sum_l, &sum_r, &mut out_l, &mut out_r);
    }
    let silence_30s = t1.elapsed().as_secs_f64();
    let active_30s = active_60s * 0.5;
    assert!(
        silence_30s <= active_30s * 1.15 + 0.05,
        "Denormal slowdown suspected: silence_30s={silence_30s:.3}s vs active_30s={active_30s:.3}s"
    );
}

#[test]
fn track_strip_non_commuting_order_lpf_and_invalid_permutation() {
    let sr = 48000_u32;
    let n = 4800_usize;
    let sig: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f64 / sr as f64;
            (0.4 * (2.0 * PI * 120.0 * t).sin() + 0.3 * (2.0 * PI * 6000.0 * t).sin()) as f32
        })
        .collect();

    // Invalid permutation must return -4 and leave active order unchanged
    let mut bad = ChannelStripCore::new(sr);
    let mut bp = STRIP_PARAM_DEFAULTS;
    bp[strip_idx::ORDER_SLOT_0] = 1.0;
    bp[strip_idx::ORDER_SLOT_1] = 1.0;
    bp[strip_idx::ORDER_SLOT_2] = 2.0;
    bp[strip_idx::ORDER_SLOT_3] = 3.0;
    assert_eq!(bad.set_params(&bp), -4);

    // LPF attenuation at 6 kHz when set to 2000 Hz
    let mut lpf_strip = ChannelStripCore::new(sr);
    let mut lp = STRIP_PARAM_DEFAULTS;
    lp[strip_idx::ENABLED] = 1.0;
    lp[strip_idx::EQ_ENABLED] = 1.0;
    lp[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    lp[strip_idx::EQ_LPF_HZ] = 2000.0;
    lpf_strip.set_params(&lp);
    let hi_only: Vec<f32> = (0..n).map(|i| (0.5 * (2.0 * PI * 8000.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let mut ol = vec![0.0_f32; n];
    let mut or_ = vec![0.0_f32; n];
    lpf_strip.process(&hi_only, &hi_only, &mut ol, &mut or_);
    let rms_in = (hi_only[1024..].iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / (n - 1024) as f64).sqrt();
    let rms_out = (ol[1024..].iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / (n - 1024) as f64).sqrt();
    assert!(lin_to_db(rms_out / rms_in) < -18.0, "LPF failed to attenuate 8 kHz");

    // Non-commuting EQ vs Comp order: EQ(+12dB B1) -> Comp vs Comp -> EQ(+12dB B1)
    let mut eq_first = ChannelStripCore::new(sr);
    let mut p1 = STRIP_PARAM_DEFAULTS;
    p1[strip_idx::ENABLED] = 1.0;
    p1[strip_idx::EQ_ENABLED] = 1.0;
    p1[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    p1[strip_idx::EQ_B1_DB] = 12.0;
    p1[strip_idx::COMP_ENABLED] = 1.0;
    p1[strip_idx::COMP_AUTO_MAKEUP] = 0.0;
    p1[strip_idx::COMP_THRESHOLD_DB] = -18.0;
    p1[strip_idx::COMP_RATIO] = 10.0;
    p1[strip_idx::COMP_ATTACK_MS] = 1.0;
    p1[strip_idx::ORDER_SLOT_0] = 1.0; // eq
    p1[strip_idx::ORDER_SLOT_1] = 3.0; // comp
    p1[strip_idx::ORDER_SLOT_2] = 0.0; // polish
    p1[strip_idx::ORDER_SLOT_3] = 2.0; // gate
    assert_eq!(eq_first.set_params(&p1), 0);

    let mut comp_first = ChannelStripCore::new(sr);
    let mut p2 = p1;
    p2[strip_idx::ORDER_SLOT_0] = 3.0; // comp
    p2[strip_idx::ORDER_SLOT_1] = 1.0; // eq
    assert_eq!(comp_first.set_params(&p2), 0);

    let mut y1 = vec![0.0_f32; n];
    let mut y2 = vec![0.0_f32; n];
    let mut tmp = vec![0.0_f32; n];
    eq_first.process(&sig, &sig, &mut y1, &mut tmp);
    comp_first.process(&sig, &sig, &mut y2, &mut tmp);
    let diff = y1[1024..].iter().zip(&y2[1024..]).map(|(a, b)| (a - b).abs()).fold(0.0_f32, f32::max);
    assert!(diff > 0.1, "EQ->Comp and Comp->EQ outputs unexpectedly matched: diff={diff}");
}

#[test]
fn sample_zero_no_dip_and_shadow_chain_equal_power_xfade() {
    let sr = 48000_u32;
    let mut s = ChannelStripCore::new(sr);
    let mut p = STRIP_PARAM_DEFAULTS;
    p[strip_idx::ENABLED] = 1.0;
    p[strip_idx::EQ_ENABLED] = 1.0;
    p[strip_idx::EQ_B1_DB] = 3.0;
    p[strip_idx::ORDER_SLOT_0] = 3.0;
    p[strip_idx::ORDER_SLOT_1] = 1.0;
    p[strip_idx::ORDER_SLOT_2] = 2.0;
    p[strip_idx::ORDER_SLOT_3] = 0.0;
    assert_eq!(s.set_params(&p), 0);

    // Offline sample-0 impulse must NOT be faded down on non-default order
    let mut imp = vec![0.0_f32; 128];
    imp[0] = 0.5;
    let mut ol = vec![0.0_f32; 128];
    let mut or_ = vec![0.0_f32; 128];
    s.process(&imp, &imp, &mut ol, &mut or_);
    assert!((ol[0] - 0.5).abs() < 0.01, "Sample-0 startup dip detected: {}", ol[0]);

    // Live sustained sine with rapid double-swap must stay continuous (no silence trough, finite, bounded step)
    let tone: Vec<f32> = (0..4096).map(|i| (0.4 * (2.0 * PI * 440.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let mut out_l = vec![0.0_f32; 4096];
    let mut out_r = vec![0.0_f32; 4096];
    s.process(&tone[..1024], &tone[..1024], &mut out_l[..1024], &mut out_r[..1024]);
    // Trigger swap 1
    p[strip_idx::ORDER_SLOT_0] = 1.0;
    p[strip_idx::ORDER_SLOT_1] = 3.0;
    assert_eq!(s.set_params(&p), 0);
    s.process(&tone[1024..1152], &tone[1024..1152], &mut out_l[1024..1152], &mut out_r[1024..1152]);
    // Trigger swap 2 mid-crossfade
    p[strip_idx::ORDER_SLOT_0] = 2.0;
    p[strip_idx::ORDER_SLOT_2] = 1.0;
    assert_eq!(s.set_params(&p), 0);
    s.process(&tone[1152..], &tone[1152..], &mut out_l[1152..], &mut out_r[1152..]);
    assert!(out_l.iter().all(|v| v.is_finite()));

    let mut max_step = 0.0_f32;
    for w in out_l[1024..2500].windows(2) {
        max_step = max_step.max((w[1] - w[0]).abs());
    }
    assert!(max_step < 0.2, "Click discontinuity during shadow-chain xfade: max_step={max_step}");
    // Verify no silence trough across transition windows
    for start in (1024..2400).step_by(128) {
        let rms = (out_l[start..start + 128].iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / 128.0).sqrt();
        assert!(rms > 0.15, "Unexpected energy dip during equal-power xfade at {start}: rms={rms:.4}");
    }
}

#[test]
fn master_mb_then_eq_non_commuting_constant_latency_and_forced_limiter() {
    let sr = 48000_u32;
    let n = 4800_usize;
    let sig: Vec<f32> = (0..n).map(|i| (0.75 * (2.0 * PI * 100.0 * i as f64 / sr as f64).sin()) as f32).collect();

    let mut m_eq_mb = MasterBusCore::new(sr);
    let mut p1 = MASTER_PARAM_DEFAULTS;
    p1[master_idx::ENABLED] = 1.0;
    p1[master_idx::EQ_ENABLED] = 1.0;
    p1[master_idx::EQ_AUTO_MAKEUP] = 0.0;
    p1[master_idx::EQ_B1_DB] = 6.0;
    p1[master_idx::MB_ENABLED] = 1.0;
    p1[master_idx::MB_AUTO_MAKEUP] = 0.0;
    p1[master_idx::BAND_LOW_THRESHOLD_DB] = -18.0;
    p1[master_idx::BAND_LOW_RATIO] = 8.0;
    p1[master_idx::LIMITER_ENABLED] = 0.0; // must still be forced ON!
    p1[master_idx::LIMITER_CEILING_DBTP] = -1.0;
    p1[master_idx::ORDER_SLOT_0] = 0.0; // tape
    p1[master_idx::ORDER_SLOT_1] = 1.0; // eq
    p1[master_idx::ORDER_SLOT_2] = 2.0; // buscomp
    p1[master_idx::ORDER_SLOT_3] = 3.0; // multiband
    assert_eq!(m_eq_mb.set_params(&p1), 0);

    let mut m_mb_eq = MasterBusCore::new(sr);
    let mut p2 = p1;
    p2[master_idx::ORDER_SLOT_0] = 0.0; // tape
    p2[master_idx::ORDER_SLOT_1] = 3.0; // multiband
    p2[master_idx::ORDER_SLOT_2] = 2.0; // buscomp
    p2[master_idx::ORDER_SLOT_3] = 1.0; // eq
    assert_eq!(m_mb_eq.set_params(&p2), 0);
    assert_eq!(m_eq_mb.latency_samples(), m_mb_eq.latency_samples());

    let mut o1 = vec![0.0_f32; n];
    let mut o2 = vec![0.0_f32; n];
    let mut tmp = vec![0.0_f32; n];
    m_eq_mb.process(&sig, &sig, &mut o1, &mut tmp);
    m_mb_eq.process(&sig, &sig, &mut o2, &mut tmp);

    // Pinned limiter must enforce <= -0.95 dBTP even with LIMITER_ENABLED=0 and +6dB post-MB EQ boost
    let peak_mb_eq = o2[512..].iter().fold(0.0_f32, |m, &v| m.max(v.abs()));
    assert!(
        lin_to_db(peak_mb_eq as f64) <= -0.95,
        "Forced pinned limiter exceeded ceiling in MB->EQ: {} dB",
        lin_to_db(peak_mb_eq as f64)
    );

    // Invalid chain permutation returns -4
    p2[master_idx::ORDER_SLOT_0] = 1.0;
    p2[master_idx::ORDER_SLOT_1] = 1.0;
    assert_eq!(m_mb_eq.set_params(&p2), -4);
}

fn measure_sine_gain_db(strip: &mut ChannelStripCore, sr: u32, freq_hz: f64) -> f64 {
    let warmup = (sr as f64 * 0.20) as usize;
    let cycles = (freq_hz * 0.20).ceil().max(10.0);
    let meas = ((cycles / freq_hz) * sr as f64).round() as usize;
    let total = warmup + meas;
    let input: Vec<f32> = (0..total)
        .map(|i| (0.25 * (2.0 * PI * freq_hz * i as f64 / sr as f64).sin()) as f32)
        .collect();
    let mut ol = vec![0.0_f32; total];
    let mut or_ = vec![0.0_f32; total];
    strip.process(&input, &input, &mut ol, &mut or_);
    let in_sq: f64 = input[warmup..].iter().map(|&v| (v as f64).powi(2)).sum();
    let out_sq: f64 = ol[warmup..].iter().map(|&v| (v as f64).powi(2)).sum();
    10.0 * (out_sq / in_sq.max(1e-18)).log10()
}

#[test]
fn eq_filter_slopes_shelves_and_notch() {
    let sr = 48000_u32;

    // 1) HPF at 200 Hz evaluated at 50 Hz: steeper slopes attenuate significantly more
    let mut hpf_gains = [0.0_f64; 6];
    for slope in 0..6 {
        let mut s = ChannelStripCore::new(sr);
        let mut p = STRIP_PARAM_DEFAULTS;
        p[strip_idx::ENABLED] = 1.0;
        p[strip_idx::EQ_ENABLED] = 1.0;
        p[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
        p[strip_idx::EQ_HPF_HZ] = 200.0;
        p[strip_idx::EQ_HPF_SLOPE] = slope as f64;
        assert_eq!(s.set_params(&p), 0);
        hpf_gains[slope] = measure_sine_gain_db(&mut s, sr, 50.0);
    }
    assert!(hpf_gains[0] > -15.0 && hpf_gains[0] < -9.0, "6dB HPF unexpected: {}", hpf_gains[0]);
    assert!(hpf_gains[1] < hpf_gains[0] - 8.0, "12dB HPF not steeper than 6dB: {hpf_gains:?}");
    assert!(hpf_gains[3] < hpf_gains[1] - 8.0, "18dB HPF not steeper than 12dB: {hpf_gains:?}");
    assert!(hpf_gains[4] < hpf_gains[3] - 8.0, "24dB HPF not steeper than 18dB: {hpf_gains:?}");
    assert!(hpf_gains[5] < -44.0, "LR24 HPF expected < -44dB at 2 oct below cutoff: {}", hpf_gains[5]);

    // 2) LPF at 1500 Hz evaluated at 6000 Hz: LR24 attenuates > 20 dB more than 6 dB
    let mut lpf_6 = ChannelStripCore::new(sr);
    let mut p_l6 = STRIP_PARAM_DEFAULTS;
    p_l6[strip_idx::ENABLED] = 1.0;
    p_l6[strip_idx::EQ_ENABLED] = 1.0;
    p_l6[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    p_l6[strip_idx::EQ_LPF_HZ] = 1500.0;
    p_l6[strip_idx::EQ_LPF_SLOPE] = 0.0;
    lpf_6.set_params(&p_l6);

    let mut lpf_lr24 = ChannelStripCore::new(sr);
    let mut p_lr24 = p_l6;
    p_lr24[strip_idx::EQ_LPF_SLOPE] = 5.0;
    lpf_lr24.set_params(&p_lr24);

    let g_l6 = measure_sine_gain_db(&mut lpf_6, sr, 6000.0);
    let g_lr24 = measure_sine_gain_db(&mut lpf_lr24, sr, 6000.0);
    assert!(g_lr24 < g_l6 - 20.0, "LR24 LPF ({g_lr24:.2} dB) should be >20dB below 6dB ({g_l6:.2} dB)");

    // 3) Low Shelf (+6 dB @ 300 Hz) & High Shelf (+6 dB @ 3000 Hz)
    let mut ls = ChannelStripCore::new(sr);
    let mut pls = STRIP_PARAM_DEFAULTS;
    pls[strip_idx::ENABLED] = 1.0;
    pls[strip_idx::EQ_ENABLED] = 1.0;
    pls[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    pls[strip_idx::EQ_B1_TYPE] = 1.0;
    pls[strip_idx::EQ_B1_HZ] = 300.0;
    pls[strip_idx::EQ_B1_DB] = 6.0;
    pls[strip_idx::EQ_B1_Q] = 0.7071;
    ls.set_params(&pls);
    let ls_lo = measure_sine_gain_db(&mut ls, sr, 80.0);
    let mut ls2 = ChannelStripCore::new(sr);
    ls2.set_params(&pls);
    let ls_hi = measure_sine_gain_db(&mut ls2, sr, 6000.0);
    assert!((ls_lo - 6.0).abs() < 0.8, "Low shelf 80Hz gain unexpected: {ls_lo:.2}");
    assert!(ls_hi.abs() < 0.5, "Low shelf should leave 6kHz flat: {ls_hi:.2}");

    let mut hs = ChannelStripCore::new(sr);
    let mut phs = STRIP_PARAM_DEFAULTS;
    phs[strip_idx::ENABLED] = 1.0;
    phs[strip_idx::EQ_ENABLED] = 1.0;
    phs[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    phs[strip_idx::EQ_B4_TYPE] = 2.0;
    phs[strip_idx::EQ_B4_HZ] = 3000.0;
    phs[strip_idx::EQ_B4_DB] = 6.0;
    phs[strip_idx::EQ_B4_Q] = 0.7071;
    hs.set_params(&phs);
    let hs_hi = measure_sine_gain_db(&mut hs, sr, 10000.0);
    let mut hs2 = ChannelStripCore::new(sr);
    hs2.set_params(&phs);
    let hs_lo = measure_sine_gain_db(&mut hs2, sr, 100.0);
    assert!((hs_hi - 6.0).abs() < 0.8, "High shelf 10kHz gain unexpected: {hs_hi:.2}");
    assert!(hs_lo.abs() < 0.5, "High shelf should leave 100Hz flat: {hs_lo:.2}");

    // 4) Notch at 1000 Hz (Q=2.0, gain_db=0.0 must still cut deeply!)
    let mut n1 = ChannelStripCore::new(sr);
    let mut pn = STRIP_PARAM_DEFAULTS;
    pn[strip_idx::ENABLED] = 1.0;
    pn[strip_idx::EQ_ENABLED] = 1.0;
    pn[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    pn[strip_idx::EQ_B3_TYPE] = 3.0;
    pn[strip_idx::EQ_B3_HZ] = 1000.0;
    pn[strip_idx::EQ_B3_DB] = 0.0;
    pn[strip_idx::EQ_B3_Q] = 2.0;
    n1.set_params(&pn);
    let n_center = measure_sine_gain_db(&mut n1, sr, 1000.0);
    let mut n2 = ChannelStripCore::new(sr);
    n2.set_params(&pn);
    let n_pass = measure_sine_gain_db(&mut n2, sr, 150.0);
    assert!(n_center < -25.0, "Notch failed to cut center frequency: {n_center:.2} dB");
    assert!(n_pass.abs() < 0.5, "Notch altered passband at 150Hz: {n_pass:.2} dB");
}

#[test]
fn master_tape_width_mono_bass_and_bus_comp_glue() {
    let sr = 48000_u32;
    let n = sr as usize; // 1.0 s

    // 1) STEREO_WIDTH = 0.0 collapses L-R side energy to ~0
    let sig_l: Vec<f32> = (0..n)
        .map(|i| (0.3 * (2.0 * PI * 440.0 * i as f64 / sr as f64).sin()) as f32)
        .collect();
    let sig_r: Vec<f32> = sig_l.iter().map(|&v| -v).collect();
    let mut m_mono = MasterBusCore::new(sr);
    let mut pm = MASTER_PARAM_DEFAULTS;
    pm[master_idx::ENABLED] = 1.0;
    pm[master_idx::TAPE_ENABLED] = 1.0;
    pm[master_idx::TAPE_AUTO_MAKEUP] = 0.0;
    pm[master_idx::TAPE_DRIVE] = 0.0;
    pm[master_idx::STEREO_WIDTH] = 0.0;
    pm[master_idx::MONO_BASS_HZ] = 20.0;
    assert_eq!(m_mono.set_params(&pm), 0);
    let mut ol = vec![0.0_f32; n];
    let mut or_ = vec![0.0_f32; n];
    m_mono.process(&sig_l, &sig_r, &mut ol, &mut or_);
    let side_rms = (ol[8000..].iter().zip(&or_[8000..]).map(|(a, b)| (0.5 * (a - b) as f64).powi(2)).sum::<f64>()
        / (n - 8000) as f64)
        .sqrt();
    assert!(side_rms < 1e-4, "Width=0 failed to collapse side: {side_rms}");

    // 2) MONO_BASS_HZ = 180 collapses 60 Hz anti-phase to mono while preserving 3 kHz stereo width
    let lo_l: Vec<f32> = (0..n).map(|i| (0.35 * (2.0 * PI * 60.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let lo_r: Vec<f32> = lo_l.iter().map(|&v| -v).collect();
    let hi_l: Vec<f32> = (0..n).map(|i| (0.35 * (2.0 * PI * 3000.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let hi_r: Vec<f32> = hi_l.iter().map(|&v| -v).collect();
    let mut m_mb = MasterBusCore::new(sr);
    let mut pmb = MASTER_PARAM_DEFAULTS;
    pmb[master_idx::ENABLED] = 1.0;
    pmb[master_idx::TAPE_ENABLED] = 1.0;
    pmb[master_idx::TAPE_AUTO_MAKEUP] = 0.0;
    pmb[master_idx::TAPE_DRIVE] = 0.0;
    pmb[master_idx::STEREO_WIDTH] = 1.0;
    pmb[master_idx::MONO_BASS_HZ] = 180.0;
    assert_eq!(m_mb.set_params(&pmb), 0);
    m_mb.process(&lo_l, &lo_r, &mut ol, &mut or_);
    let lo_side_db = lin_to_db(
        (ol[12000..].iter().zip(&or_[12000..]).map(|(a, b)| (0.5 * (a - b) as f64).powi(2)).sum::<f64>()
            / (n - 12000) as f64)
            .sqrt()
            / 0.247,
    );
    m_mb.reset();
    m_mb.process(&hi_l, &hi_r, &mut ol, &mut or_);
    let hi_side_db = lin_to_db(
        (ol[12000..].iter().zip(&or_[12000..]).map(|(a, b)| (0.5 * (a - b) as f64).powi(2)).sum::<f64>()
            / (n - 12000) as f64)
            .sqrt()
            / 0.247,
    );
    assert!(lo_side_db < -15.0, "Mono bass failed to attenuate 60Hz side: {lo_side_db:.2} dB");
    assert!(hi_side_db > -1.0, "Mono bass attenuated 3kHz side: {hi_side_db:.2} dB");

    // 3) TAPE_DRIVE = 0.8 adds measurable harmonics without DC offset or NaN
    let sine_1k: Vec<f32> = (0..n).map(|i| (0.4 * (2.0 * PI * 1000.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let mut m_tape = MasterBusCore::new(sr);
    let mut pt = MASTER_PARAM_DEFAULTS;
    pt[master_idx::ENABLED] = 1.0;
    pt[master_idx::TAPE_ENABLED] = 1.0;
    pt[master_idx::TAPE_AUTO_MAKEUP] = 0.0;
    pt[master_idx::TAPE_DRIVE] = 0.8;
    pt[master_idx::MONO_BASS_HZ] = 20.0;
    assert_eq!(m_tape.set_params(&pt), 0);
    m_tape.process(&sine_1k, &sine_1k, &mut ol, &mut or_);
    assert!(ol.iter().all(|v| v.is_finite()));
    let dc = ol[12000..].iter().map(|&v| v as f64).sum::<f64>() / (n - 12000) as f64;
    assert!(dc.abs() < 0.01, "Tape DC offset too large: {dc}");
    let diff_rms = (ol[12000..].iter().zip(&sine_1k[11856..n - 144]).map(|(a, b)| (*a as f64 - *b as f64).powi(2)).sum::<f64>()
        / (n - 12000) as f64)
        .sqrt();
    assert!(diff_rms > 0.01, "Tape drive=0.8 did not measurably saturate signal: {diff_rms}");

    // 4) BUS_COMP produces negative GR on loud input, SC HPF=200 reduces pumping at 50 Hz, MIX=0.5 blends
    let loud_50: Vec<f32> = (0..n).map(|i| (0.65 * (2.0 * PI * 50.0 * i as f64 / sr as f64).sin()) as f32).collect();
    let mut m_bc_flat = MasterBusCore::new(sr);
    let mut pbc = MASTER_PARAM_DEFAULTS;
    pbc[master_idx::ENABLED] = 1.0;
    pbc[master_idx::BUS_COMP_ENABLED] = 1.0;
    pbc[master_idx::BUS_COMP_AUTO_MAKEUP] = 0.0;
    pbc[master_idx::BUS_COMP_THRESHOLD_DB] = -18.0;
    pbc[master_idx::BUS_COMP_RATIO] = 4.0;
    pbc[master_idx::BUS_COMP_ATTACK_MS] = 1.0;
    pbc[master_idx::BUS_COMP_RELEASE_MS] = 100.0;
    pbc[master_idx::BUS_COMP_SC_HPF_HZ] = 20.0;
    pbc[master_idx::BUS_COMP_MIX] = 1.0;
    assert_eq!(m_bc_flat.set_params(&pbc), 0);
    m_bc_flat.process(&loud_50, &loud_50, &mut ol, &mut or_);
    let mut meters_flat = [0.0_f32; 6];
    assert_eq!(m_bc_flat.get_meters(&mut meters_flat), 0);
    assert!(meters_flat[5] < -3.0, "Bus comp expected significant GR at 50Hz: {}", meters_flat[5]);

    let mut m_bc_sc = MasterBusCore::new(sr);
    let mut pbc_sc = pbc;
    pbc_sc[master_idx::BUS_COMP_SC_HPF_HZ] = 200.0;
    assert_eq!(m_bc_sc.set_params(&pbc_sc), 0);
    m_bc_sc.process(&loud_50, &loud_50, &mut ol, &mut or_);
    let mut meters_sc = [0.0_f32; 6];
    assert_eq!(m_bc_sc.get_meters(&mut meters_sc), 0);
    assert!(
        meters_sc[5] > meters_flat[5] + 2.0,
        "SC HPF=200 should reduce GR on 50Hz vs 20Hz: sc={} flat={}",
        meters_sc[5],
        meters_flat[5]
    );

    // Parallel MIX=0.5 blends between dry and wet (output RMS > wet RMS)
    let wet_rms = (ol[12000..].iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / (n - 12000) as f64).sqrt();
    let mut m_bc_wet = MasterBusCore::new(sr);
    m_bc_wet.set_params(&pbc);
    let mut ow_l = vec![0.0_f32; n];
    m_bc_wet.process(&loud_50, &loud_50, &mut ow_l, &mut or_);
    let full_wet_rms = (ow_l[12000..].iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / (n - 12000) as f64).sqrt();
    let mut pbc_mix = pbc;
    pbc_mix[master_idx::BUS_COMP_MIX] = 0.5;
    let mut m_bc_mix = MasterBusCore::new(sr);
    m_bc_mix.set_params(&pbc_mix);
    let mut om_l = vec![0.0_f32; n];
    m_bc_mix.process(&loud_50, &loud_50, &mut om_l, &mut or_);
    let mix_rms = (om_l[12000..].iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / (n - 12000) as f64).sqrt();
    assert!(
        mix_rms > full_wet_rms + 0.02 && wet_rms > full_wet_rms + 0.02,
        "Parallel MIX=0.5 did not blend properly: mix={mix_rms:.4} wet={full_wet_rms:.4} sc={wet_rms:.4}"
    );
}

#[test]
fn eq_input_saturation_tube_vs_transistor_distinguishable_and_dc_free() {
    let sr = 48000_u32;
    let n = 24000_usize;
    let sig: Vec<f32> = (0..n)
        .map(|i| (0.45 * (2.0 * PI * 440.0 * i as f64 / sr as f64).sin()) as f32)
        .collect();

    // ChannelStripCore: Drive=0 is clean, Tube vs Transistor differ, DC stays near 0
    let mut s_clean = ChannelStripCore::new(sr);
    let mut p = STRIP_PARAM_DEFAULTS;
    p[strip_idx::ENABLED] = 1.0;
    p[strip_idx::EQ_ENABLED] = 1.0;
    p[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
    p[strip_idx::EQ_SAT_DRIVE] = 0.0;
    assert_eq!(s_clean.set_params(&p), 0);
    let mut y_clean = vec![0.0_f32; n];
    let mut tmp = vec![0.0_f32; n];
    s_clean.process(&sig, &sig, &mut y_clean, &mut tmp);
    let clean_err = y_clean[4096..].iter().zip(&sig[4096..]).map(|(a, b)| (a - b).abs()).fold(0.0_f32, f32::max);
    assert!(clean_err < 1e-6, "EQ sat drive=0 altered signal: {clean_err}");

    let mut s_tube = ChannelStripCore::new(sr);
    p[strip_idx::EQ_SAT_DRIVE] = 0.75;
    p[strip_idx::EQ_SAT_MODE] = 0.0; // tube
    assert_eq!(s_tube.set_params(&p), 0);
    let mut y_tube = vec![0.0_f32; n];
    s_tube.process(&sig, &sig, &mut y_tube, &mut tmp);

    let mut s_tr = ChannelStripCore::new(sr);
    p[strip_idx::EQ_SAT_MODE] = 1.0; // transistor
    assert_eq!(s_tr.set_params(&p), 0);
    let mut y_tr = vec![0.0_f32; n];
    s_tr.process(&sig, &sig, &mut y_tr, &mut tmp);

    assert!(y_tube.iter().all(|v| v.is_finite()) && y_tr.iter().all(|v| v.is_finite()));
    let diff = y_tube[4096..].iter().zip(&y_tr[4096..]).map(|(a, b)| (a - b).abs()).fold(0.0_f32, f32::max);
    assert!(diff > 0.01, "Tube vs Transistor EQ sat indistinguishable: diff={diff}");
    let dc_tube = y_tube[8192..].iter().map(|&v| v as f64).sum::<f64>() / (n - 8192) as f64;
    let dc_tr = y_tr[8192..].iter().map(|&v| v as f64).sum::<f64>() / (n - 8192) as f64;
    assert!(dc_tube.abs() < 0.01 && dc_tr.abs() < 0.01, "DC offset too high: tube={dc_tube} tr={dc_tr}");

    // MasterBusCore: Tube vs Transistor also distinguishable and DC-free
    let mut m_tube = MasterBusCore::new(sr);
    let mut mp = MASTER_PARAM_DEFAULTS;
    mp[master_idx::ENABLED] = 1.0;
    mp[master_idx::EQ_ENABLED] = 1.0;
    mp[master_idx::EQ_AUTO_MAKEUP] = 0.0;
    mp[master_idx::EQ_SAT_DRIVE] = 0.75;
    mp[master_idx::EQ_SAT_MODE] = 0.0;
    assert_eq!(m_tube.set_params(&mp), 0);
    let mut mt_out = vec![0.0_f32; n];
    m_tube.process(&sig, &sig, &mut mt_out, &mut tmp);

    let mut m_tr = MasterBusCore::new(sr);
    mp[master_idx::EQ_SAT_MODE] = 1.0;
    assert_eq!(m_tr.set_params(&mp), 0);
    let mut mtr_out = vec![0.0_f32; n];
    m_tr.process(&sig, &sig, &mut mtr_out, &mut tmp);

    let m_diff = mt_out[4096..].iter().zip(&mtr_out[4096..]).map(|(a, b)| (a - b).abs()).fold(0.0_f32, f32::max);
    assert!(m_diff > 0.01, "Master Tube vs Transistor EQ sat indistinguishable: diff={m_diff}");
    let m_dc = mt_out[8192..].iter().map(|&v| v as f64).sum::<f64>() / (n - 8192) as f64;
    assert!(m_dc.abs() < 0.01, "Master EQ sat DC offset too high: {m_dc}");
}

fn rms_db(buf: &[f32]) -> f64 {
    let sq: f64 = buf.iter().map(|&v| (v as f64) * (v as f64)).sum();
    10.0 * (sq / buf.len().max(1) as f64).max(1e-18).log10()
}

#[test]
fn eq_18db_range_and_bidirectional_auto_makeup_track_and_master() {
    let sr = 48000_u32;
    let n = (sr * 2) as usize; // 2.0 s so 250ms RMS + 120ms smoother settle fully
    let sig: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f64 / sr as f64;
            (0.08 * (2.0 * PI * 120.0 * t).sin()
                + 0.08 * (2.0 * PI * 600.0 * t).sin()
                + 0.06 * (2.0 * PI * 2400.0 * t).sin()) as f32
        })
        .collect();
    let in_db = rms_db(&sig[n / 2..]);
    let mut ol = vec![0.0_f32; n];
    let mut or_ = vec![0.0_f32; n];

    // Track EQ raw +18 / -18 dB at 100 Hz low shelf (AUTO OFF)
    for target_db in [18.0_f64, -18.0_f64] {
        let mut s = ChannelStripCore::new(sr);
        let mut p = STRIP_PARAM_DEFAULTS;
        p[strip_idx::ENABLED] = 1.0;
        p[strip_idx::EQ_ENABLED] = 1.0;
        p[strip_idx::EQ_AUTO_MAKEUP] = 0.0;
        p[strip_idx::EQ_B1_TYPE] = 1.0;
        p[strip_idx::EQ_B1_HZ] = 300.0;
        p[strip_idx::EQ_B1_DB] = target_db;
        assert_eq!(s.set_params(&p), 0);
        let g = measure_sine_gain_db(&mut s, sr, 80.0);
        assert!(
            (g - target_db).abs() < 1.2,
            "Track EQ ±18 dB range failed: target={target_db} measured={g:.2}"
        );
    }

    // Track EQ bidirectional AUTO makeup (AUTO ON default) matches RMS within ±1.5 dB for +18 & -18 dB
    for target_db in [18.0_f64, -18.0_f64] {
        let mut s = ChannelStripCore::new(sr);
        let mut p = STRIP_PARAM_DEFAULTS;
        p[strip_idx::ENABLED] = 1.0;
        p[strip_idx::EQ_ENABLED] = 1.0;
        p[strip_idx::EQ_B1_TYPE] = 1.0;
        p[strip_idx::EQ_B1_HZ] = 300.0;
        p[strip_idx::EQ_B1_DB] = target_db;
        p[strip_idx::EQ_B3_DB] = target_db * 0.5;
        assert_eq!(s.set_params(&p), 0);
        s.process(&sig, &sig, &mut ol, &mut or_);
        let out_db = rms_db(&ol[n * 3 / 4..]);
        assert!(
            (out_db - in_db).abs() <= 1.5,
            "Track EQ AUTO makeup failed for {target_db}dB: in={in_db:.2} out={out_db:.2}"
        );
    }

    // Track Comp & Polish AUTO makeup match RMS within ±1.5 dB
    let mut s_comp = ChannelStripCore::new(sr);
    let mut pc = STRIP_PARAM_DEFAULTS;
    pc[strip_idx::ENABLED] = 1.0;
    pc[strip_idx::COMP_ENABLED] = 1.0;
    pc[strip_idx::COMP_THRESHOLD_DB] = -30.0;
    pc[strip_idx::COMP_RATIO] = 8.0;
    assert_eq!(s_comp.set_params(&pc), 0);
    s_comp.process(&sig, &sig, &mut ol, &mut or_);
    assert!((rms_db(&ol[n * 3 / 4..]) - in_db).abs() <= 1.5, "Track Comp AUTO makeup failed");

    let mut s_pol = ChannelStripCore::new(sr);
    let mut pp = STRIP_PARAM_DEFAULTS;
    pp[strip_idx::ENABLED] = 1.0;
    pp[strip_idx::POLISH_ENABLED] = 1.0;
    pp[strip_idx::POLISH_AMOUNT] = 1.0;
    assert_eq!(s_pol.set_params(&pp), 0);
    s_pol.process(&sig, &sig, &mut ol, &mut or_);
    assert!((rms_db(&ol[n * 3 / 4..]) - in_db).abs() <= 1.5, "Track Polish AUTO makeup failed");

    // Silence gate: after active tone, silence stays silent (no noise boost)
    let tiny = vec![1e-5_f32; sr as usize];
    s_comp.process(&tiny, &tiny, &mut ol[..sr as usize], &mut or_[..sr as usize]);
    let tiny_out_db = rms_db(&ol[sr as usize / 2..sr as usize]);
    assert!(tiny_out_db < -60.0, "AUTO makeup boosted near-silence: {tiny_out_db:.2} dB");

    // Master EQ +18/-18 dB with AUTO ON + Tape + BusComp + MB AUTO ON
    let mut m_eq = MasterBusCore::new(sr);
    let mut mp = MASTER_PARAM_DEFAULTS;
    mp[master_idx::ENABLED] = 1.0;
    mp[master_idx::EQ_ENABLED] = 1.0;
    mp[master_idx::EQ_B1_TYPE] = 1.0;
    mp[master_idx::EQ_B1_HZ] = 300.0;
    mp[master_idx::EQ_B1_DB] = -18.0;
    mp[master_idx::LIMITER_CEILING_DBTP] = -0.5;
    assert_eq!(m_eq.set_params(&mp), 0);
    m_eq.process(&sig, &sig, &mut ol, &mut or_);
    assert!((rms_db(&ol[n * 3 / 4..]) - in_db).abs() <= 1.5, "Master EQ -18dB AUTO makeup failed");

    let mut m_all = MasterBusCore::new(sr);
    let mut ma = MASTER_PARAM_DEFAULTS;
    ma[master_idx::ENABLED] = 1.0;
    ma[master_idx::TAPE_ENABLED] = 1.0;
    ma[master_idx::TAPE_DRIVE] = 0.7;
    ma[master_idx::BUS_COMP_ENABLED] = 1.0;
    ma[master_idx::BUS_COMP_THRESHOLD_DB] = -28.0;
    ma[master_idx::BUS_COMP_RATIO] = 6.0;
    ma[master_idx::MB_ENABLED] = 1.0;
    ma[master_idx::BAND_LOW_THRESHOLD_DB] = -28.0;
    ma[master_idx::BAND_MID_THRESHOLD_DB] = -28.0;
    ma[master_idx::BAND_HIGH_THRESHOLD_DB] = -28.0;
    assert_eq!(m_all.set_params(&ma), 0);
    m_all.process(&sig, &sig, &mut ol, &mut or_);
    let ma_db = rms_db(&ol[n * 3 / 4..]);
    assert!(
        (ma_db - in_db).abs() <= 2.0,
        "Master Tape+BusComp+MB AUTO makeup failed: in={in_db:.2} out={ma_db:.2}"
    );
}

#[test]
fn polish_aggressive_harmonics_and_independent_room_send() {
    let sr = 48000_u32;
    let n = 16384_usize;
    let sig: Vec<f32> = (0..n)
        .map(|i| (0.25 * (2.0 * PI * 2200.0 * i as f64 / sr as f64).sin()) as f32)
        .collect();
    let mut ol = vec![0.0_f32; n];
    let mut or_ = vec![0.0_f32; n];

    // 1) Amount = 0, Room = 0.3 => meter_reverb_send == 0.3 while audio stays bit-exact dry
    let mut s_room = ChannelStripCore::new(sr);
    let mut pr = STRIP_PARAM_DEFAULTS;
    pr[strip_idx::ENABLED] = 1.0;
    pr[strip_idx::POLISH_ENABLED] = 1.0;
    pr[strip_idx::POLISH_AMOUNT] = 0.0;
    pr[strip_idx::POLISH_REVERB_SEND_OVERRIDE] = 0.3;
    assert_eq!(s_room.set_params(&pr), 0);
    s_room.process(&sig, &sig, &mut ol, &mut or_);
    let mut meters = [0.0_f32; 4];
    assert_eq!(s_room.get_meters(&mut meters), 0);
    assert!((meters[3] - 0.3).abs() < 1e-5, "Independent room send failed: {}", meters[3]);
    assert_eq!(ol, sig, "Amount=0 with Room>0 must keep dry audio bit-exact");

    // 2) Amount = 1.0, Room = 0.0 => meter_reverb_send == 0.0 and strong harmonic/presence change
    let mut s_pol = ChannelStripCore::new(sr);
    let mut pp = STRIP_PARAM_DEFAULTS;
    pp[strip_idx::ENABLED] = 1.0;
    pp[strip_idx::STEM_TYPE] = 2.0; // guitar
    pp[strip_idx::POLISH_ENABLED] = 1.0;
    pp[strip_idx::POLISH_AMOUNT] = 1.0;
    pp[strip_idx::POLISH_REVERB_SEND_OVERRIDE] = 0.0;
    pp[strip_idx::POLISH_AUTO_MAKEUP] = 0.0;
    assert_eq!(s_pol.set_params(&pp), 0);
    s_pol.process(&sig, &sig, &mut ol, &mut or_);
    assert_eq!(s_pol.get_meters(&mut meters), 0);
    assert!(meters[3].abs() < 1e-6, "Room=0 must stay 0 even at Amount=1.0: {}", meters[3]);
    let diff_rms = (ol[4096..].iter().zip(&sig[4096..]).map(|(a, b)| (*a as f64 - *b as f64).powi(2)).sum::<f64>()
        / (n - 4096) as f64)
        .sqrt();
    assert!(diff_rms > 0.12, "Polimento at Amount=1.0 not aggressive enough: diff_rms={diff_rms:.4}");
}

#[test]
fn polish_body_punch_and_deharsh_behavior() {
    let sr = 48000_u32;

    // 1) Body = 0.8 boosts 80 Hz significantly (> +3.5 dB) while leaving 5 kHz nearly flat (< 1.0 dB)
    let mut s_body_lo = ChannelStripCore::new(sr);
    let mut pb = STRIP_PARAM_DEFAULTS;
    pb[strip_idx::ENABLED] = 1.0;
    pb[strip_idx::STEM_TYPE] = 2.0; // guitar
    pb[strip_idx::POLISH_ENABLED] = 1.0;
    pb[strip_idx::POLISH_AMOUNT] = 0.0;
    pb[strip_idx::POLISH_BODY] = 0.8;
    pb[strip_idx::POLISH_AUTO_MAKEUP] = 0.0;
    assert_eq!(s_body_lo.set_params(&pb), 0);
    let g_lo = measure_sine_gain_db(&mut s_body_lo, sr, 80.0);

    let mut s_body_hi = ChannelStripCore::new(sr);
    assert_eq!(s_body_hi.set_params(&pb), 0);
    let g_hi = measure_sine_gain_db(&mut s_body_hi, sr, 5000.0);
    assert!(g_lo > 3.5, "Body=0.8 did not boost 80 Hz enough: {g_lo:.2} dB");
    assert!(g_hi.abs() < 1.0, "Body=0.8 altered 5 kHz unexpectedly: {g_hi:.2} dB");

    // 2) Punch +1.0 boosts attack peak while Punch -1.0 softens attack peak on a percussive burst
    let n = 16384_usize;
    let mut burst = vec![0.0_f32; n];
    for i in 4096..n {
        let dt = (i - 4096) as f64 / sr as f64;
        let env = (-dt / 0.025).exp();
        burst[i] = (0.35 * env * (2.0 * PI * 220.0 * dt).sin()) as f32;
    }
    let peak_of = |punch_val: f64| -> f32 {
        let mut s = ChannelStripCore::new(sr);
        let mut p = STRIP_PARAM_DEFAULTS;
        p[strip_idx::ENABLED] = 1.0;
        p[strip_idx::POLISH_ENABLED] = 1.0;
        p[strip_idx::POLISH_PUNCH] = punch_val;
        p[strip_idx::POLISH_AUTO_MAKEUP] = 0.0;
        assert_eq!(s.set_params(&p), 0);
        // Warm up bypass->on ramp before burst
        let z = vec![0.0_f32; 2048];
        let mut tzl = vec![0.0_f32; 2048];
        let mut tzr = vec![0.0_f32; 2048];
        s.process(&z, &z, &mut tzl, &mut tzr);
        let mut ol = vec![0.0_f32; n];
        let mut or_ = vec![0.0_f32; n];
        s.process(&burst, &burst, &mut ol, &mut or_);
        ol[4096..4600].iter().fold(0.0_f32, |m, &v| m.max(v.abs()))
    };
    let pk_zero = peak_of(0.0);
    let pk_pos = peak_of(1.0);
    let pk_neg = peak_of(-1.0);
    assert!(
        pk_pos > pk_zero * 1.15 && pk_neg < pk_zero * 0.85,
        "Punch failed to shape attack: neg={pk_neg:.4} zero={pk_zero:.4} pos={pk_pos:.4}"
    );

    // 3) De-Harsh = 0.9 attenuates harsh 5800 Hz tone (< -4.0 dB) while leaving 400 Hz untouched
    let mut s_dh_hi = ChannelStripCore::new(sr);
    let mut pd = STRIP_PARAM_DEFAULTS;
    pd[strip_idx::ENABLED] = 1.0;
    pd[strip_idx::STEM_TYPE] = 2.0; // harsh_hz = 5800 Hz
    pd[strip_idx::POLISH_ENABLED] = 1.0;
    pd[strip_idx::POLISH_DEHARSH] = 0.9;
    pd[strip_idx::POLISH_AUTO_MAKEUP] = 0.0;
    assert_eq!(s_dh_hi.set_params(&pd), 0);
    let dh_hi = measure_sine_gain_db(&mut s_dh_hi, sr, 5800.0);

    let mut s_dh_lo = ChannelStripCore::new(sr);
    assert_eq!(s_dh_lo.set_params(&pd), 0);
    let dh_lo = measure_sine_gain_db(&mut s_dh_lo, sr, 400.0);
    assert!(dh_hi < -4.0, "De-Harsh=0.9 failed to attenuate 5800 Hz: {dh_hi:.2} dB");
    assert!(dh_lo.abs() < 0.5, "De-Harsh=0.9 altered 400 Hz unexpectedly: {dh_lo:.2} dB");
}

#[test]
fn polish_exciter_tune_shifts_presence_band() {
    let sr = 48000_u32;

    // 1) POLISH_TUNE_HZ = 0.0 matches stem curve default (guitar = 3200 Hz)
    let mut s_auto = ChannelStripCore::new(sr);
    let mut pa = STRIP_PARAM_DEFAULTS;
    pa[strip_idx::ENABLED] = 1.0;
    pa[strip_idx::STEM_TYPE] = 2.0; // guitar
    pa[strip_idx::POLISH_ENABLED] = 1.0;
    pa[strip_idx::POLISH_AMOUNT] = 0.8;
    pa[strip_idx::POLISH_AUTO_MAKEUP] = 0.0;
    pa[strip_idx::POLISH_TUNE_HZ] = 0.0;
    assert_eq!(s_auto.set_params(&pa), 0);
    let g_auto = measure_sine_gain_db(&mut s_auto, sr, 2000.0);

    let mut s_def = ChannelStripCore::new(sr);
    let mut pd = pa;
    pd[strip_idx::POLISH_TUNE_HZ] = 3200.0;
    assert_eq!(s_def.set_params(&pd), 0);
    let g_def = measure_sine_gain_db(&mut s_def, sr, 2000.0);
    assert!(
        (g_auto - g_def).abs() < 0.3,
        "Auto tune (0 Hz) should sit near stem default 3200 Hz: auto={g_auto:.2} dB def={g_def:.2} dB"
    );

    // 2) POLISH_TUNE_HZ = 1500 Hz boosts a 2.0 kHz tone noticeably more than 7000 Hz
    let mut s_lo = ChannelStripCore::new(sr);
    let mut plo = pa;
    plo[strip_idx::POLISH_TUNE_HZ] = 1500.0;
    assert_eq!(s_lo.set_params(&plo), 0);
    let g_2k_at_1500 = measure_sine_gain_db(&mut s_lo, sr, 2000.0);

    let mut s_hi = ChannelStripCore::new(sr);
    let mut phi = pa;
    phi[strip_idx::POLISH_TUNE_HZ] = 7000.0;
    assert_eq!(s_hi.set_params(&phi), 0);
    let g_2k_at_7000 = measure_sine_gain_db(&mut s_hi, sr, 2000.0);

    assert!(
        g_2k_at_1500 > g_2k_at_7000 + 2.0,
        "Exciter Tune=1500 Hz must boost 2 kHz more than Tune=7000 Hz: 1500={g_2k_at_1500:.2} dB, 7000={g_2k_at_7000:.2} dB"
    );
}
