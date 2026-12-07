//! Keeps the selected microphone endpoint warm between dictations.
//!
//! Windows delivers silence for roughly the first 100 ms after a cold capture
//! stream starts; native WASAPI shows the same behavior, so this is the device
//! engine rather than Chromium. Holding a shared-mode `IAudioClient` that has
//! completed `Initialize` but never received `Start` keeps the endpoint warm
//! after the first real capture: a press after two minutes of idle measured
//! 184 ms without the holder and 101 ms with it before the first real sample.
//!
//! `Initialize` alone is enough. `Start`, `GetService` and reading data are
//! never called: `Start` would mark the microphone as in use in Windows
//! (CapabilityAccessManager only updates LastUsedTimeStart/Stop on Start/Stop,
//! so without it the microphone indicator stays off), while `Initialize` does
//! not. The cost is audiodg using 2-4 ms of CPU per second. The first press
//! after the holder starts is still cold; that is expected.
//!
//! Bluetooth capture endpoints are never held. Keeping a Bluetooth hands-free
//! endpoint open can keep the headset in its hands-free profile instead of the
//! stereo profile, which degrades all playback for as long as SayIt runs.
//! Whether a never-started client triggers this was not verified, and about
//! 0.1 s is not worth that risk. An endpoint whose bus cannot be read is not
//! held either, because Bluetooth cannot be ruled out.

use crate::logging::write_log_line;
use std::sync::OnceLock;
use std::sync::mpsc::{self, Sender};
use std::thread;

use super::audio_mute::normalize_mic_label;

/// Commands handled by the dedicated COM thread. The thread owns at most one
/// held endpoint, and COM objects never leave it.
enum MicKeeperCommand {
    Hold { label: String },
    Release,
}

/// The keeper thread is created lazily by the first command. If it cannot be
/// created the slot stays empty and later commands are silent no-ops.
static COMMAND_SENDER: OnceLock<Option<Sender<MicKeeperCommand>>> = OnceLock::new();

fn command_sender() -> Option<&'static Sender<MicKeeperCommand>> {
    COMMAND_SENDER
        .get_or_init(|| {
            let (sender, receiver) = mpsc::channel();
            match thread::Builder::new()
                .name("mic-keeper".to_string())
                .spawn(move || run_keeper(receiver))
            {
                Ok(_) => Some(sender),
                Err(error) => {
                    write_log_line(&format!(
                        "[mic-keeper] hold failed: could not start the mic-keeper thread: {error}"
                    ));
                    None
                }
            }
        })
        .as_ref()
}

fn send_command(command: MicKeeperCommand) {
    let Some(sender) = command_sender() else {
        return;
    };
    if sender.send(command).is_err() {
        write_log_line("[mic-keeper] hold failed: the mic-keeper thread is not running");
    }
}

/// Selecting the endpoint is a pure mapping over the enumerated capture
/// endpoints, so it can be tested without COM or audio hardware.
///
/// The match is a normalized friendly-name comparison. Zero or several
/// matches return `None`: guessing one of two identically named devices could
/// hold the wrong microphone, so the keeper releases instead.
#[cfg_attr(not(windows), allow(dead_code))]
fn select_endpoint(endpoints: &[(String, String)], label: &str) -> Option<String> {
    let target = normalize_mic_label(label);
    let mut matched_id: Option<&str> = None;
    for (id, friendly_name) in endpoints {
        if normalize_mic_label(friendly_name) != target {
            continue;
        }
        if matched_id.is_some() {
            return None;
        }
        matched_id = Some(id);
    }
    matched_id.map(str::to_string)
}

/// The device enumerator name is the bus that exposes the endpoint (`USB`,
/// `HDAUDIO`, `BTHHFENUM` for Bluetooth hands-free, `BTHLEENUM` for LE Audio,
/// `BTHENUM`). Every Bluetooth enumerator starts with `BTH`.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_bluetooth_enumerator(name: &str) -> bool {
    name.trim()
        .get(..3)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("BTH"))
}

#[cfg(windows)]
struct HeldEndpoint {
    endpoint_id: String,
    client: windows::Win32::Media::Audio::IAudioClient,
}

#[cfg(windows)]
#[derive(Clone, Copy)]
enum ReleaseReason {
    SettingOff,
    NoUniqueMatch,
    EmptyLabel,
    Bluetooth,
    UnknownBus,
}

#[cfg(windows)]
impl ReleaseReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::SettingOff => "setting_off",
            Self::NoUniqueMatch => "no_unique_match",
            Self::EmptyLabel => "empty_label",
            Self::Bluetooth => "bluetooth",
            Self::UnknownBus => "unknown_bus",
        }
    }
}

/// Drops the held client (if any) and records the reason. Requested releases
/// are logged even when nothing was held, so a no-match decision is visible.
#[cfg(windows)]
fn release_with_reason(held: &mut Option<HeldEndpoint>, reason: ReleaseReason) {
    *held = None;
    write_log_line(&format!("[mic-keeper] released reason={}", reason.as_str()));
}

/// Replacement is only an event when something was actually held.
#[cfg(windows)]
fn release_for_replacement(held: &mut Option<HeldEndpoint>) {
    if held.take().is_some() {
        write_log_line("[mic-keeper] released reason=replaced");
    }
}

#[cfg(windows)]
fn run_keeper(receiver: std::sync::mpsc::Receiver<MicKeeperCommand>) {
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};

    let com_initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
    if !com_initialized {
        write_log_line("[mic-keeper] hold failed: CoInitializeEx(COINIT_MULTITHREADED)");
        return;
    }

    let mut held: Option<HeldEndpoint> = None;
    while let Ok(command) = receiver.recv() {
        match command {
            MicKeeperCommand::Hold { label } => hold_endpoint(&mut held, &label),
            MicKeeperCommand::Release => {
                release_with_reason(&mut held, ReleaseReason::SettingOff);
            }
        }
    }
    drop(held);
    unsafe {
        CoUninitialize();
    }
}

#[cfg(not(windows))]
fn run_keeper(receiver: std::sync::mpsc::Receiver<MicKeeperCommand>) {
    while receiver.recv().is_ok() {}
}

#[cfg(windows)]
unsafe fn client_is_alive(client: &windows::Win32::Media::Audio::IAudioClient) -> bool {
    client.GetBufferSize().is_ok()
}

#[cfg(windows)]
struct ActiveCaptureEndpoint {
    id: String,
    friendly_name: String,
    enumerator: Option<String>,
    device: windows::Win32::Media::Audio::IMMDevice,
}

#[cfg(windows)]
unsafe fn enumerate_active_capture_endpoints() -> Result<Vec<ActiveCaptureEndpoint>, String> {
    use windows::Win32::Media::Audio::{
        DEVICE_STATE_ACTIVE, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, eCapture,
    };
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};

    let enumerator: IMMDeviceEnumerator =
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
            .map_err(|error| format!("CoCreateInstance(MMDeviceEnumerator): {error}"))?;
    let collection = enumerator
        .EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)
        .map_err(|error| format!("EnumAudioEndpoints(eCapture): {error}"))?;
    let count = collection
        .GetCount()
        .map_err(|error| format!("IMMDeviceCollection.GetCount: {error}"))?;

    let mut endpoints = Vec::with_capacity(count as usize);
    for index in 0..count {
        let device: IMMDevice = collection
            .Item(index)
            .map_err(|error| format!("IMMDeviceCollection.Item({index}): {error}"))?;
        // An endpoint without a readable identity cannot be matched reliably;
        // skip it instead of failing the whole hold.
        let Ok(id) = super::audio_mute::get_device_id(&device) else {
            continue;
        };
        let Ok(friendly_name) = super::audio_mute::get_device_friendly_name(&device) else {
            continue;
        };
        // An unreadable bus does not affect name matching; `hold_endpoint`
        // declines to hold such an endpoint instead.
        let enumerator = super::audio_mute::get_device_enumerator_name(&device).ok();
        endpoints.push(ActiveCaptureEndpoint {
            id,
            friendly_name,
            enumerator,
            device,
        });
    }
    Ok(endpoints)
}

/// Activates and initializes a shared-mode client. `Start` is deliberately
/// absent: see the module documentation.
#[cfg(windows)]
unsafe fn initialize_client(
    device: &windows::Win32::Media::Audio::IMMDevice,
) -> Result<windows::Win32::Media::Audio::IAudioClient, String> {
    use windows::Win32::Media::Audio::{AUDCLNT_SHAREMODE_SHARED, IAudioClient, WAVEFORMATEX};
    use windows::Win32::System::Com::{CLSCTX_ALL, CoTaskMemFree};

    // 200_000 * 100 ns = 20 ms.
    const HOLDER_BUFFER_DURATION_100NS: i64 = 200_000;

    let client: IAudioClient = device
        .Activate(CLSCTX_ALL, None)
        .map_err(|error| format!("IMMDevice::Activate(IAudioClient): {error}"))?;
    let format: *mut WAVEFORMATEX = client
        .GetMixFormat()
        .map_err(|error| format!("IAudioClient::GetMixFormat: {error}"))?;
    if format.is_null() {
        return Err("IAudioClient::GetMixFormat returned a null format".into());
    }
    let initialize_result = client.Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        0,
        HOLDER_BUFFER_DURATION_100NS,
        0,
        format,
        None,
    );
    CoTaskMemFree(Some(format.cast()));
    initialize_result.map_err(|error| format!("IAudioClient::Initialize: {error}"))?;
    Ok(client)
}

#[cfg(windows)]
fn hold_endpoint(held: &mut Option<HeldEndpoint>, label: &str) {
    let label = label.trim();
    if label.is_empty() {
        release_with_reason(held, ReleaseReason::EmptyLabel);
        return;
    }

    let devices = match unsafe { enumerate_active_capture_endpoints() } {
        Ok(devices) => devices,
        Err(error) => {
            write_log_line(&format!("[mic-keeper] hold failed: {error}"));
            return;
        }
    };
    let candidates: Vec<(String, String)> = devices
        .iter()
        .map(|endpoint| (endpoint.id.clone(), endpoint.friendly_name.clone()))
        .collect();
    let Some(selected_id) = select_endpoint(&candidates, label) else {
        release_with_reason(held, ReleaseReason::NoUniqueMatch);
        return;
    };

    let Some(selected) = devices
        .into_iter()
        .find(|endpoint| endpoint.id == selected_id)
    else {
        release_with_reason(held, ReleaseReason::NoUniqueMatch);
        return;
    };

    match selected.enumerator.as_deref() {
        Some(enumerator) if is_bluetooth_enumerator(enumerator) => {
            release_with_reason(held, ReleaseReason::Bluetooth);
            return;
        }
        Some(_) => {}
        None => {
            release_with_reason(held, ReleaseReason::UnknownBus);
            return;
        }
    }

    if let Some(current) = held.as_ref() {
        if current.endpoint_id == selected_id && unsafe { client_is_alive(&current.client) } {
            return;
        }
    }

    release_for_replacement(held);
    match unsafe { initialize_client(&selected.device) } {
        Ok(client) => {
            write_log_line(&format!(
                "[mic-keeper] holding name={} id={}",
                selected.friendly_name, selected.id
            ));
            *held = Some(HeldEndpoint {
                endpoint_id: selected.id,
                client,
            });
        }
        Err(error) => {
            write_log_line(&format!("[mic-keeper] hold failed: {error}"));
        }
    }
}

/// Holds the endpoint selected by the last recording. Never touches COM on
/// the calling thread and never waits for the keeper thread.
#[tauri::command]
pub fn mic_keeper_hold(label: String) {
    send_command(MicKeeperCommand::Hold { label });
}

/// Releases the held endpoint. Synchronous and fire-and-forget like the hold
/// command; the keeper thread drops the client when it receives the message.
#[tauri::command]
pub fn mic_keeper_release() {
    send_command(MicKeeperCommand::Release);
}

#[cfg(test)]
mod tests {
    use super::{is_bluetooth_enumerator, select_endpoint};

    fn endpoints(names: &[(&str, &str)]) -> Vec<(String, String)> {
        names
            .iter()
            .map(|(id, name)| (id.to_string(), name.to_string()))
            .collect()
    }

    #[test]
    fn unique_friendly_name_match_selects_the_endpoint() {
        let devices = endpoints(&[
            ("id-headset", "Headset Microphone (Plantronics)"),
            ("id-usb", "USB Studio Microphone"),
        ]);

        assert_eq!(
            select_endpoint(&devices, "USB Studio Microphone"),
            Some("id-usb".to_string())
        );
    }

    #[test]
    fn browser_route_prefix_is_ignored_when_matching() {
        let devices = endpoints(&[("id-usb", "USB Studio Microphone")]);

        assert_eq!(
            select_endpoint(&devices, "Default - USB Studio Microphone"),
            Some("id-usb".to_string())
        );
    }

    #[test]
    fn usb_hardware_id_in_the_browser_label_is_ignored_when_matching() {
        let devices = endpoints(&[
            ("id-hda", "Microphone (High Definition Audio Device)"),
            ("id-hyperx", "Microphone (HyperX Cloud III)"),
        ]);

        assert_eq!(
            select_endpoint(
                &devices,
                "Default - Microphone (HyperX Cloud III) (03f0:089d)"
            ),
            Some("id-hyperx".to_string())
        );
    }

    #[test]
    fn no_matching_name_returns_none() {
        let devices = endpoints(&[("id-usb", "USB Studio Microphone")]);

        assert_eq!(select_endpoint(&devices, "Headset Microphone"), None);
    }

    #[test]
    fn duplicate_friendly_names_return_none() {
        let devices = endpoints(&[("id-one", "USB Microphone"), ("id-two", "USB Microphone")]);

        assert_eq!(select_endpoint(&devices, "USB Microphone"), None);
    }

    #[test]
    fn duplicate_names_stay_unresolved_with_a_usb_hardware_id() {
        let devices = endpoints(&[("id-one", "USB Microphone"), ("id-two", "USB Microphone")]);

        assert_eq!(
            select_endpoint(&devices, "USB Microphone (1234:abcd)"),
            None
        );
    }

    #[test]
    fn bluetooth_enumerators_are_recognized() {
        assert!(is_bluetooth_enumerator("BTHHFENUM"));
        assert!(is_bluetooth_enumerator(" bthleenum "));
        assert!(is_bluetooth_enumerator("BTHENUM"));
    }

    #[test]
    fn non_bluetooth_enumerators_are_not_recognized() {
        for name in ["USB", "HDAUDIO", "ROOT", "MMDEVAPI", ""] {
            assert!(!is_bluetooth_enumerator(name), "{name:?}");
        }
    }
}
