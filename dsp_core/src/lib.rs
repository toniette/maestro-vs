pub mod channel_strip;
pub mod contract;
pub mod filters;
pub mod master_bus;
pub mod room_ir;

use std::alloc::{alloc, dealloc, Layout};
use std::slice;

use channel_strip::ChannelStripCore;
use contract::DSP_ABI_VERSION;
use master_bus::MasterBusCore;

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn ffi_guard<T, F: FnOnce() -> T + std::panic::UnwindSafe>(fallback: T, f: F) -> T {
    std::panic::catch_unwind(f).unwrap_or(fallback)
}

#[cfg(target_arch = "wasm32")]
#[inline]
fn ffi_guard<T, F: FnOnce() -> T>(fallback: T, f: F) -> T {
    let _ = fallback;
    f()
}

#[inline]
fn ranges_overlap<T>(a: *const T, b: *const T, len: usize) -> bool {
    if len == 0 {
        return false;
    }
    let Some(bytes) = len.checked_mul(std::mem::size_of::<T>()) else {
        return true;
    };
    let a_start = a as usize;
    let b_start = b as usize;
    let Some(a_end) = a_start.checked_add(bytes) else {
        return true;
    };
    let Some(b_end) = b_start.checked_add(bytes) else {
        return true;
    };
    a_start < b_end && b_start < a_end
}

#[no_mangle]
pub extern "C" fn maestro_dsp_abi_version() -> u32 {
    DSP_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn maestro_alloc(bytes: usize) -> *mut u8 {
    if bytes == 0 {
        return std::ptr::null_mut();
    }
    let align = 8;
    let Ok(layout) = Layout::from_size_align(bytes, align) else {
        return std::ptr::null_mut();
    };
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn maestro_free(ptr: *mut u8, bytes: usize) {
    if ptr.is_null() || bytes == 0 {
        return;
    }
    let align = 8;
    if let Ok(layout) = Layout::from_size_align(bytes, align) {
        unsafe { dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn maestro_room_ir_frame_count(sample_rate: u32) -> usize {
    room_ir::room_ir_frame_count(sample_rate)
}

#[no_mangle]
pub extern "C" fn maestro_room_ir_generate(
    sample_rate: u32,
    out_l: *mut f32,
    out_r: *mut f32,
    max_frames: usize,
) -> usize {
    if out_l.is_null() || out_r.is_null() || max_frames == 0 || ranges_overlap(out_l, out_r, max_frames) {
        return 0;
    }
    ffi_guard(0, || unsafe {
        let l = slice::from_raw_parts_mut(out_l, max_frames);
        let r = slice::from_raw_parts_mut(out_r, max_frames);
        room_ir::generate_room_ir(sample_rate, l, r)
    })
}

#[no_mangle]
pub extern "C" fn maestro_strip_new(sample_rate: u32) -> *mut ChannelStripCore {
    ffi_guard(std::ptr::null_mut(), || {
        Box::into_raw(Box::new(ChannelStripCore::new(sample_rate)))
    })
}

#[no_mangle]
pub extern "C" fn maestro_strip_free(ptr: *mut ChannelStripCore) {
    if !ptr.is_null() {
        let _ = ffi_guard((), || unsafe { drop(Box::from_raw(ptr)) });
    }
}

#[no_mangle]
pub extern "C" fn maestro_strip_reset(ptr: *mut ChannelStripCore) {
    if !ptr.is_null() {
        let _ = ffi_guard((), || unsafe { (*ptr).reset() });
    }
}

#[no_mangle]
pub extern "C" fn maestro_strip_set_params(
    ptr: *mut ChannelStripCore,
    params: *const f64,
    len: usize,
) -> i32 {
    if ptr.is_null() || params.is_null() {
        return -1;
    }
    ffi_guard(-3, || unsafe {
        let slice = slice::from_raw_parts(params, len);
        (*ptr).set_params(slice)
    })
}

#[no_mangle]
pub extern "C" fn maestro_strip_process(
    ptr: *mut ChannelStripCore,
    in_l: *const f32,
    in_r: *const f32,
    out_l: *mut f32,
    out_r: *mut f32,
    frames: usize,
) -> i32 {
    if ptr.is_null() || in_l.is_null() || in_r.is_null() || out_l.is_null() || out_r.is_null() {
        return -1;
    }
    if frames == 0 {
        return 0;
    }
    if ranges_overlap(out_l, out_r, frames)
        || ranges_overlap(in_l, out_l, frames)
        || ranges_overlap(in_l, out_r, frames)
        || ranges_overlap(in_r, out_l, frames)
        || ranges_overlap(in_r, out_r, frames)
    {
        return -1;
    }
    ffi_guard(-3, || unsafe {
        let il = slice::from_raw_parts(in_l, frames);
        let ir = slice::from_raw_parts(in_r, frames);
        let ol = slice::from_raw_parts_mut(out_l, frames);
        let or = slice::from_raw_parts_mut(out_r, frames);
        (*ptr).process(il, ir, ol, or);
        0
    })
}

#[no_mangle]
pub extern "C" fn maestro_strip_get_meters(
    ptr: *const ChannelStripCore,
    out: *mut f32,
    len: usize,
) -> i32 {
    if ptr.is_null() || out.is_null() {
        return -1;
    }
    ffi_guard(-3, || unsafe {
        let sl = slice::from_raw_parts_mut(out, len);
        (*ptr).get_meters(sl)
    })
}

#[no_mangle]
pub extern "C" fn maestro_master_new(sample_rate: u32) -> *mut MasterBusCore {
    ffi_guard(std::ptr::null_mut(), || {
        Box::into_raw(Box::new(MasterBusCore::new(sample_rate)))
    })
}

#[no_mangle]
pub extern "C" fn maestro_master_free(ptr: *mut MasterBusCore) {
    if !ptr.is_null() {
        let _ = ffi_guard((), || unsafe { drop(Box::from_raw(ptr)) });
    }
}

#[no_mangle]
pub extern "C" fn maestro_master_reset(ptr: *mut MasterBusCore) {
    if !ptr.is_null() {
        let _ = ffi_guard((), || unsafe { (*ptr).reset() });
    }
}

#[no_mangle]
pub extern "C" fn maestro_master_latency_samples(ptr: *const MasterBusCore) -> u32 {
    if ptr.is_null() {
        return 0;
    }
    ffi_guard(0, || unsafe { (*ptr).latency_samples() })
}

#[no_mangle]
pub extern "C" fn maestro_master_set_params(
    ptr: *mut MasterBusCore,
    params: *const f64,
    len: usize,
) -> i32 {
    if ptr.is_null() || params.is_null() {
        return -1;
    }
    ffi_guard(-3, || unsafe {
        let slice = slice::from_raw_parts(params, len);
        (*ptr).set_params(slice)
    })
}

#[no_mangle]
pub extern "C" fn maestro_master_process(
    ptr: *mut MasterBusCore,
    in_l: *const f32,
    in_r: *const f32,
    out_l: *mut f32,
    out_r: *mut f32,
    frames: usize,
) -> i32 {
    if ptr.is_null() || in_l.is_null() || in_r.is_null() || out_l.is_null() || out_r.is_null() {
        return -1;
    }
    if frames == 0 {
        return 0;
    }
    if ranges_overlap(out_l, out_r, frames)
        || ranges_overlap(in_l, out_l, frames)
        || ranges_overlap(in_l, out_r, frames)
        || ranges_overlap(in_r, out_l, frames)
        || ranges_overlap(in_r, out_r, frames)
    {
        return -1;
    }
    ffi_guard(-3, || unsafe {
        let il = slice::from_raw_parts(in_l, frames);
        let ir = slice::from_raw_parts(in_r, frames);
        let ol = slice::from_raw_parts_mut(out_l, frames);
        let or = slice::from_raw_parts_mut(out_r, frames);
        (*ptr).process(il, ir, ol, or);
        0
    })
}

#[no_mangle]
pub extern "C" fn maestro_master_get_meters(
    ptr: *const MasterBusCore,
    out: *mut f32,
    len: usize,
) -> i32 {
    if ptr.is_null() || out.is_null() {
        return -1;
    }
    ffi_guard(-3, || unsafe {
        let sl = slice::from_raw_parts_mut(out, len);
        (*ptr).get_meters(sl)
    })
}
