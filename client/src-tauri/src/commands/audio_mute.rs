//! Mutes the system output (the default speakers) while recording to stop
//! speaker sound from leaking into the microphone.
//!
//! Output is muted only during capture and restored to the user's original mute
//! state as soon as the hotkey is released:
//! - `mute_system_output`: remembers the current default output device's mute
//!   state, then mutes it.
//! - `restore_system_output`: restores the state recorded before muting (a
//!   device the user had already muted stays muted).
//!
//! Saving and restoring the original state instead of blindly unmuting avoids
//! turning the user's intentional mute into audible output after a recording.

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

/// The device we muted and the mute state it had before.
#[derive(Debug)]
struct MutedOutput {
    device_id: String,
    was_muted: bool,
}

/// Mutes one output device at a time and remembers how to undo it.
#[derive(Debug, Default)]
struct OutputMute {
    /// None while none of our mutes is active.
    muted: Option<MutedOutput>,
}

/// The Windows-facing operations needed by `OutputMute`; unit tests substitute
/// an in-memory implementation.
trait OutputDevices {
    fn default_device_id(&self) -> Result<String, String>;
    fn get_mute(&self, device_id: &str) -> Result<bool, String>;
    fn set_mute(&self, device_id: &str, muted: bool) -> Result<(), String>;
}

impl OutputMute {
    fn mute(&mut self, devices: &impl OutputDevices) -> Result<bool, String> {
        // Keep the original state while our mute is active; repeated calls must
        // not overwrite it.
        if self.muted.is_some() {
            return Ok(true);
        }
        let device_id = devices.default_device_id()?;
        let was_muted = devices.get_mute(&device_id)?;
        if !was_muted {
            devices.set_mute(&device_id, true)?;
        }
        // Remember the state only after the device was muted, so a failed mute
        // leaves nothing to restore.
        self.muted = Some(MutedOutput {
            device_id,
            was_muted,
        });

        crate::logging::write_log_line(&format!(
            "[RUST] [audio_mute] muted output (prev_muted={})",
            was_muted
        ));
        Ok(true)
    }

    fn restore(&mut self, devices: &impl OutputDevices) -> Result<bool, String> {
        let Some(saved) = self.muted.take() else {
            return Ok(false);
        };
        // Restore the device that was actually muted, even if the default
        // output changed while the recording was running.
        devices.set_mute(&saved.device_id, saved.was_muted)?;
        crate::logging::write_log_line(&format!(
            "[RUST] [audio_mute] restored output (mute={})",
            saved.was_muted
        ));
        Ok(true)
    }
}

#[cfg(windows)]
static OUTPUT_MUTE: Lazy<Mutex<OutputMute>> = Lazy::new(|| Mutex::new(OutputMute::default()));

/// Windows implementation that resolves output endpoints by device id so a
/// restore targets the device that was actually muted, not a new default.
#[cfg(windows)]
struct WindowsOutputDevices {
    enumerator: windows::Win32::Media::Audio::IMMDeviceEnumerator,
}

#[cfg(windows)]
impl WindowsOutputDevices {
    unsafe fn endpoint(
        &self,
        device_id: &str,
    ) -> Result<windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume, String> {
        use windows::Win32::System::Com::CLSCTX_ALL;
        use windows::core::HSTRING;

        let device = self
            .enumerator
            .GetDevice(&HSTRING::from(device_id))
            .map_err(|e| format!("IMMDeviceEnumerator.GetDevice: {}", e))?;
        device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("Activate IAudioEndpointVolume: {}", e))
    }
}

#[cfg(windows)]
impl OutputDevices for WindowsOutputDevices {
    fn default_device_id(&self) -> Result<String, String> {
        use windows::Win32::Media::Audio::{eConsole, eRender};

        unsafe {
            let device = self
                .enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|e| format!("GetDefaultAudioEndpoint: {}", e))?;
            get_device_id(&device)
        }
    }

    fn get_mute(&self, device_id: &str) -> Result<bool, String> {
        unsafe {
            let endpoint = self.endpoint(device_id)?;
            let muted = endpoint.GetMute().map_err(|e| format!("GetMute: {}", e))?;
            Ok(muted.as_bool())
        }
    }

    fn set_mute(&self, device_id: &str, muted: bool) -> Result<(), String> {
        unsafe {
            let endpoint = self.endpoint(device_id)?;
            endpoint
                .SetMute(
                    windows::Win32::Foundation::BOOL::from(muted),
                    std::ptr::null(),
                )
                .map_err(|e| format!("SetMute: {}", e))
        }
    }
}

/// Creates the output-device accessor on the calling thread with the COM
/// apartment initialized for the duration of the operation.
#[cfg(windows)]
unsafe fn with_output_devices<F, R>(f: F) -> Result<R, String>
where
    F: FnOnce(&WindowsOutputDevices) -> Result<R, String>,
{
    use windows::Win32::Media::Audio::{IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize,
    };

    let co_init_result = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    let need_co_uninit = co_init_result.is_ok();

    let result = (|| -> Result<R, String> {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance MMDeviceEnumerator: {}", e))?;
        f(&WindowsOutputDevices { enumerator })
    })();

    if need_co_uninit {
        CoUninitialize();
    }

    result
}

/// Mutes the current default output device and remembers its original state.
/// Returns true when handled on Windows, or false when skipped on other platforms.
#[tauri::command]
pub fn mute_system_output() -> Result<bool, String> {
    #[cfg(windows)]
    unsafe {
        let mut output = OUTPUT_MUTE.lock().unwrap();
        with_output_devices(|devices| output.mute(devices))
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// Restores the state remembered by `mute_system_output`. Does nothing when no
/// mute was applied.
#[tauri::command]
pub fn restore_system_output() -> Result<bool, String> {
    #[cfg(windows)]
    unsafe {
        let mut output = OUTPUT_MUTE.lock().unwrap();
        // Every exit calls this: leave Windows audio alone when there is nothing to restore.
        if output.muted.is_none() {
            return Ok(false);
        }
        with_output_devices(|devices| output.restore(devices))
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
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    use super::{OutputDevices, OutputMute, normalize_mic_label};

    struct FakeDevices {
        default_id: Cell<&'static str>,
        muted: RefCell<HashMap<&'static str, bool>>,
        set_calls: RefCell<Vec<(String, bool)>>,
        fail_next_set: Cell<bool>,
    }

    impl FakeDevices {
        fn new(default_id: &'static str, devices: &[(&'static str, bool)]) -> Self {
            Self {
                default_id: Cell::new(default_id),
                muted: RefCell::new(devices.iter().copied().collect()),
                set_calls: RefCell::new(Vec::new()),
                fail_next_set: Cell::new(false),
            }
        }

        fn set_default(&self, device_id: &'static str) {
            self.default_id.set(device_id);
        }

        fn is_muted(&self, device_id: &str) -> bool {
            *self.muted.borrow().get(device_id).expect("device exists")
        }

        fn set_calls(&self) -> Vec<(String, bool)> {
            self.set_calls.borrow().clone()
        }
    }

    impl OutputDevices for FakeDevices {
        fn default_device_id(&self) -> Result<String, String> {
            Ok(self.default_id.get().to_string())
        }

        fn get_mute(&self, device_id: &str) -> Result<bool, String> {
            self.muted
                .borrow()
                .get(device_id)
                .copied()
                .ok_or_else(|| format!("unknown output device: {device_id}"))
        }

        fn set_mute(&self, device_id: &str, muted: bool) -> Result<(), String> {
            if self.fail_next_set.replace(false) {
                return Err("SetMute failed".to_string());
            }
            let mut states = self.muted.borrow_mut();
            let Some(state) = states.get_mut(device_id) else {
                return Err(format!("unknown output device: {device_id}"));
            };
            *state = muted;
            drop(states);
            self.set_calls
                .borrow_mut()
                .push((device_id.to_string(), muted));
            Ok(())
        }
    }

    fn calls(calls: &[(&str, bool)]) -> Vec<(String, bool)> {
        calls
            .iter()
            .map(|(device_id, muted)| ((*device_id).to_string(), *muted))
            .collect()
    }

    #[test]
    fn mutes_the_default_output_device_and_restores_it() {
        let devices = FakeDevices::new("speakers", &[("speakers", false)]);
        let mut output = OutputMute::default();

        assert_eq!(output.mute(&devices), Ok(true));
        assert!(devices.is_muted("speakers"));
        assert_eq!(devices.set_calls(), calls(&[("speakers", true)]));

        assert_eq!(output.restore(&devices), Ok(true));
        assert!(!devices.is_muted("speakers"));
        assert_eq!(
            devices.set_calls(),
            calls(&[("speakers", true), ("speakers", false)])
        );
    }

    #[test]
    fn keeps_a_device_muted_by_the_user_muted_after_restore() {
        let devices = FakeDevices::new("speakers", &[("speakers", true)]);
        let mut output = OutputMute::default();

        assert_eq!(output.mute(&devices), Ok(true));
        assert!(devices.is_muted("speakers"));
        assert!(devices.set_calls().is_empty());

        assert_eq!(output.restore(&devices), Ok(true));
        assert!(devices.is_muted("speakers"));
        assert_eq!(devices.set_calls(), calls(&[("speakers", true)]));
    }

    #[test]
    fn restores_the_device_that_was_muted_when_the_default_changes() {
        let devices = FakeDevices::new("speakers", &[("speakers", false), ("headphones", false)]);
        let mut output = OutputMute::default();

        assert_eq!(output.mute(&devices), Ok(true));
        devices.set_default("headphones");

        assert_eq!(output.restore(&devices), Ok(true));
        assert!(!devices.is_muted("speakers"));
        assert!(!devices.is_muted("headphones"));
        assert_eq!(
            devices.set_calls(),
            calls(&[("speakers", true), ("speakers", false)])
        );
    }

    #[test]
    fn failed_mute_leaves_nothing_to_restore_and_allows_the_next_mute() {
        let devices = FakeDevices::new("speakers", &[("speakers", false)]);
        devices.fail_next_set.set(true);
        let mut output = OutputMute::default();

        assert!(output.mute(&devices).is_err());
        assert!(!devices.is_muted("speakers"));
        assert_eq!(output.restore(&devices), Ok(false));
        assert!(devices.set_calls().is_empty());

        assert_eq!(output.mute(&devices), Ok(true));
        assert!(devices.is_muted("speakers"));
        assert_eq!(output.restore(&devices), Ok(true));
        assert!(!devices.is_muted("speakers"));
    }

    #[test]
    fn repeated_mute_keeps_the_original_state_and_touches_nothing() {
        let devices = FakeDevices::new("speakers", &[("speakers", false)]);
        let mut output = OutputMute::default();

        assert_eq!(output.mute(&devices), Ok(true));
        let calls_after_first = devices.set_calls();
        assert_eq!(output.mute(&devices), Ok(true));
        assert_eq!(devices.set_calls(), calls_after_first);
        assert!(devices.is_muted("speakers"));

        assert_eq!(output.restore(&devices), Ok(true));
        assert!(!devices.is_muted("speakers"));
    }

    #[test]
    fn restore_without_a_mute_and_repeated_restore_do_nothing() {
        let devices = FakeDevices::new("speakers", &[("speakers", false)]);
        let mut output = OutputMute::default();

        assert_eq!(output.restore(&devices), Ok(false));
        assert!(devices.set_calls().is_empty());

        assert_eq!(output.mute(&devices), Ok(true));
        assert_eq!(output.restore(&devices), Ok(true));
        let calls_after_restore = devices.set_calls();
        assert_eq!(output.restore(&devices), Ok(false));
        assert_eq!(devices.set_calls(), calls_after_restore);
    }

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
