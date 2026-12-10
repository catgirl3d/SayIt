// 本地 ASR 推理（GGUF / ggml）— 走 transcribe.cpp 的 Rust 绑定 transcribe-cpp。
//
// 与旧的 sherpa-onnx 路径（local_asr.rs）相比：
//   - 模型是 GGUF 块量化（Q8_0 等），kernel 直接吃量化权重，不像 ORT 的 INT8
//     动态量化每步都要 quantize/dequantize —— 自回归模型（Qwen3-ASR）差一个量级。
//   - 计算后端是运行时注册的：有 GPU 模块就能用 GPU，没有就自动 CPU。
//   - 长音频不需要我们自己切：families 自报 max_audio_ms（Qwen3 约 87 分钟），
//     超限才需要分段。
//
// 线程模型：Session 是 Send 但不是 Sync，run 要 &mut self；同一个 Model 同时
// 只允许一个 run 在飞（库内部用 per-model 锁保证）。所以这里用一个全局
// Mutex<Option<Loaded>> 常驻，推理时拿 &mut。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

#[cfg(test)]
use transcribe_cpp::TimestampKind;
use transcribe_cpp::{
    Backend, Feature, Itn, Model, ModelOptions, Pnc, RunOptions, Session, SessionOptions,
};

use super::downloader::model_dir;
use crate::providers::wav::pcm16le_to_f32;

/// 已加载的引擎。Session 内部持有 Model 的 Arc，所以重复推理不会重新加载权重。
///
/// 缓存 key 是 (model_id, accelerator)：这两个变了才需要真的重建模型。
/// language 不在 key 里 —— 它只是 RunOptions 的运行时参数，每次转写传入即可，
/// 切换识别语言不应该付一次"重载 + 预热"（1.7B 约 9 s）的钱。
pub(crate) struct Loaded {
    model_id: String,
    accelerator: String,
    /// 实际绑定的后端字符串（"cpu" / "vulkan" / …），用于诊断页显示。
    backend: String,
    /// 本 session 能接受的最长音频（毫秒）。0 = 无实际上限。
    max_audio_ms: i64,
    /// 这个模型族是否支持 ITN / PNC 的运行时开关。加载时探一次，之后按结果决定
    /// 要不要在 RunOptions 里请求 —— 对不支持的族请求会让库每次都打一条 WARN。
    supports_itn: bool,
    supports_pnc: bool,
    /// Language codes the loaded model reports, copied once at load time. Families
    /// disagree on granularity, so the app's `speechInput.language` value cannot be
    /// passed through unchanged: it is resolved against this list into the string the
    /// model actually accepts. See `resolve_language`.
    languages: Vec<String>,
    session: Session,
    /// Held for as long as the model is resident. Declared after `session` so the native
    /// session is freed before the process affinity is restored.
    _cpu_pin: InferenceCpuPin,
}

static CACHE: Mutex<Option<Loaded>> = Mutex::new(None);

#[derive(Default)]
struct NativeAdmission {
    file_job: Option<String>,
    local_operations: usize,
}

impl NativeAdmission {
    fn reserve_file(&mut self, job_id: &str) -> Result<(), String> {
        if self.file_job.is_some() || self.local_operations != 0 {
            return Err("The local engine is busy with another transcription".into());
        }
        self.file_job = Some(job_id.to_string());
        Ok(())
    }

    fn reserve_local(&mut self) -> Result<(), String> {
        if self.file_job.is_some() {
            return Err("The local engine is busy with a file transcription".into());
        }
        self.local_operations += 1;
        Ok(())
    }

    fn release_file(&mut self, job_id: &str) {
        if self.file_job.as_deref() == Some(job_id) {
            self.file_job = None;
        }
    }

    fn release_local(&mut self) {
        self.local_operations = self.local_operations.saturating_sub(1);
    }
}

static NATIVE_ADMISSION: Mutex<NativeAdmission> = Mutex::new(NativeAdmission {
    file_job: None,
    local_operations: 0,
});

/// Set when an unload request arrives while a file job owns the engine; the
/// file lease's drop then performs the unload instead of losing the request.
static PENDING_UNLOAD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Admission held from file-job start until the worker has released its native resources.
pub struct FileResourceLease {
    job_id: String,
}

impl Drop for FileResourceLease {
    fn drop(&mut self) {
        {
            let mut admission = NATIVE_ADMISSION
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            admission.release_file(&self.job_id);
        }
        run_pending_unload();
    }
}

/// Runs a deferred unload once no file job owns the engine. If another file job
/// grabbed the engine between the release and this call, the request is kept.
fn run_pending_unload() {
    if !PENDING_UNLOAD.swap(false, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    match acquire_local_resource() {
        Ok(_resource) => unload_unchecked(),
        Err(_) => PENDING_UNLOAD.store(true, std::sync::atomic::Ordering::SeqCst),
    }
}

struct LocalResourceLease;

impl Drop for LocalResourceLease {
    fn drop(&mut self) {
        let mut admission = NATIVE_ADMISSION
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        admission.release_local();
    }
}

/// Reserve the shared native engine for one file transcription before starting any worker gap.
pub fn acquire_file_resource(job_id: &str) -> Result<FileResourceLease, String> {
    let mut admission = NATIVE_ADMISSION
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    admission.reserve_file(job_id)?;
    Ok(FileResourceLease {
        job_id: job_id.to_string(),
    })
}

fn acquire_local_resource() -> Result<LocalResourceLease, String> {
    let mut admission = NATIVE_ADMISSION
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    admission.reserve_local()?;
    Ok(LocalResourceLease)
}

/// 引擎状态的轻量镜像：只放"诊断 / 状态查询要读的那几个字段"，与 CACHE 分成两把锁。
///
/// 为什么必须分开：`ensure_loaded` 在**整个"卸旧 + 加载 + 预热"期间**都持着 CACHE
/// 锁（1.7B 约 9 s，冷盘 / 弱 GPU / 首次编译 Vulkan pipeline 会更久）。
/// 而 `gguf_asr_diagnostics` 曾经是同步 `#[tauri::command]` —— Tauri 把同步命令放在
/// 主线程执行，主线程又是 UI 事件循环，于是"进设置页选个模型"会让整个窗口假死到
/// 加载结束，用户只能强杀进程（0.1.4 的用户反馈就是这个）。
///
/// 所以规矩是：**任何"只是想知道当前状态"的读取都走这把小锁，绝不排在 CACHE 后面。**
/// 这把锁只在赋值/克隆的瞬间持有，不会跨任何耗时操作。
static STATUS: Mutex<EngineStatus> = Mutex::new(EngineStatus {
    loading_model: None,
    backend: None,
});

struct EngineStatus {
    /// 正在加载中的模型 id；None = 当前没有加载在进行。
    loading_model: Option<String>,
    /// 已加载引擎实际绑定的后端字符串（"cpu" / "vulkan" / …）；None = 未加载。
    backend: Option<String>,
}

fn mark_loading(model_id: &str) {
    if let Ok(mut status) = STATUS.lock() {
        status.loading_model = Some(model_id.to_string());
        // 旧引擎马上就要被丢弃，先把 backend 清空：否则重载期间诊断页会报一个
        // 已经不存在的后端。
        status.backend = None;
    }
}

fn mark_loaded(backend: &str) {
    if let Ok(mut status) = STATUS.lock() {
        status.backend = Some(backend.to_string());
    }
}

fn mark_unloaded() {
    if let Ok(mut status) = STATUS.lock() {
        status.backend = None;
    }
}

/// 离开 `ensure_loaded` 时一定清掉"加载中"标记。中途任何一个 `?` 提前返回
/// （没下载 / 加载失败 / 建 session 失败）都不能让界面永远停在"正在加载"。
struct LoadingGuard;

impl Drop for LoadingGuard {
    fn drop(&mut self) {
        if let Ok(mut status) = STATUS.lock() {
            status.loading_model = None;
        }
    }
}

/// 后端只需注册一次。dynamic-backends 构建下，不先注册就加载模型会直接报
/// TRANSCRIBE_ERR_BACKEND，所以这一步是硬前置。
static INIT: std::sync::Once = std::sync::Once::new();

/// 注册计算后端 + 把 ggml/native 的日志接到 log facade。
/// 必须在第一次加载模型之前调用（dynamic-backends 构建下不注册就加载会直接报
/// TRANSCRIBE_ERR_BACKEND）。
///
/// 目前只扫 exe 旁边的模块目录（build.rs 会把 transcribe.dll + ggml-*.dll 放那儿）。
/// 注意 `init_backends(dir)` 只扫**一个**目录，不是"追加一个目录"：所以将来做
/// GPU 加速包时，不能只把 ggml-vulkan.dll 单独放到另一个目录再指过去（那样 CPU
/// 模块就不在扫描范围内了）。届时的做法是：首次运行把 exe 旁的 CPU 模块拷到
/// 用户可写目录，加速包也下到同一个目录，然后统一 init_backends(那个目录)。
pub fn init_backends() {
    INIT.call_once(|| {
        disable_gigaam_keep_warm();
        transcribe_cpp::init_logging();
        match transcribe_cpp::init_backends_default() {
            Ok(()) => log::info!("transcribe backends registered"),
            Err(e) => log::error!("transcribe backends init failed: {}", e),
        }

        let devices = transcribe_cpp::devices();
        log::info!(
            "transcribe compute devices ({}): [{}]",
            devices.len(),
            devices
                .iter()
                .map(|d| format!("{}:{}", d.kind, d.name))
                .collect::<Vec<_>>()
                .join(", ")
        );
    });
}

/// Check whether the selected model directory contains a GGUF before media preparation starts.
pub fn model_is_downloaded(model_id: &str) -> bool {
    find_gguf(&model_dir(model_id)).is_ok()
}

/// 一个已注册的计算设备，给前端（诊断页 / 设置页）展示用。
#[derive(Debug, Clone, serde::Serialize)]
pub struct GgufDevice {
    /// "cpu" / "vulkan" / …
    pub kind: String,
    pub name: String,
    /// 设备可用内存（MB）。CPU 报的是系统内存，GPU 报的是显存。
    pub memory_mb: u64,
}

/// 诊断信息：已注册的计算设备 + 当前绑定的后端。
/// 用来确认到底跑在 cpu 还是 vulkan 上，避免"以为开了 GPU 其实回落了"。
#[derive(Debug, Clone, serde::Serialize)]
pub struct GgufDiagnostics {
    pub devices: Vec<GgufDevice>,
    pub current_backend: Option<String>,
    /// 正在加载中的模型 id。非 None 时 `current_backend` 一定是 None ——
    /// 界面这时该说"正在加载"，而不是"模型未加载"。
    pub loading_model: Option<String>,
    pub native_version: String,
    /// 当前进程的工作集（MB）。核显机器上模型权重也算在这里面，所以这个数
    /// 就是用户在任务管理器看到的那个数。
    pub process_memory_mb: u64,
}

/// **必须是 async。** Tauri 把同步命令放在主线程执行，而主线程就是 UI 事件循环；
/// 这里要做 native FFI（`devices()` 枚举计算设备、`version()`），在主线程上跑一旦
/// 慢下来窗口就"无响应"。改成 async + spawn_blocking 后，即使底层卡住也只卡这一个
/// 后台任务。状态字段读的是 STATUS 小锁，不会等模型加载。
#[tauri::command]
pub async fn gguf_asr_diagnostics() -> Result<GgufDiagnostics, String> {
    tokio::task::spawn_blocking(|| GgufDiagnostics {
        devices: describe_devices(),
        current_backend: current_backend(),
        loading_model: loading_model(),
        native_version: transcribe_cpp::version(),
        process_memory_mb: process_memory_mb(),
    })
    .await
    .map_err(|e| format!("Failed to read local engine state: {}", e))
}

/// 当前进程的工作集，MB。用来回答"这个模型到底吃多少内存"——权重体积不等于
/// 内存占用（还有 KV cache、计算缓冲、mel 缓冲），实测比估算靠谱。
pub fn process_memory_mb() -> u64 {
    #[cfg(windows)]
    {
        use windows::Win32::System::ProcessStatus::{
            GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
        };
        use windows::Win32::System::Threading::GetCurrentProcess;
        let mut counters = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        let ok = unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                &mut counters,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            )
        };
        if ok.is_ok() {
            return (counters.WorkingSetSize / (1024 * 1024)) as u64;
        }
        0
    }
    #[cfg(not(windows))]
    {
        0
    }
}

// Local inference CPU policy. Three settings work together, because each one alone was
// measured to leave GigaAM v4 slow:
//   1. one ggml worker per physical core (`inference_threads`);
//   2. the process kept on one logical CPU per physical core while a model is resident
//      (`InferenceCpuPin`);
//   3. the GigaAM keep-warm spinner off (`disable_gigaam_keep_warm`).
//
// Why: ggml-cpu workers meet in a spin barrier after every graph node, so each step lasts as
// long as its slowest worker. That matters for models that use the CPU pool during inference:
// GigaAM v4 on Vulkan (its F32-precision RoPE matmuls fall back to the CPU, 19 splits per
// encode), Parakeet's TDT decoder, and every model in CPU mode. transcribe.cpp defaults to
// min(8, logical CPUs) workers, which counts hyper-threads. Models whose whole run stays on
// the GPU (GigaAM v3, Canary) never touch the pool.
//
// Measured on a 4-core/8-thread CPU, GigaAM v4 on Vulkan:
//   library defaults (8 workers, keep-warm on)   2.5 s of audio in 5-25 s
//   4 workers                                    warmup (2 s of audio) in 4.7-11.6 s
//   4 workers, keep-warm off                     2.6 s in 17 s, 5.2 s in 3.1 s
//   4 workers, pinned, keep-warm on              10.6 s in 9.8 s
//   4 workers, pinned, keep-warm off             3.6-6.1 s in 0.33-0.63 s, 8.9 s in 0.58 s
// With all three: GigaAM v4 in CPU mode 5.8 s in 0.98 s and 9.2 s in 1.7 s (4.1 s in 4.6 s
// with the defaults); Parakeet Ultra 7.8 s in 1.2 s (12 s for 2.9 s with the defaults);
// GigaAM v3 8.5-9.7 s in 0.53-0.56 s (8.0 s in 3.7 s with the defaults), so turning the
// keep-warm spinner off did not slow the fully GPU model down. Why workers that are free to
// use every logical CPU stay slow (sibling hyper-threads, core parking, scheduler placement)
// was not isolated.

/// The same cap transcribe.cpp applies to its automatic thread count.
const MAX_INFERENCE_THREADS: usize = 8;

/// CPU threads for the session's ggml compute pool: one per physical core the process may
/// run on, at most [`MAX_INFERENCE_THREADS`]. Returns 0 (the library default) when the
/// topology cannot be read. See the CPU policy note above.
fn inference_threads(topology: Option<&CpuTopology>) -> i32 {
    topology
        .map(|t| t.core_masks.len().clamp(1, MAX_INFERENCE_THREADS) as i32)
        .unwrap_or(0)
}

/// Logical processors of the current processor group, grouped by physical core and limited
/// to the process affinity mask.
struct CpuTopology {
    /// The process affinity mask the topology was read against.
    process_mask: usize,
    /// For each physical core with at least one allowed logical processor, the allowed ones.
    core_masks: Vec<usize>,
}

impl CpuTopology {
    /// The lowest allowed logical processor of every physical core.
    fn one_per_core_mask(&self) -> usize {
        self.core_masks
            .iter()
            .fold(0, |mask, core| mask | (core & core.wrapping_neg()))
    }
}

/// Covers the current processor group only, like transcribe.cpp's own CPU count.
#[cfg(windows)]
fn read_cpu_topology() -> Option<CpuTopology> {
    use windows::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows::Win32::System::SystemInformation::{
        GetLogicalProcessorInformation, RelationProcessorCore, SYSTEM_LOGICAL_PROCESSOR_INFORMATION,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessAffinityMask};

    let mut process_mask = 0usize;
    let mut system_mask = 0usize;
    if let Err(e) =
        unsafe { GetProcessAffinityMask(GetCurrentProcess(), &mut process_mask, &mut system_mask) }
    {
        log::warn!(
            "GetProcessAffinityMask failed; using the library CPU defaults: {}",
            e
        );
        return None;
    }

    // The sizing call is expected to fail with ERROR_INSUFFICIENT_BUFFER and report the length.
    let mut len = 0u32;
    match unsafe { GetLogicalProcessorInformation(None, &mut len) } {
        Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {}
        other => {
            log::warn!(
                "GetLogicalProcessorInformation sizing call returned {:?}; using the library CPU defaults",
                other
            );
            return None;
        }
    }
    let entry = std::mem::size_of::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION>();
    let mut info = vec![SYSTEM_LOGICAL_PROCESSOR_INFORMATION::default(); len as usize / entry];
    if let Err(e) = unsafe { GetLogicalProcessorInformation(Some(info.as_mut_ptr()), &mut len) } {
        log::warn!(
            "GetLogicalProcessorInformation failed; using the library CPU defaults: {}",
            e
        );
        return None;
    }
    info.truncate(len as usize / entry);

    let core_masks: Vec<usize> = info
        .iter()
        .filter(|i| i.Relationship == RelationProcessorCore)
        .map(|i| i.ProcessorMask & process_mask)
        .filter(|mask| *mask != 0)
        .collect();
    (!core_masks.is_empty()).then_some(CpuTopology {
        process_mask,
        core_masks,
    })
}

#[cfg(not(windows))]
fn read_cpu_topology() -> Option<CpuTopology> {
    None
}

/// Keeps the process on one logical CPU per physical core while a local model is resident,
/// and restores the replaced affinity when dropped. See the CPU policy note above.
///
/// The mask is process-wide: the UI, audio capture, and child processes started meanwhile
/// (ffmpeg for file transcription, the updater) run on the same CPUs. transcribe.cpp offers no
/// way to pin only its own workers.
struct InferenceCpuPin {
    /// The affinity to restore; None when nothing was changed.
    restore: Option<usize>,
}

impl InferenceCpuPin {
    fn acquire(topology: Option<&CpuTopology>) -> Self {
        Self {
            restore: topology.and_then(pin_one_cpu_per_core),
        }
    }
}

impl Drop for InferenceCpuPin {
    fn drop(&mut self) {
        if let Some(mask) = self.restore.take() {
            restore_process_affinity(mask);
        }
    }
}

/// Returns the replaced mask when the affinity changed.
#[cfg(windows)]
fn pin_one_cpu_per_core(topology: &CpuTopology) -> Option<usize> {
    let mask = topology.one_per_core_mask();
    if mask == topology.process_mask {
        // No hyper-threaded siblings to drop.
        return None;
    }
    match set_process_affinity(mask) {
        Ok(()) => {
            log::info!(
                "Local ASR: process affinity {:#x} -> {:#x} (one logical CPU per physical core)",
                topology.process_mask,
                mask
            );
            Some(topology.process_mask)
        }
        Err(e) => {
            log::warn!(
                "Local ASR: could not set process affinity {:#x}, keeping {:#x}: {}",
                mask,
                topology.process_mask,
                e
            );
            None
        }
    }
}

#[cfg(not(windows))]
fn pin_one_cpu_per_core(_topology: &CpuTopology) -> Option<usize> {
    None
}

#[cfg(windows)]
fn restore_process_affinity(mask: usize) {
    match set_process_affinity(mask) {
        Ok(()) => log::info!("Local ASR: process affinity restored to {:#x}", mask),
        Err(e) => log::warn!(
            "Local ASR: could not restore process affinity {:#x}: {}",
            mask,
            e
        ),
    }
}

#[cfg(not(windows))]
fn restore_process_affinity(_mask: usize) {}

#[cfg(windows)]
fn set_process_affinity(mask: usize) -> windows::core::Result<()> {
    use windows::Win32::System::Threading::{GetCurrentProcess, SetProcessAffinityMask};
    unsafe { SetProcessAffinityMask(GetCurrentProcess(), mask) }
}

/// transcribe.cpp's switch for the GigaAM keep-warm spinner (`arch/gigaam/model.cpp`).
#[cfg(windows)]
const GIGAAM_NO_KEEP_WARM: &std::ffi::CStr = c"TRANSCRIBE_GIGAAM_NO_KEEP_WARM";

/// Turns off transcribe.cpp's GigaAM keep-warm spinner unless the environment already sets
/// the switch (to any value, so `TRANSCRIBE_GIGAAM_NO_KEEP_WARM=0` keeps the spinner for A/B
/// runs).
///
/// Upstream spins one host thread for the whole GPU encode so that macOS does not clock the
/// calling core down; on Windows that thread takes a core GigaAM v4's CPU-side matmuls need.
/// See the CPU policy note above.
///
/// transcribe.dll reads the switch with the CRT's getenv, which reads the CRT's own copy of
/// the environment made at startup. `std::env::set_var` changes only the Win32 environment
/// block, so the switch is set with `_putenv_s`, which updates both. sayit.exe and
/// transcribe.dll both link the shared UCRT (ucrtbase.dll), so they share that copy. The
/// switch is read on every encode, so setting it before the first model loads is enough.
#[cfg(windows)]
fn disable_gigaam_keep_warm() {
    extern "C" {
        fn _putenv_s(name: *const std::ffi::c_char, value: *const std::ffi::c_char) -> i32;
    }

    let name = GIGAAM_NO_KEEP_WARM.to_string_lossy();
    if let Some(value) = std::env::var_os(&*name) {
        log::info!(
            "{}={:?} comes from the environment; leaving it",
            name,
            value
        );
        return;
    }
    let rc = unsafe { _putenv_s(GIGAAM_NO_KEEP_WARM.as_ptr(), c"1".as_ptr()) };
    if rc == 0 {
        log::info!("GigaAM keep-warm spinner disabled ({}=1)", name);
    } else {
        log::warn!(
            "_putenv_s({}) failed with error {}; GigaAM keeps its keep-warm spinner",
            name,
            rc
        );
    }
}

#[cfg(not(windows))]
fn disable_gigaam_keep_warm() {}

/// 列出已注册的计算设备，给诊断页 / 设置页用。
pub fn describe_devices() -> Vec<GgufDevice> {
    transcribe_cpp::devices()
        .into_iter()
        .map(|d| GgufDevice {
            kind: d.kind.to_string(),
            name: if d.description.is_empty() {
                d.name
            } else {
                d.description
            },
            memory_mb: d.memory_total / (1024 * 1024),
        })
        .collect()
}

/// 在模型目录里找唯一的 .gguf 文件。catalog 里每个 GGUF 模型只下一个权重文件，
/// 所以不需要用户/前端记住文件名，避免换量化档时两头都要改。
fn find_gguf(dir: &Path) -> Result<PathBuf, String> {
    if !dir.exists() {
        return Err("The model has not been downloaded".into());
    }
    let mut hits: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|e| format!("Failed to read model directory: {}", e))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("gguf"))
        })
        .collect();
    match hits.len() {
        0 => Err("The model directory contains no .gguf file".into()),
        1 => Ok(hits.remove(0)),
        _ => {
            // 多个量化档共存时取最大的（通常是精度最高的那个），并留日志。
            hits.sort_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0));
            let pick = hits.pop().unwrap();
            log::warn!(
                "The model directory contains multiple .gguf files; selected the largest: {}",
                pick.file_name().unwrap_or_default().to_string_lossy()
            );
            Ok(pick)
        }
    }
}

/// 选择后端。Auto = 库自己挑最好的已注册设备，挑不到 GPU 就用 CPU。
fn resolve_backend(pref: &str) -> Backend {
    match pref {
        "cpu" => Backend::Cpu,
        "gpu" => {
            // 只有真的注册了 GPU 设备才请求它，否则退回 Auto，避免加载直接失败。
            for b in [Backend::Cuda, Backend::Vulkan] {
                if transcribe_cpp::backend_available(b) {
                    return b;
                }
            }
            log::warn!("GPU was requested but no GPU backend is available; falling back to Auto");
            Backend::Auto
        }
        _ => Backend::Auto,
    }
}

/// Load the model, reusing it when the key is unchanged. `accelerator` is
/// "auto" | "cpu" | "gpu"; changing it forces a reload because the backend is
/// bound when Model::load_with runs and cannot change afterwards.
fn ensure_loaded_unchecked(model_id: &str, accelerator: &str) -> Result<(), String> {
    let mut cache = CACHE
        .lock()
        .map_err(|e| format!("Failed to acquire model cache lock: {}", e))?;
    ensure_loaded_locked(&mut cache, model_id, accelerator)
}

/// Load the model unless the cached key (model_id, accelerator) already matches.
/// The caller must already hold the CACHE lock: `transcribe` keeps one continuous
/// hold across this call and the following inference so a concurrent caller cannot
/// replace the cached model in between.
fn ensure_loaded_locked(
    cache: &mut Option<Loaded>,
    model_id: &str,
    accelerator: &str,
) -> Result<(), String> {
    if let Some(ref c) = *cache {
        if c.model_id == model_id && c.accelerator == accelerator {
            // Share the same lock with idle unloading when updating the timestamp, so the watchdog cannot
            // unload a model that was just reused and is about to start inference.
            touch_activity();
            return Ok(());
        }
    }

    // From here on, the model is considered "loading": unloading the old engine takes time, and during that interval
    // status queries should report "loading", not "not loaded".
    mark_loading(model_id);
    let _loading_guard = LoadingGuard;

    // Release the old engine before creating the new one to avoid keeping two copies of the weights resident (GGUF files can range from hundreds of MB to several GB).
    *cache = None;

    let path = find_gguf(&model_dir(model_id))?;
    log::info!("Loading GGUF ASR model: {} ({})", model_id, path.display());
    let start = Instant::now();

    // See the CPU policy note at inference_threads(). The pin is taken before the model loads,
    // as in the measured setup. The previous entry's pin was released by `*cache = None`
    // above, so the topology is read against the unpinned mask. A failed load drops the pin.
    let topology = read_cpu_topology();
    let n_threads = inference_threads(topology.as_ref());
    let cpu_pin = InferenceCpuPin::acquire(topology.as_ref());

    let options = ModelOptions {
        backend: resolve_backend(accelerator),
        device: None,
        ..ModelOptions::default()
    };
    let model = Model::load_with(&path, &options)
        .map_err(|e| format!("Failed to load model ({}): {}", model_id, e))?;

    let backend = model.backend();
    let caps = model
        .capabilities()
        .map_err(|e| format!("Failed to read model capabilities ({}): {}", model_id, e))?;
    let arch = model.arch();
    let languages = caps.languages.clone();
    let n_langs = languages.len();
    let supports_itn = model.supports(Feature::Itn);
    let supports_pnc = model.supports(Feature::Pnc);
    let session = model
        .session_with(&SessionOptions {
            n_threads,
            ..SessionOptions::default()
        })
        .map_err(|e| format!("Failed to create session ({}): {}", model_id, e))?;

    let max_audio_ms = session
        .limits()
        .map(|l| l.effective_max_audio_ms)
        .unwrap_or(caps.max_audio_ms);

    let mut entry = Loaded {
        model_id: model_id.to_string(),
        accelerator: accelerator.to_string(),
        backend,
        max_audio_ms,
        supports_itn,
        supports_pnc,
        languages,
        session,
        _cpu_pin: cpu_pin,
    };
    let load_ms = start.elapsed().as_millis();

    // Warm up: see warmup() for details. It must finish before inserting the entry into the cache; otherwise a concurrent first transcription could
    // run before warmup and pay the pipeline compilation cost again.
    let warmup_ms = warmup(&mut entry);

    log::info!(
        "GGUF ASR ready in {}ms (load {}ms + warmup {}ms): {} arch={} backend={} threads={} langs={} max_audio_ms={} itn={} pnc={}",
        start.elapsed().as_millis(),
        load_ms,
        warmup_ms,
        model_id,
        arch,
        entry.backend,
        n_threads,
        n_langs,
        max_audio_ms,
        supports_itn,
        supports_pnc
    );

    mark_loaded(&entry.backend);
    *cache = Some(entry);
    // Refresh the timestamp before releasing the CACHE lock; otherwise the idle watchdog could run here and unload
    // the model that has just finished loading and is about to be used for inference.
    touch_activity();
    Ok(())
}

/// 一小段真实中文语音，编进二进制里专门用于预热（97 KB，就是 benchmark 用的那条）。
/// 用真实语音而不是静音：Qwen3 这类自回归模型在静音上可能一个 token 都不生成，
/// 那样 decoder 侧的 pipeline 就建不起来，预热等于没做。
const WARMUP_WAV: &[u8] = include_bytes!("../../resources/test_zh.wav");
/// 预热只用前这么多秒，够把 kernel 都摸一遍就行，不必跑完整段。
const WARMUP_SEC: usize = 2;

/// 加载完权重后跑一次推理，把计算后端的 compute pipeline 建起来。
///
/// 为什么必须做：ggml 的 Vulkan pipeline 是**首次推理时才惰性编译**的，不在模型
/// 加载阶段。不预热的话这笔一次性开销会落在用户的第一次口述上 —— 实测 1.7B 在
/// Vulkan 上第一次解码 8.7 s、第二次同样长度只要 2.6 s。
///
/// 返回耗时（毫秒）。失败不算错误：预热只是优化，失败了顶多第一次慢一点。
fn warmup(entry: &mut Loaded) -> u128 {
    let t0 = Instant::now();
    // Skip the WAV header.
    let pcm: Vec<f32> = pcm16le_to_f32(WARMUP_WAV.get(44..).unwrap_or(&[]))
        .take(WARMUP_SEC * 16000)
        .collect();
    if pcm.is_empty() {
        return 0;
    }
    // 预热只为建 pipeline，语言无所谓，用自动检测即可
    let opts = run_options(
        "auto",
        &entry.languages,
        entry.supports_itn,
        entry.supports_pnc,
    );
    if let Err(e) = entry.session.run(&pcm, &opts) {
        log::warn!(
            "Warm-up inference failed; functionality is unaffected, but the first run will be slower: {}",
            e
        );
    }
    t0.elapsed().as_millis()
}

/// Resolves the UI speech language into the exact string the loaded model accepts.
///
/// Why it cannot be passed through: families report language codes at different
/// granularity. SenseVoice / Fun-ASR / Qwen3-ASR report bare codes (`zh` / `en` /
/// `ja`), while the parakeet family's nemotron-3.5 reports regional locales
/// (`en-US` / `en-GB` / `zh-CN` / `ja-JP` …) and accepts **only the regional form** —
/// passing `en` makes it fail with `unsupported language (status 10)` and the whole
/// transcription errors out. The UI value is `speechInput.language` (`auto` / `ru` /
/// `uk` / `en` / `de` / `zh`), which never supplies `en-US`.
///
/// Three-level fallback: exact match → the first locale for the same language → give up.
///
/// The last level deliberately falls back to `None` (auto-detect) instead of forcing
/// the original string through: when the model never advertises the language (for
/// example Chinese on the English-only parakeet), letting the model detect is at worst
/// an imperfect result, while forcing the string is a stable error. This also fixed an
/// old pitfall: Fun-ASR supports only zh/en/ja, so choosing Korean used to push `ko`
/// into it.
fn resolve_language(requested: &str, supported: &[String]) -> Option<String> {
    if matches!(requested, "" | "auto") {
        return None;
    }
    // 语种无关的模型（caps.languages 为空）没有清单可比，按原样传。
    if supported.is_empty() {
        return Some(requested.to_string());
    }
    if let Some(hit) = supported.iter().find(|l| l.eq_ignore_ascii_case(requested)) {
        return Some(hit.clone());
    }
    let prefix = format!("{}-", requested.to_ascii_lowercase());
    if let Some(hit) = supported
        .iter()
        .find(|l| l.to_ascii_lowercase().starts_with(&prefix))
    {
        return Some(hit.clone());
    }
    None
}

/// 构造运行参数。
///
/// ITN 只在模型族真支持时才请求：SenseVoice 的标点就挂在 ITN 上（不开会走
/// `<|woitn|>` 分支、输出没有标点），而 Qwen3-ASR 不支持这个开关、标点是模型
/// 固有行为。对不支持的族请求 On 不会出错，但库每次转写都会打一条
/// "does not support itn control" 的 WARN —— 按加载时探到的能力来决定，
/// 日志才干净。PNC 同理（parakeet 族两个也都不支持，标点是固有行为）。
fn run_options(
    language: &str,
    supported_languages: &[String],
    supports_itn: bool,
    supports_pnc: bool,
) -> RunOptions {
    RunOptions {
        language: resolve_language(language, supported_languages),
        itn: if supports_itn { Itn::On } else { Itn::Default },
        pnc: if supports_pnc { Pnc::On } else { Pnc::Default },
        ..Default::default()
    }
}

/// Decode on the resident session. Audio above the session limit is cut into
/// segments and decoded in order. `language` is a per-run parameter and does not
/// affect the model cache. The caller holds the CACHE lock; the activity guard
/// refreshes the last-activity time on every return path before the lock is released.
fn transcribe_locked(
    entry: &mut Loaded,
    samples: &[f32],
    sample_rate: usize,
    language: &str,
) -> Result<String, String> {
    let _activity_guard = ActivityGuard;
    touch_activity();
    let opts = run_options(
        language,
        &entry.languages,
        entry.supports_itn,
        entry.supports_pnc,
    );

    let limit = if entry.max_audio_ms > 0 {
        (entry.max_audio_ms as usize / 1000) * sample_rate
    } else {
        usize::MAX
    };

    if samples.len() <= limit {
        return entry
            .session
            .run(samples, &opts)
            .map(|t| t.text.trim().to_string())
            .map_err(|e| format!("Inference failed: {}", e));
    }

    // Only extremely long audio (beyond the model context) is decoded in segments; everyday dictation never reaches this path.
    log::warn!(
        "Audio length {:.1}s exceeds the model limit {:.1}s; decoding in segments",
        samples.len() as f64 / sample_rate as f64,
        limit as f64 / sample_rate as f64
    );
    let mut out = String::new();
    for chunk in samples.chunks(limit) {
        let text = entry
            .session
            .run(chunk, &opts)
            .map_err(|e| format!("Inference failed: {}", e))?;
        let t = text.text.trim();
        if t.is_empty() {
            continue;
        }
        if !out.is_empty() && !out.ends_with(|c: char| "，。！？、,.!?".contains(c)) {
            out.push(' ');
        }
        out.push_str(t);
    }
    Ok(out)
}

// ── 对外接口（被 local_asr.rs 的命令层分派调用）──

/// 预加载模型。
pub fn preload(model_id: &str, accelerator: &str) -> Result<(), String> {
    let _resource = acquire_local_resource()?;
    ensure_loaded_unchecked(model_id, accelerator)
}

/// Release the resident engine and return hundreds of MB to several GB of memory.
/// Test-only convenience: production callers use the fallible `try_unload`.
#[cfg(test)]
pub fn unload() {
    let _ = try_unload();
}

/// Release the cached model unless a file transcription owns the native resource.
/// A request refused by an active file job is remembered and runs when that
/// job's lease is dropped, so switching away from local mode never leaves the
/// model resident because of a transient file job.
pub fn try_unload() -> Result<(), String> {
    match acquire_local_resource() {
        Ok(_resource) => {
            PENDING_UNLOAD.store(false, std::sync::atomic::Ordering::SeqCst);
            unload_unchecked();
            Ok(())
        }
        Err(error) => {
            // `reserve_local` only fails while a file job owns the engine.
            PENDING_UNLOAD.store(true, std::sync::atomic::Ordering::SeqCst);
            Err(error)
        }
    }
}

fn unload_unchecked() {
    let mut cache = CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(entry) = cache.take() {
        log::info!("Unloading GGUF ASR model: {}", entry.model_id);
    }
    mark_unloaded();
}

/// 当前绑定的后端字符串，None = 未加载。
/// 读 STATUS 那把小锁，**不碰 CACHE** —— 见 STATUS 的说明。
pub fn current_backend() -> Option<String> {
    STATUS.lock().ok().and_then(|s| s.backend.clone())
}

/// 正在加载中的模型 id，None = 没有加载在进行。
/// 与 `current_backend` 互斥：加载中时后端一定是 None，界面该显示"正在加载"
/// 而不是"模型未加载"。
pub fn loading_model() -> Option<String> {
    STATUS.lock().ok().and_then(|s| s.loading_model.clone())
}

/// Transcribe one chunk of 16 kHz mono f32 PCM.
pub fn transcribe(
    model_id: &str,
    language: &str,
    accelerator: &str,
    samples: &[f32],
    sample_rate: usize,
) -> Result<String, String> {
    let _resource = acquire_local_resource()?;
    // Load and decode under one continuous CACHE lock: releasing it in between let a
    // concurrent call (dictation, History reprocessing, preload) replace the cached
    // model before inference started, so the wrong model could run.
    let mut cache = CACHE
        .lock()
        .map_err(|e| format!("Failed to acquire model cache lock: {}", e))?;
    ensure_loaded_locked(&mut cache, model_id, accelerator)?;
    let entry = cache.as_mut().ok_or("Model is not loaded")?;
    transcribe_locked(entry, samples, sample_rate, language)
}

/// A file job's exclusive binding to the cached session. Dropping it clears the native abort
/// callback even when the worker exits through an error or cancellation path.
pub struct FileSessionLease {
    max_audio_ms: i64,
}

impl FileSessionLease {
    pub fn max_audio_ms(&self) -> i64 {
        self.max_audio_ms
    }
}

impl Drop for FileSessionLease {
    fn drop(&mut self) {
        clear_file_cancel_token();
    }
}

/// Load or reuse the cached model and install the job-scoped cancellation callback.
pub fn prepare_file_session(
    model_id: &str,
    accelerator: &str,
    token: &transcribe_cpp::CancelToken,
) -> Result<FileSessionLease, String> {
    ensure_loaded_unchecked(model_id, accelerator)?;
    let mut cache = CACHE
        .lock()
        .map_err(|e| format!("Failed to acquire model cache lock: {}", e))?;
    let entry = cache.as_mut().ok_or("Model is not loaded")?;
    entry.session.set_cancel_token(token);
    Ok(FileSessionLease {
        max_audio_ms: entry.max_audio_ms,
    })
}

/// Clear the native callback without touching the job's cancellation flag.
pub(crate) fn clear_file_cancel_token() {
    let mut cache = CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(entry) = cache.as_mut() {
        entry.session.clear_cancel_token();
    }
}

/// Run one bounded file window on the already prepared cached session.
pub fn transcribe_file_window(
    samples: &[f32],
    sample_rate: usize,
    language: &str,
) -> Result<String, String> {
    if sample_rate != 16_000 {
        return Err(format!(
            "File ASR expects 16 kHz PCM, received {sample_rate} Hz"
        ));
    }
    let mut cache = CACHE
        .lock()
        .map_err(|e| format!("Failed to acquire model cache lock: {}", e))?;
    let entry = cache.as_mut().ok_or("Model is not loaded")?;
    let _activity_guard = ActivityGuard;
    touch_activity();
    let opts = run_options(
        language,
        &entry.languages,
        entry.supports_itn,
        entry.supports_pnc,
    );
    entry
        .session
        .run(samples, &opts)
        .map(|transcript| transcript.text.trim().to_string())
        .map_err(|error| format!("Inference failed: {}", error))
}

// ── 空闲卸载 ──

/// 最近一次用到引擎的时刻（Unix 毫秒）。加载和转写都会刷新。
static LAST_USE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn touch_activity() {
    LAST_USE_MS.store(now_ms(), std::sync::atomic::Ordering::Relaxed);
}

/// 推理持有 CACHE 锁期间的活动守卫。声明在锁变量之后，因此离开函数时会先
/// 更新时间、再释放锁；空闲线程拿到锁时看到的一定是本次推理完成后的时间。
struct ActivityGuard;

impl Drop for ActivityGuard {
    fn drop(&mut self) {
        touch_activity();
    }
}

/// 当前空闲卸载配置。0 = 永不自动卸载；设置页可动态改为 10 / 30 / 60。
static IDLE_UNLOAD_MINUTES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static IDLE_UNLOADER_STARTED: std::sync::Once = std::sync::Once::new();

pub fn set_idle_unload_minutes(idle_minutes: u64) {
    IDLE_UNLOAD_MINUTES.store(idle_minutes, std::sync::atomic::Ordering::SeqCst);
    if idle_minutes == 0 {
        log::info!("Local model idle unload is disabled; the model will remain in memory");
    } else {
        log::info!(
            "Local model idle unload interval set to {} minutes",
            idle_minutes
        );
    }
}

/// 启动唯一的空闲守护线程。线程每轮读取最新配置，因此设置页修改后立即生效，
/// 无需重复创建线程。到期判断与 cache.take 在同一次加锁内完成；若推理正在运行，
/// 守护线程会等待推理释放锁，再看到 ActivityGuard 刷新的时间，不会误卸载。
///
/// 卸载后的第一次转写需要重新加载和预热（大模型约数秒）；默认值 0 让模型常驻，
/// 内存紧张的用户可主动选择空闲 10 / 30 / 60 分钟后释放。
pub fn spawn_idle_unloader(initial_idle_minutes: u64) {
    set_idle_unload_minutes(initial_idle_minutes);
    IDLE_UNLOADER_STARTED.call_once(|| {
        std::thread::spawn(|| {
            loop {
                std::thread::sleep(std::time::Duration::from_secs(60));
                // 配置为 0 时避免无意义地争用推理锁；拿到锁后还会再读一次，防止
                // 用户恰在这段间隙切换为“不自动卸载”却仍按旧配置卸载一次。
                if IDLE_UNLOAD_MINUTES.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                    continue;
                }

                let Ok(_resource) = acquire_local_resource() else {
                    continue;
                };

                let mut cache = match CACHE.lock() {
                    Ok(cache) => cache,
                    Err(error) => {
                        log::warn!(
                            "Failed to acquire lock during local model idle check: {}",
                            error
                        );
                        continue;
                    }
                };
                let idle_minutes = IDLE_UNLOAD_MINUTES.load(std::sync::atomic::Ordering::SeqCst);
                if idle_minutes == 0 {
                    continue;
                }
                let idle_ms = idle_minutes.saturating_mul(60).saturating_mul(1000);
                if cache.is_none() {
                    continue;
                }

                let last = LAST_USE_MS.load(std::sync::atomic::Ordering::Relaxed);
                if last == 0 || now_ms().saturating_sub(last) < idle_ms {
                    continue;
                }

                if let Some(entry) = cache.take() {
                    log::info!(
                        "Local model was idle for {} minutes; unloaded to free memory: {}",
                        idle_minutes,
                        entry.model_id
                    );
                    // 这里是直接 take 而不是走 unload()（已经持着 CACHE 锁了），
                    // 所以状态镜像要自己同步，否则诊断页会一直报着已卸载的后端。
                    mark_unloaded();
                }
            }
        });
    });
}

// 注：曾有个 `is_gguf_model()` 用于在 sherpa / GGUF 之间分派。1c 之后本地只剩
// 这一个引擎，分派没有意义，已删除。catalog 里的 id 仍保留 `-gguf` 后缀 ——
// 它现在的作用是让新权重目录和上一代 ONNX 目录不撞名，从而让旧模型回收能靠
// 目录名白名单精确定位（见 local_asr::LEGACY_MODEL_IDS）。

#[cfg(test)]
mod tests {
    use super::*;

    const SR_U: usize = 16000;

    #[test]
    fn file_admission_blocks_local_operations_until_released() {
        let mut admission = NativeAdmission::default();
        admission.reserve_file("test-file-job").unwrap();
        assert!(admission.reserve_local().is_err());
        admission.release_file("test-file-job");
        admission.reserve_local().unwrap();
        admission.release_local();
    }

    #[test]
    fn file_window_rejects_non_16k_sample_rate() {
        let error = transcribe_file_window(&[], 8_000, "auto").unwrap_err();
        assert!(error.contains("16 kHz"), "unexpected error: {error}");
    }

    #[test]
    fn pending_unload_runs_once_the_file_lease_releases() {
        let Ok(lease) = acquire_file_resource("pending-unload-test") else {
            eprintln!("skip: the local engine is busy with a parallel test");
            return;
        };

        assert!(try_unload().is_err());
        assert!(PENDING_UNLOAD.load(std::sync::atomic::Ordering::SeqCst));

        drop(lease);

        assert!(!PENDING_UNLOAD.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn file_session_drop_clears_the_native_cancel_callback() {
        let id = "sensevoice-small-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} not downloaded");
            return;
        }
        init_backends();
        let token = transcribe_cpp::CancelToken::new();
        let session = prepare_file_session(id, "auto", &token).unwrap();
        token.cancel();
        drop(session);

        let result = transcribe(id, "auto", "auto", &read_test_wav(), SR_U);
        assert!(
            result.is_ok(),
            "a dropped file session must clear its cancelled callback"
        );
        unload();
    }

    /// 读 16 kHz / mono / 16-bit WAV 为 f32（只够读我们自己的测试音频）。
    fn read_wav(name: &str) -> Vec<f32> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(name);
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("resources/{name}: {e}"));
        assert_eq!(&bytes[0..4], b"RIFF");
        pcm16le_to_f32(&bytes[44..]).collect()
    }

    fn read_test_wav() -> Vec<f32> {
        read_wav("test_zh.wav")
    }

    /// 英文测试音频。纯英文模型（parakeet-unified-en）在中文音频上输出**空字符串**，
    /// 拿 test_zh.wav 测它只会得到一条看不出原因的"输出为空"。
    /// 由 dev-scripts/make-test-en-wav.ps1 生成，可重现。
    fn read_test_en_wav() -> Vec<f32> {
        read_wav("test_en.wav")
    }

    /// 模型没下载就跳过（CI / 干净机器上不该因为缺几百 MB 权重而红）。
    fn model_present(model_id: &str) -> bool {
        find_gguf(&model_dir(model_id)).is_ok()
    }

    fn run(model_id: &str, repeats: usize) -> String {
        run_with(model_id, repeats, read_test_wav(), "auto")
    }

    /// `language` 走的是真实的 `transcribe()` 入口，所以这些测试也在过
    /// `resolve_language`（例如把 `en` 解析成 nemotron 要的 `en-US`）。
    fn run_with(model_id: &str, repeats: usize, base: Vec<f32>, language: &str) -> String {
        init_backends();
        assert!(
            !transcribe_cpp::devices().is_empty(),
            "没有注册到任何计算设备：DLL 没放到 exe 旁边？"
        );
        let mut pcm = Vec::with_capacity(base.len() * repeats);
        for _ in 0..repeats {
            pcm.extend_from_slice(&base);
        }
        transcribe(model_id, language, "auto", &pcm, SR_U).expect("转写失败")
    }

    /// SenseVoice：转写要出中文，且**必须有标点**。
    /// 标点靠 RunOptions 的 itn=on 打开（默认走 <|woitn|> 分支、没有标点），
    /// 这条断言就是防止哪天有人把 itn 改回 Default 而没人发现。
    #[test]
    fn sensevoice_gguf_has_punctuation() {
        let id = "sensevoice-small-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        let text = run(id, 3);
        assert!(!text.trim().is_empty(), "输出为空");
        assert!(
            text.chars().any(|c| "，。！？、".contains(c)),
            "SenseVoice 输出没有标点，itn 开关可能失效了: {text:?}"
        );
        // 特殊标签不该漏到最终文本里
        assert!(!text.contains("<|"), "输出残留特殊标签: {text:?}");
        unload();
    }

    /// Qwen3-ASR：自带标点，且输出不该带 `<asr_text>` 这类模板前缀
    /// （sherpa 的 ONNX 导出会带，需要额外清洗；ggml 这条路不需要）。
    fn assert_qwen3_output(id: &str) {
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        let text = run(id, 3);
        // 打出来便于人眼比对不同量化档的输出质量（Q4_K_M 这种激进量化最容易
        // 在这里露出马脚：错字、漏字、标点乱）
        eprintln!("[text] {id}: {text}");
        assert!(!text.trim().is_empty(), "{id} 输出为空");
        assert!(
            !text.contains("<asr_text>") && !text.contains("<|"),
            "{id} 输出带模板前缀/特殊标签: {text:?}"
        );
        assert!(
            text.chars().any(|c| "，。！？、".contains(c)),
            "{id} 输出没有标点: {text:?}"
        );
        unload();
    }

    #[test]
    fn qwen3_06b_gguf_is_clean_and_punctuated() {
        assert_qwen3_output("qwen3-asr-0.6b-gguf");
    }

    /// 1.7B 与 0.6B 同族同契约，只是更大更准更慢，行为断言完全一样。
    #[test]
    fn qwen3_17b_gguf_is_clean_and_punctuated() {
        assert_qwen3_output("qwen3-asr-1.7b-gguf");
    }

    /// 1.7B 的 Q4_K_M 档。量化更狠，但契约不变 —— 这条守的是"换量化档不该改变
    /// 输出形态"（比如更低的量化位宽让模型开始吐特殊标签或丢标点）。
    #[test]
    fn qwen3_17b_q4_gguf_is_clean_and_punctuated() {
        assert_qwen3_output("qwen3-asr-1.7b-q4-gguf");
    }

    /// Parakeet Unified EN：英文专用。标点、大小写、数字规范化都是模型固有行为
    /// （ITN/PNC 开关它都报 unsupported），所以这里断言的是"默认就该有"。
    ///
    /// 同时钉住 `language="en"` 这条路：parakeet 自报的语种码是裸 `en`，
    /// `resolve_language` 应当精确命中、原样传过去。
    #[test]
    fn parakeet_en_gguf_is_punctuated_and_capitalized() {
        let id = "parakeet-unified-en-0.6b-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        let text = run_with(id, 1, read_test_en_wav(), "en");
        eprintln!("[text] {id}: {text}");
        assert!(!text.trim().is_empty(), "{id} 输出为空");
        assert!(
            !text.contains("<|") && !text.contains('<'),
            "残留特殊标签: {text:?}"
        );
        assert!(
            text.contains('.') || text.contains(','),
            "{id} 英文输出没有标点: {text:?}"
        );
        assert!(
            text.chars().any(|c| c.is_ascii_uppercase()),
            "{id} 输出没有大写字母，capitalization 失效？: {text:?}"
        );
        unload();
    }

    /// Nemotron 3.5: the first model in this catalog that accepts only **regional
    /// locales**.
    ///
    /// The point of this test is not transcription quality but that `language="en"`
    /// does not fail: the UI supplies a bare code from `speechInput.language`, and
    /// without `resolve_language` mapping it to `en-US` the engine returns
    /// `unsupported language (status 10)`, so every dictation after choosing English
    /// would fail. Asserting output is enough to prove the mapping works.
    #[test]
    fn nemotron_gguf_accepts_a_bare_language_code() {
        let id = "nemotron-asr-streaming-0.6b-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        let text = run_with(id, 1, read_test_en_wav(), "en");
        eprintln!("[text] {id} (language=en): {text}");
        assert!(
            !text.trim().is_empty(),
            "{id} 在 language=en 下输出为空 —— locale 映射可能失效了"
        );
        // auto 检测模式会在原始 token 流里插 <en-US> 这类标签，库默认会清掉。
        // 漏到最终文本里就会被当成用户说的话插进目标程序。
        assert!(
            !text.contains('<') && !text.contains('>'),
            "残留语种标签: {text:?}"
        );
        unload();
    }

    /// 多语种模型选到它不支持的语种时不该报错。nemotron 支持 zh-CN，
    /// 所以这里顺便验证中文也能走通（它是目录里唯一同时覆盖中英的新模型）。
    #[test]
    fn nemotron_gguf_handles_chinese_via_locale_mapping() {
        let id = "nemotron-asr-streaming-0.6b-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        let text = run_with(id, 3, read_test_wav(), "zh");
        eprintln!("[text] {id} (language=zh): {text}");
        assert!(!text.trim().is_empty(), "{id} 在 language=zh 下输出为空");
        assert!(
            !text.contains('<') && !text.contains('>'),
            "残留语种标签: {text:?}"
        );
        unload();
    }

    /// Fun-ASR Nano：和 SenseVoice 一样，标点挂在 ITN 开关上（探针里用
    /// `RunOptions::default()` 跑出来是**没有标点**的）。这条走生产路径，
    /// 断言 `run_options()` 的 itn 门控确实把标点开出来了。
    /// 它还是个 audio-LLM（带 chat template），所以顺带守住"别把模板前缀吐出来"。
    #[test]
    fn funasr_nano_gguf_is_clean_and_punctuated() {
        let id = "funasr-nano-2512-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        let text = run(id, 3);
        eprintln!("[text] {id}: {text}");
        assert!(!text.trim().is_empty(), "输出为空");
        assert!(
            text.chars().any(|c| "，。！？、".contains(c)),
            "Fun-ASR Nano 输出没有标点，itn 门控失效了？: {text:?}"
        );
        assert!(
            !text.contains("<|") && !text.contains("<asr_text>") && !text.contains("im_start"),
            "输出残留模板/特殊标签: {text:?}"
        );
        unload();
    }

    /// 不支持 ITN 的模型族不该被请求 ITN —— 否则库每次转写都打一条
    /// "does not support itn control" 的 WARN，把日志刷脏。
    #[test]
    fn itn_is_only_requested_when_the_family_supports_it() {
        let supported = run_options("auto", &[], true, false);
        assert_eq!(supported.itn, Itn::On);
        assert_eq!(supported.pnc, Pnc::Default);

        let unsupported = run_options("auto", &[], false, false);
        assert_eq!(unsupported.itn, Itn::Default);
        assert_eq!(unsupported.pnc, Pnc::Default);
    }

    /// 裸码族（SenseVoice / Fun-ASR / Qwen3-ASR）的清单，用于下面几条断言。
    fn bare_codes() -> Vec<String> {
        ["zh", "yue", "en", "ja", "ko"]
            .iter()
            .map(|s| s.to_string())
            .collect()
    }

    /// nemotron-3.5 的真实清单（截取，保留顺序 —— `en` 要解析成 `en-US` 而不是
    /// `en-GB`，靠的就是顺序）。
    fn nemotron_locales() -> Vec<String> {
        ["en-US", "en-GB", "de-DE", "ja-JP", "ko-KR", "zh-CN"]
            .iter()
            .map(|s| s.to_string())
            .collect()
    }

    #[test]
    fn auto_language_means_autodetect() {
        let langs = bare_codes();
        assert!(run_options("auto", &langs, false, false).language.is_none());
        assert!(run_options("", &langs, false, false).language.is_none());
        assert_eq!(
            run_options("zh", &langs, false, false).language.as_deref(),
            Some("zh")
        );
    }

    /// 裸码族的行为必须和加 `resolve_language` 之前完全一样，否则这个改动就把
    /// 已发布的三个模型搞坏了。
    #[test]
    fn bare_language_codes_pass_through_unchanged() {
        let langs = bare_codes();
        for code in ["zh", "en", "ja", "ko", "yue"] {
            assert_eq!(
                resolve_language(code, &langs).as_deref(),
                Some(code),
                "{code} 在裸码族上不该被改写"
            );
        }
    }

    /// nemotron-3.5 只认带地区的 locale，`en` 必须被解析成 `en-US`。
    /// 不做这层映射的话，用户在设置里选「英语」会得到
    /// `unsupported language (status 10)`，整次转写失败。
    #[test]
    fn bare_code_maps_to_the_models_regional_locale() {
        let langs = nemotron_locales();
        assert_eq!(resolve_language("en", &langs).as_deref(), Some("en-US"));
        assert_eq!(resolve_language("zh", &langs).as_deref(), Some("zh-CN"));
        assert_eq!(resolve_language("ja", &langs).as_deref(), Some("ja-JP"));
        assert_eq!(resolve_language("de", &langs).as_deref(), Some("de-DE"));
        assert_eq!(resolve_language("ko", &langs).as_deref(), Some("ko-KR"));
        // 大小写不该影响匹配
        assert_eq!(resolve_language("EN", &langs).as_deref(), Some("en-US"));
    }

    /// 模型没广告的语种回落到自动检测，而不是把原串硬塞过去让它报错。
    /// 例：给只有 `["en"]` 的 parakeet-unified-en 选中文。
    #[test]
    fn unsupported_language_falls_back_to_autodetect() {
        let english_only = vec!["en".to_string()];
        assert_eq!(resolve_language("en", &english_only).as_deref(), Some("en"));
        assert!(resolve_language("zh", &english_only).is_none());
        assert!(resolve_language("ko", &english_only).is_none());
    }

    /// 语种无关的模型（清单为空）没有可比对象，保持原样透传。
    #[test]
    fn empty_language_list_passes_the_request_through() {
        assert_eq!(resolve_language("zh", &[]).as_deref(), Some("zh"));
        assert!(resolve_language("auto", &[]).is_none());
    }

    /// 内嵌的预热音频必须能解析出足够的样本。这条防的是 include_bytes! 的路径
    /// 写错或资源文件被换掉 —— 那样预热会静默变成空操作，第一次口述又会慢回去。
    #[test]
    fn warmup_wav_yields_usable_pcm() {
        let n = WARMUP_WAV
            .get(44..)
            .unwrap_or(&[])
            .chunks_exact(2)
            .take(WARMUP_SEC * 16000)
            .count();
        assert!(
            n >= 16000,
            "预热音频只解析出 {n} 个样本（不足 1 秒），include_bytes! 路径或资源文件有问题"
        );
    }

    /// 加载完成后引擎必须已经预热过：紧接着的第一次转写不该再有 pipeline 编译
    /// 那种量级的额外开销。用"第一次 ≈ 第二次"来验证，比断言绝对耗时稳。
    #[test]
    fn first_transcribe_after_load_is_not_slower_than_the_second() {
        let id = "sensevoice-small-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        unload();
        let base = read_test_wav();

        // 这一次含加载 + 预热
        let t_load = std::time::Instant::now();
        let _ = transcribe(id, "auto", "auto", &base, SR_U).expect("转写失败");
        let load_and_first = t_load.elapsed().as_secs_f64();

        let t1 = std::time::Instant::now();
        let _ = transcribe(id, "auto", "auto", &base, SR_U).expect("转写失败");
        let first = t1.elapsed().as_secs_f64();

        let t2 = std::time::Instant::now();
        let _ = transcribe(id, "auto", "auto", &base, SR_U).expect("转写失败");
        let second = t2.elapsed().as_secs_f64();

        eprintln!(
            "[perf] {id}: load+warmup+run={load_and_first:.3}s then {first:.3}s / {second:.3}s"
        );
        // 预热到位时两次稳定态解码应该接近；给 3 倍余量吸收调度噪声
        assert!(
            first < second * 3.0 + 0.3,
            "加载后的第一次解码 {first:.3}s 远慢于第二次 {second:.3}s，预热没生效？"
        );
        unload();
    }

    /// 走生产路径（accelerator="auto"）跑一遍，打印实际绑定的后端和 RTF。
    ///
    /// 不断言"必须是 vulkan" —— 没 GPU 的机器也得能过。断言的是一个宽松的 RTF
    /// 上限：正常情况下最慢的 1.7B 纯 CPU 也在 0.4 左右，超过 2.0 说明有东西
    /// 严重不对（回落到了病态路径、或者 n_threads 没生效之类）。
    #[test]
    fn report_backend_and_rtf() {
        let ids = ALL_MODELS;
        let base = read_test_wav();
        let repeats = 3;
        let audio_sec = (base.len() * repeats) as f64 / SR_U as f64;

        for id in ids {
            if !model_present(id) {
                eprintln!("skip: {id} 未下载");
                continue;
            }
            // 预热一次（首次含图构建/显存分配），再计时
            let _ = run(id, repeats);
            let t0 = std::time::Instant::now();
            let text = run(id, repeats);
            let secs = t0.elapsed().as_secs_f64();
            let rtf = secs / audio_sec;
            eprintln!(
                "[perf] {id}: backend={} {:.3}s rtf={:.3} audio={:.2}s text_len={}",
                current_backend().unwrap_or_else(|| "?".into()),
                secs,
                rtf,
                audio_sec,
                text.chars().count()
            );
            assert!(
                rtf < 2.0,
                "{id} 的 RTF {rtf:.3} 异常高（backend={:?}）",
                current_backend()
            );
            unload();
        }
    }

    /// `accelerator="cpu"` 必须真的绑到 CPU 上。
    ///
    /// 这是用户遇到 GPU 驱动问题时的逃生口：机器上有可用 Vulkan 设备、但设置里
    /// 选了 CPU，就不能悄悄还跑在 GPU 上。没 GPU 的机器上这条自然也成立。
    #[test]
    fn forcing_cpu_binds_cpu_even_when_a_gpu_exists() {
        let id = "sensevoice-small-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        init_backends();
        let has_gpu = transcribe_cpp::devices().iter().any(|d| d.kind != "cpu");
        eprintln!("[info] GPU 设备存在: {has_gpu}");

        let base = read_test_wav();
        let text = transcribe(id, "auto", "cpu", &base, SR_U).expect("转写失败");
        assert!(!text.trim().is_empty(), "强制 CPU 后输出为空");
        let backend = current_backend().unwrap_or_default();
        assert!(
            backend.to_lowercase().contains("cpu"),
            "设置要求 CPU，实际绑定到了 {backend:?}"
        );
        unload();
    }

    // ── 调优探针（默认 #[ignore]，手动跑）──
    //
    // 这两条不是回归测试，是"把库暴露的旋钮实测一遍"的实验台，结论记在
    // dev-docs/local-asr-ggml-migration.md。留在仓库里是因为下次换模型/换
    // transcribe.cpp 版本时还要再跑一遍，重写比留着贵。
    //
    //   cargo test --release footprint_report -- --ignored --nocapture --test-threads=1
    //   cargo test --release decode_knobs_report -- --ignored --nocapture --test-threads=1

    const ALL_MODELS: [&str; 5] = [
        "sensevoice-small-gguf",
        "funasr-nano-2512-gguf",
        "qwen3-asr-0.6b-gguf",
        "qwen3-asr-1.7b-q4-gguf",
        "qwen3-asr-1.7b-gguf",
    ];

    /// 每个模型加载后的真实内存占用。权重体积 ≠ 内存占用，catalog 里写给用户看的
    /// "内存占用 X" 应该照这里的实测值写。
    #[test]
    #[ignore]
    fn footprint_report() {
        init_backends();
        let base = read_test_wav();
        for id in ALL_MODELS {
            if !model_present(id) {
                eprintln!("skip: {id} 未下载");
                continue;
            }
            unload();
            std::thread::sleep(std::time::Duration::from_secs(2)); // 等工作集回落
            let before = process_memory_mb();
            transcribe(id, "auto", "auto", &base, SR_U).expect("转写失败");
            let after = process_memory_mb();
            let limits = CACHE
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|e| e.session.limits().ok());
            eprintln!(
                "[mem] {id}: {before} MB -> {after} MB (delta {} MB) limits={:?}",
                after.saturating_sub(before),
                limits
            );
        }
        unload();
    }

    /// Bring-up probe for a candidate new model family: capabilities, output shape, language parameters, and speed.
    ///
    /// This gate is required before adding a **new architecture** (not just a new quantization variant), especially for audio-LLM
    /// families with a chat template, which may emit the template prefix as part of the text (the previous ONNX
    /// funasr-nano required extra cleanup). Put the weights under
    /// `%LOCALAPPDATA%\com.sayit.app\models\<dir>\`; they do not need to be added to the catalog first.
    #[test]
    #[ignore]
    fn new_family_probe() {
        init_backends();
        let base = read_test_wav();
        let mut pcm = Vec::new();
        for _ in 0..3 {
            pcm.extend_from_slice(&base);
        }
        let audio_sec = pcm.len() as f64 / SR_U as f64;

        for dir in ["funasr-nano-2512-gguf"] {
            let path = match find_gguf(&model_dir(dir)) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("skip: {dir} ({e})");
                    continue;
                }
            };
            let t_load = std::time::Instant::now();
            let model = Model::load_with(
                &path,
                &ModelOptions {
                    backend: Backend::Auto,
                    device: None,
                    ..ModelOptions::default()
                },
            )
            .expect("model load failed");
            let load_ms = t_load.elapsed().as_millis();
            let caps = model
                .capabilities()
                .expect("failed to read model capabilities");
            eprintln!(
                "[probe] {dir}: arch={} variant={} backend={} load={load_ms}ms itn={} pnc={} \
                 lang_detect={} n_langs={} max_ts={:?} max_audio={:.1}min",
                model.arch(),
                model.variant(),
                model.backend(),
                model.supports(Feature::Itn),
                model.supports(Feature::Pnc),
                caps.supports_language_detect,
                caps.languages.len(),
                caps.max_timestamp_kind,
                caps.max_audio_ms as f64 / 60_000.0,
            );

            let mut s = model.session().expect("failed to open session");
            // What happens when a family with lang_detect=false receives None (auto)? Compare it with explicit "zh".
            for lang in [None, Some("zh")] {
                let opts = RunOptions {
                    language: lang.map(str::to_string),
                    ..Default::default()
                };
                let _ = s.run(&pcm, &opts); // warmup
                let mem = process_memory_mb();
                let t = std::time::Instant::now();
                match s.run(&pcm, &opts) {
                    Ok(tr) => eprintln!(
                        "[probe] {dir} lang={lang:?}: rtf={:.3} mem={mem}MB detected={:?} text={}",
                        t.elapsed().as_secs_f64() / audio_sec,
                        tr.language,
                        tr.text.trim()
                    ),
                    Err(e) => eprintln!("[probe] {dir} lang={lang:?}: transcription failed: {e}"),
                }
            }
        }
    }

    /// Stability probe for automatic language detection: does qwen3 misclassify **short audio + auto**?
    /// (User report: in the recognition test, the 1.7B model classified a 3-second Mandarin test clip as Cantonese.)
    /// Three comparisons: cold-start direct run / run after warmup (matching the production path) / explicit zh.
    #[test]
    #[ignore]
    fn language_detect_report() {
        init_backends();
        // Single pass, no repetition - use the same duration as run_asr_benchmark in the recognition test.
        let base = read_test_wav();
        eprintln!("[lang] clip = {:.2}s", base.len() as f64 / SR_U as f64);
        for id in [
            "qwen3-asr-0.6b-gguf",
            "qwen3-asr-1.7b-q4-gguf",
            "qwen3-asr-1.7b-gguf",
        ] {
            if !model_present(id) {
                eprintln!("skip: {id} not downloaded");
                continue;
            }
            let path = find_gguf(&model_dir(id)).unwrap();
            let model = Model::load_with(
                &path,
                &ModelOptions {
                    backend: Backend::Auto,
                    device: None,
                    ..ModelOptions::default()
                },
            )
            .expect("model load failed");
            let mut s = model.session().expect("failed to open session");
            for i in 0..3 {
                let tr = s
                    .run(&base, &RunOptions::default())
                    .expect("transcription failed");
                eprintln!(
                    "[lang] {id} auto#{i}: detected={:?} text={}",
                    tr.language,
                    tr.text.trim()
                );
            }
            // Reproduce the production path: warm up with the first 2 seconds, then run the full clip.
            let warm: Vec<f32> = base.iter().copied().take(2 * SR_U).collect();
            let _ = s.run(&warm, &RunOptions::default());
            let tr = s
                .run(&base, &RunOptions::default())
                .expect("transcription failed");
            eprintln!(
                "[lang] {id} after-warmup: detected={:?} text={}",
                tr.language,
                tr.text.trim()
            );
            let tr = s
                .run(
                    &base,
                    &RunOptions {
                        language: Some("zh".into()),
                        ..Default::default()
                    },
                )
                .expect("transcription failed");
            eprintln!(
                "[lang] {id} lang=zh: detected={:?} text={}",
                tr.language,
                tr.text.trim()
            );
        }
    }

    /// Decode-knob scan: speculative decoding draft length, decoding context limit, and timestamp granularity.
    /// Scan only the two slowest autoregressive models - they are the only ones with substantial decoding overhead to save.
    #[test]
    #[ignore]
    fn decode_knobs_report() {
        init_backends();
        let base = read_test_wav();
        let mut pcm = Vec::new();
        for _ in 0..3 {
            pcm.extend_from_slice(&base);
        }
        let audio_sec = pcm.len() as f64 / SR_U as f64;

        for id in ["qwen3-asr-0.6b-gguf", "qwen3-asr-1.7b-gguf"] {
            if !model_present(id) {
                eprintln!("skip: {id} not downloaded");
                continue;
            }
            let path = find_gguf(&model_dir(id)).unwrap();
            let model = Model::load_with(
                &path,
                &ModelOptions {
                    backend: Backend::Auto,
                    device: None,
                    ..ModelOptions::default()
                },
            )
            .expect("model load failed");
            let caps = model
                .capabilities()
                .expect("failed to read model capabilities");
            eprintln!(
                "[caps] {id}: backend={} spec_decode={} streaming={} max_ts={:?} max_audio_ms={}",
                model.backend(),
                caps.supports_spec_decode,
                caps.supports_streaming,
                caps.max_timestamp_kind,
                caps.max_audio_ms
            );

            // (1) n_ctx: 0 = model limit. Track three things: max_kv_bytes, actual memory, and
            // **how much audio it can handle** (n_ctx also determines effective_max_audio_ms; setting it too low forces
            // long dictation into chunks). The order intentionally alternates to rule out the illusion that "the one run first is slower"
            // caused by frequency scaling/cache effects.
            for n_ctx in [0, 8192, 2048, 8192, 0] {
                let mut s = model
                    .session_with(&SessionOptions {
                        n_ctx,
                        ..Default::default()
                    })
                    .expect("failed to open session");
                let limits = s.limits().unwrap();
                let opts = RunOptions::default();
                let _ = s.run(&pcm, &opts); // warmup
                let mem = process_memory_mb();
                let t = std::time::Instant::now();
                let _ = s.run(&pcm, &opts).expect("transcription failed");
                eprintln!(
                    "[n_ctx] {id} n_ctx={n_ctx}: eff={} max_audio={:.1}min max_kv={:.0}MB mem={mem}MB rtf={:.3}",
                    limits.effective_n_ctx,
                    limits.effective_max_audio_ms as f64 / 60_000.0,
                    limits.max_kv_bytes as f64 / (1024.0 * 1024.0),
                    t.elapsed().as_secs_f64() / audio_sec
                );
            }

            // (2) spec_k_drafts: -1 = family default, 0 = off, positive values = number of tokens to guess per step.
            let mut s = model.session().expect("failed to open session");
            for k in [-1, 0, 2, 4, 8] {
                let opts = RunOptions {
                    spec_k_drafts: k,
                    ..Default::default()
                };
                let _ = s.run(&pcm, &opts); // warm up this configuration
                let t = std::time::Instant::now();
                let out = s.run(&pcm, &opts);
                match out {
                    Ok(tr) => eprintln!(
                        "[spec] {id} k={k}: rtf={:.3} text_len={}",
                        t.elapsed().as_secs_f64() / audio_sec,
                        tr.text.chars().count()
                    ),
                    Err(e) => eprintln!("[spec] {id} k={k}: transcription failed: {e}"),
                }
            }

            // (3) Timestamp granularity: we never use timestamps; Auto lets the library produce "the finest granularity supported by the model".
            for ts in [TimestampKind::Auto, TimestampKind::None] {
                let opts = RunOptions {
                    timestamps: ts,
                    ..Default::default()
                };
                let _ = s.run(&pcm, &opts);
                let t = std::time::Instant::now();
                let _ = s.run(&pcm, &opts).expect("transcription failed");
                eprintln!(
                    "[ts] {id} {:?}: rtf={:.3}",
                    ts,
                    t.elapsed().as_secs_f64() / audio_sec
                );
            }
        }
    }

    #[test]
    #[ignore]
    fn new_models_probe() {
        init_backends();
        let base = read_test_en_wav();
        let audio_sec = base.len() as f64 / 16000.0;

        for id in [
            "gigaam-v4-e2e-rnnt-gguf",
            "parakeet-ultra-gguf",
            "nemotron-labs-unified-asr-0.6b-gguf",
            "canary-1b-v2-gguf",
            "cohere-transcribe-2-nano-gguf",
            "sensevoice-small-gguf",
            "nemotron-asr-streaming-0.6b-gguf",
        ] {
            if !model_present(id) {
                eprintln!("skip: {id} not downloaded");
                continue;
            }

            unload();
            std::thread::sleep(std::time::Duration::from_secs(2));
            let before = process_memory_mb();

            eprintln!("[new-probe] {id}: starting first run");
            let t0 = Instant::now();
            let text = run_with(id, 1, base.clone(), "en");
            let first_secs = t0.elapsed().as_secs_f64();

            eprintln!("[new-probe] {id}: starting steady run");
            let t1 = Instant::now();
            let text2 = run_with(id, 1, base.clone(), "en");
            let steady_secs = t1.elapsed().as_secs_f64();

            let after = process_memory_mb();
            let backend = current_backend().unwrap_or_else(|| "?".into());
            let rtf = steady_secs / audio_sec;
            let delta = i128::from(after) - i128::from(before);
            eprintln!(
                "[new-probe] id={id} backend={backend} first_secs={first_secs:.3} steady_secs={steady_secs:.3} rtf={rtf:.3} before={before} after={after} delta={delta} text_len={} text={}",
                text2.chars().count(),
                text2.trim()
            );
            assert!(
                !text.trim().is_empty(),
                "{id} first run returned empty text"
            );
            assert!(
                !text2.trim().is_empty(),
                "{id} steady run returned empty text"
            );
        }

        for (id, language, wav_name, expected_word) in [
            (
                "gigaam-v4-e2e-rnnt-gguf",
                "ru",
                "test_ru.wav",
                Some("распознавание"),
            ),
            ("parakeet-ultra-gguf", "uk", "test_uk.wav", None),
            (
                "nemotron-labs-unified-asr-0.6b-gguf",
                "uk",
                "test_uk.wav",
                None,
            ),
            ("canary-1b-v2-gguf", "uk", "test_uk.wav", None),
            ("cohere-transcribe-2-nano-gguf", "zh", "test_zh.wav", None),
        ] {
            if !model_present(id) {
                eprintln!("skip: {id} not downloaded");
                continue;
            }

            let pcm = read_wav(wav_name);
            unload();
            eprintln!("[new-probe-lang] {id} lang={language}: starting spot check");
            let text = run_with(id, 1, pcm, language);
            if let Some(expected_word) = expected_word {
                eprintln!(
                    "[new-probe-lang] {id} lang={language}: {text} (expected sanity word: {expected_word})"
                );
            } else {
                eprintln!("[new-probe-lang] {id} lang={language}: {text}");
            }
            assert!(
                !text.trim().is_empty(),
                "{id} language spot check returned empty text for {language}"
            );
        }

        unload();
    }

    /// 超过模型音频上限时要能自动分段，而不是报错或截断。
    /// SenseVoice 的上限只有 30 s，拿它做这条最省时间。
    #[test]
    fn audio_over_model_limit_is_chunked() {
        let id = "sensevoice-small-gguf";
        if !model_present(id) {
            eprintln!("skip: {id} 未下载");
            return;
        }
        // test_zh.wav 约 3.05 s，重复 12 遍 ≈ 36.6 s > 30 s 上限
        let text = run(id, 12);
        assert!(!text.trim().is_empty(), "长音频输出为空");
        // 12 段内容相同，至少应该比单段长得多，说明后面的段没被丢掉
        let single = run(id, 1);
        assert!(
            text.chars().count() > single.chars().count() * 3,
            "长音频疑似被截断: len={} single={}",
            text.chars().count(),
            single.chars().count()
        );
        unload();
    }
}
