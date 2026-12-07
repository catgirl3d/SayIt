//! 录音期间静音系统输出（默认扬声器）——防止外放的声音被麦克风回采。
//!
//! 只在采集期间静音，松开热键立即恢复到用户原本的静音状态：
//! - `mute_system_output`：记录当前默认输出设备的静音状态，然后静音。
//! - `restore_system_output`：恢复到之前记录的状态（若用户本来就是静音，则保持静音）。
//!
//! 用「保存/恢复原状态」而非「无脑取消静音」，避免录完后把用户原本的静音误开成有声。

use serde::Serialize;

#[cfg(windows)]
use once_cell::sync::Lazy;
#[cfg(windows)]
use std::sync::Mutex;

/// 查询麦克风静音状态的结果。
/// - `matched`：是否成功定位到目标设备（默认设备总能定位；指定设备需按名字唯一匹配到）。
///   为 false 时前端不应据此判定，应退回基于音频信号的检测。
/// - `muted`：目标设备在系统层面是否被静音。
#[derive(Debug, Clone, Serialize)]
pub struct MicMuteState {
    pub matched: bool,
    pub muted: bool,
}

/// An active Windows capture endpoint and the two roles needed by the renderer's routing rule.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureEndpoint {
    pub name: String,
    pub enumerator: String,
    pub is_virtual: bool,
    pub is_default: bool,
    pub is_default_communications: bool,
}

/// 保存的「静音前的原始状态」。None 表示当前未处于我们施加的静音中。
#[cfg(windows)]
static SAVED_MUTE_STATE: Lazy<Mutex<Option<bool>>> = Lazy::new(|| Mutex::new(None));

/// 获取默认渲染端点（扬声器）的音量控制接口，并在其上执行闭包。
#[cfg(windows)]
unsafe fn with_endpoint_volume<F, R>(f: F) -> Result<R, String>
where
    F: FnOnce(&windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume) -> Result<R, String>,
{
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        IMMDeviceEnumerator, MMDeviceEnumerator, eConsole, eRender,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance,
        CoInitializeEx, CoUninitialize,
    };

    let co_init_result = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let need_co_uninit = co_init_result.is_ok();

    let result = (|| -> Result<R, String> {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance MMDeviceEnumerator: {}", e))?;

        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|e| format!("GetDefaultAudioEndpoint: {}", e))?;

        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("Activate IAudioEndpointVolume: {}", e))?;

        f(&endpoint)
    })();

    if need_co_uninit {
        CoUninitialize();
    }

    result
}

/// 记录当前默认输出设备静音状态并将其静音。
/// 返回 true 表示已处理（Windows），false 表示非 Windows 平台跳过。
#[tauri::command]
pub fn mute_system_output() -> Result<bool, String> {
    #[cfg(windows)]
    unsafe {
        with_endpoint_volume(|ep| {
            let was_muted = ep
                .GetMute()
                .map_err(|e| format!("GetMute: {}", e))?
                .as_bool();

            // 仅在首次静音时保存原状态，避免重复调用覆盖真实原值
            {
                let mut saved = SAVED_MUTE_STATE.lock().unwrap();
                if saved.is_none() {
                    *saved = Some(was_muted);
                }
            }

            if !was_muted {
                ep.SetMute(true, std::ptr::null())
                    .map_err(|e| format!("SetMute(true): {}", e))?;
            }

            crate::logging::write_log_line(&format!(
                "[RUST] [audio_mute] muted output (prev_muted={})",
                was_muted
            ));
            Ok(true)
        })
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// 恢复到 `mute_system_output` 之前记录的静音状态。
/// 若没有记录（未曾静音），则不做任何操作。
#[tauri::command]
pub fn restore_system_output() -> Result<bool, String> {
    #[cfg(windows)]
    unsafe {
        let saved = {
            let mut s = SAVED_MUTE_STATE.lock().unwrap();
            s.take()
        };

        match saved {
            Some(prev) => with_endpoint_volume(|ep| {
                ep.SetMute(
                    windows::Win32::Foundation::BOOL::from(prev),
                    std::ptr::null(),
                )
                .map_err(|e| format!("SetMute restore: {}", e))?;
                crate::logging::write_log_line(&format!(
                    "[RUST] [audio_mute] restored output (mute={})",
                    prev
                ));
                Ok(true)
            }),
            None => Ok(false),
        }
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

// ─────────────────────────────────────────────────────────────────────────
// 麦克风静音状态查询
// ─────────────────────────────────────────────────────────────────────────

/// Chromium appends the USB hardware ID, e.g. ` (03f0:089d)`, to the labels of USB
/// microphones; Windows endpoint friendly names do not carry it. Only an exact
/// `(vvvv:pppp)` tail (four hex digits, a colon, four hex digits) is removed, so a
/// regular parenthesized device name stays intact.
fn strip_usb_hardware_id(name: &str) -> &str {
    let name = name.trim_end();
    let Some(open) = name.rfind('(') else {
        return name;
    };
    let Some(inner) = name[open + 1..].strip_suffix(')') else {
        return name;
    };
    let id = inner.as_bytes();
    let is_vendor_product_id = id.len() == 9
        && id[4] == b':'
        && id[..4]
            .iter()
            .chain(&id[5..])
            .all(|byte| byte.is_ascii_hexdigit());
    if is_vendor_product_id {
        name[..open].trim_end()
    } else {
        name
    }
}

/// Browsers prefix default device names with Default/Communications and append the USB
/// hardware ID to USB microphones; Windows endpoint friendly names carry neither. Normalize
/// the name only to locate the endpoint this run opened; the result does not take part in
/// the muted/not-muted decision.
pub(crate) fn normalize_mic_label(label: &str) -> String {
    let trimmed = label.trim();
    let lower = trimmed.to_lowercase();
    let without_route_prefix = ["default", "communications", "默认值", "默认", "通信"]
        .iter()
        .find_map(|prefix| {
            let prefix_lower = prefix.to_lowercase();
            lower.starts_with(&prefix_lower).then(|| {
                trimmed[prefix.len()..].trim_start_matches(|c: char| {
                    c.is_whitespace() || matches!(c, '-' | '–' | '—' | ':')
                })
            })
        })
        .unwrap_or(trimmed);

    strip_usb_hardware_id(without_route_prefix)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

#[cfg(windows)]
pub(crate) unsafe fn get_device_friendly_name(
    device: &windows::Win32::Media::Audio::IMMDevice,
) -> Result<String, String> {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;

    get_device_string_property(
        device,
        &PKEY_Device_FriendlyName,
        "PKEY_Device_FriendlyName",
    )
}

#[cfg(windows)]
pub(crate) unsafe fn get_device_enumerator_name(
    device: &windows::Win32::Media::Audio::IMMDevice,
) -> Result<String, String> {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_EnumeratorName;

    get_device_string_property(
        device,
        &PKEY_Device_EnumeratorName,
        "PKEY_Device_EnumeratorName",
    )
}

#[cfg(windows)]
unsafe fn get_device_string_property(
    device: &windows::Win32::Media::Audio::IMMDevice,
    key: &windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY,
    property_name: &str,
) -> Result<String, String> {
    use windows::Win32::System::Com::StructuredStorage::{
        PropVariantClear, PropVariantToStringAlloc,
    };
    use windows::Win32::System::Com::{CoTaskMemFree, STGM_READ};

    let store = device
        .OpenPropertyStore(STGM_READ)
        .map_err(|e| format!("OpenPropertyStore: {}", e))?;
    let mut value = store
        .GetValue(key)
        .map_err(|e| format!("GetValue({}): {}", property_name, e))?;

    let name_result = (|| -> Result<String, String> {
        let ptr = PropVariantToStringAlloc(&value)
            .map_err(|e| format!("PropVariantToStringAlloc({}): {}", property_name, e))?;
        let text = ptr
            .to_string()
            .map_err(|e| format!("{} to_string: {}", property_name, e));
        CoTaskMemFree(Some(ptr.0.cast()));
        text
    })();
    let clear_result = PropVariantClear(&mut value).map_err(|e| format!("PropVariantClear: {}", e));
    clear_result?;
    name_result
}

#[cfg(windows)]
fn is_root_enumerator(name: &str) -> bool {
    name.trim().eq_ignore_ascii_case("ROOT")
}

#[cfg(windows)]
pub(crate) unsafe fn get_device_id(
    device: &windows::Win32::Media::Audio::IMMDevice,
) -> Result<String, String> {
    use windows::Win32::System::Com::CoTaskMemFree;

    let ptr = device
        .GetId()
        .map_err(|e| format!("IMMDevice.GetId: {}", e))?;
    let result = ptr
        .to_string()
        .map_err(|e| format!("IMMDevice.GetId to_string: {}", e));
    CoTaskMemFree(Some(ptr.0.cast()));
    result
}

#[cfg(windows)]
unsafe fn query_capture_endpoints() -> Result<Vec<CaptureEndpoint>, String> {
    use windows::Win32::Media::Audio::{
        DEVICE_STATE_ACTIVE, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, eCapture,
        eCommunications, eConsole,
    };
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize,
    };

    let co_init_result = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let need_co_uninit = co_init_result.is_ok();
    let result = (|| -> Result<Vec<CaptureEndpoint>, String> {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance MMDeviceEnumerator: {}", e))?;
        let devices = enumerator
            .EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)
            .map_err(|e| format!("EnumAudioEndpoints(eCapture): {}", e))?;
        let count = devices
            .GetCount()
            .map_err(|e| format!("IMMDeviceCollection.GetCount: {}", e))?;
        let default_id = match enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) {
            Ok(device) => get_device_id(&device).ok(),
            Err(error) => {
                crate::logging::write_log_line(&format!(
                    "[RUST] [audio_mute] eConsole default endpoint unavailable: {}",
                    error
                ));
                None
            }
        };
        let communications_id = match enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications)
        {
            Ok(device) => get_device_id(&device).ok(),
            Err(error) => {
                crate::logging::write_log_line(&format!(
                    "[RUST] [audio_mute] eCommunications default endpoint unavailable: {}",
                    error
                ));
                None
            }
        };

        let mut endpoints = Vec::with_capacity(count as usize);
        for index in 0..count {
            let device: IMMDevice = devices
                .Item(index)
                .map_err(|e| format!("IMMDeviceCollection.Item({}): {}", index, e))?;
            let id = get_device_id(&device)?;
            let name = get_device_friendly_name(&device).map_err(|error| {
                crate::logging::write_log_line(&format!(
                    "[RUST] [audio_mute] capture endpoint name unavailable: {}",
                    error
                ));
                error
            })?;
            let enumerator_name = match get_device_enumerator_name(&device) {
                Ok(value) => value,
                Err(error) => {
                    crate::logging::write_log_line(&format!(
                        "[RUST] [audio_mute] capture endpoint enumerator unavailable: {}",
                        error
                    ));
                    String::new()
                }
            };
            endpoints.push(CaptureEndpoint {
                name,
                is_virtual: is_root_enumerator(&enumerator_name),
                enumerator: enumerator_name,
                is_default: default_id.as_deref() == Some(id.as_str()),
                is_default_communications: communications_id.as_deref() == Some(id.as_str()),
            });
        }
        Ok(endpoints)
    })();

    if need_co_uninit {
        CoUninitialize();
    }

    result
}

/// List active Windows capture endpoints. A failed query returns an empty list so the renderer
/// keeps the existing system-default behavior instead of inventing a device choice.
#[tauri::command]
pub fn list_capture_endpoints() -> Vec<CaptureEndpoint> {
    #[cfg(windows)]
    unsafe {
        match query_capture_endpoints() {
            Ok(endpoints) => endpoints,
            Err(error) => {
                crate::logging::write_log_line(&format!(
                    "[RUST] [audio_mute] list_capture_endpoints failed: {}",
                    error
                ));
                Vec::new()
            }
        }
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// 查询采集设备的静音状态。
///
/// 前端传入 getUserMedia 实际打开的 MediaStreamTrack.label。这里枚举 Windows 采集端点，
/// 按规范化后的友好名唯一匹配，再读取该端点真实的 IAudioEndpointVolume::GetMute 状态。
/// 找不到或出现同名多个端点时返回 matched=false，绝不猜测静音。
#[cfg(windows)]
unsafe fn query_mic_mute(label: Option<&str>) -> Result<MicMuteState, String> {
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        DEVICE_STATE_ACTIVE, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, eCapture, eConsole,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance,
        CoInitializeEx, CoUninitialize,
    };

    let co_init_result = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let need_co_uninit = co_init_result.is_ok();

    let result = (|| -> Result<MicMuteState, String> {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance MMDeviceEnumerator: {}", e))?;

        let device: IMMDevice =
            if let Some(target_label) = label.map(str::trim).filter(|s| !s.is_empty()) {
                let target = normalize_mic_label(target_label);
                let devices = enumerator
                    .EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)
                    .map_err(|e| format!("EnumAudioEndpoints(eCapture): {}", e))?;
                let count = devices
                    .GetCount()
                    .map_err(|e| format!("IMMDeviceCollection.GetCount: {}", e))?;
                let mut matched: Option<IMMDevice> = None;

                for index in 0..count {
                    let candidate = devices
                        .Item(index)
                        .map_err(|e| format!("IMMDeviceCollection.Item({}): {}", index, e))?;
                    let friendly_name = match get_device_friendly_name(&candidate) {
                        Ok(name) => name,
                        Err(_) => continue,
                    };
                    if normalize_mic_label(&friendly_name) != target {
                        continue;
                    }
                    if matched.is_some() {
                        // 同名设备无法可靠区分；宁可回退信号检测，也不查询错端点。
                        return Ok(MicMuteState {
                            matched: false,
                            muted: false,
                        });
                    }
                    matched = Some(candidate);
                }

                match matched {
                    Some(device) => device,
                    None => {
                        return Ok(MicMuteState {
                            matched: false,
                            muted: false,
                        });
                    }
                }
            } else {
                enumerator
                    .GetDefaultAudioEndpoint(eCapture, eConsole)
                    .map_err(|e| format!("GetDefaultAudioEndpoint(eCapture): {}", e))?
            };

        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("Activate IAudioEndpointVolume: {}", e))?;
        let muted = endpoint
            .GetMute()
            .map_err(|e| format!("GetMute: {}", e))?
            .as_bool();
        Ok(MicMuteState {
            matched: true,
            muted,
        })
    })();

    if need_co_uninit {
        CoUninitialize();
    }

    result
}

/// 查询麦克风是否被系统静音。
/// `device_label`：本次 MediaStreamTrack 实际打开的设备名；传 None/空才回退查询系统默认麦克风。
/// 返回 `matched=false` 时表示无法可靠定位设备（如选了特定设备但同名多个），前端应退回信号检测。
#[tauri::command]
pub fn get_mic_mute_state(device_label: Option<String>) -> MicMuteState {
    #[cfg(windows)]
    unsafe {
        match query_mic_mute(device_label.as_deref()) {
            Ok(state) => state,
            Err(e) => {
                crate::logging::write_log_line(&format!(
                    "[RUST] [audio_mute] get_mic_mute_state failed: {}",
                    e
                ));
                MicMuteState {
                    matched: false,
                    muted: false,
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = device_label;
        MicMuteState {
            matched: false,
            muted: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_mic_label;

    #[test]
    fn browser_route_prefix_does_not_change_endpoint_identity() {
        assert_eq!(
            normalize_mic_label("Default - Headset Microphone (Plantronics Blackwire 5220 Series)"),
            normalize_mic_label("Headset Microphone (Plantronics Blackwire 5220 Series)")
        );
        assert_eq!(
            normalize_mic_label("Communications: USB Microphone"),
            "usb microphone"
        );
    }

    #[test]
    fn ordinary_device_name_is_preserved_for_matching() {
        assert_eq!(normalize_mic_label("  Studio   Mic  "), "studio mic");
        assert_eq!(
            normalize_mic_label("Microphone (High Definition Audio Device)"),
            "microphone (high definition audio device)"
        );
    }

    #[test]
    fn usb_hardware_id_suffix_does_not_change_endpoint_identity() {
        assert_eq!(
            normalize_mic_label("Default - Microphone (HyperX Cloud III) (03f0:089d)"),
            normalize_mic_label("Microphone (HyperX Cloud III)")
        );
        assert_eq!(
            normalize_mic_label("Microphone (HyperX Cloud III) (03F0:089D)"),
            "microphone (hyperx cloud iii)"
        );
    }

    #[test]
    fn tail_that_is_not_a_usb_hardware_id_is_kept() {
        assert_eq!(normalize_mic_label("USB Mic (ab:12)"), "usb mic (ab:12)");
        assert_eq!(
            normalize_mic_label("USB Mic (03f0:089z)"),
            "usb mic (03f0:089z)"
        );
    }

    #[cfg(windows)]
    #[test]
    fn only_the_root_enumerator_is_virtual() {
        assert!(super::is_root_enumerator("root"));
        assert!(super::is_root_enumerator(" ROOT "));
        assert!(!super::is_root_enumerator("MMDEVAPI"));
    }
}
