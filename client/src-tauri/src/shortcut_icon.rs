//! Icon of the shortcuts that launch this executable, which is what the taskbar shows.
//!
//! When a Start menu or pinned shortcut targets the running executable, the Windows taskbar draws
//! the shortcut's icon on the app's button and ignores the window's own icons, small and big
//! alike. The installer always creates such a shortcut, so in an installed build the window icon
//! never reaches the taskbar. A dev build has no shortcut, so there `set_icon` alone is enough.
//!
//! The window cannot override the shortcut: a relaunch icon (`System.AppUserModel`) set on the
//! window loses to the shortcut while both resolve to the same app id. A separate app id for the
//! window does win, but it detaches the window from the shortcuts, pinned ones included.
//!
//! Changing the shortcut is not enough either: the taskbar keeps the icon it has already read, for
//! a pinned app even after the app has been closed. See `notify_shell`.
//!
//! Only existing shortcuts are changed. A missing one is never created, because the user may have
//! deleted it on purpose.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoTaskMemFree, CoUninitialize, IPersistFile, STGM_READ,
};
use windows::Win32::UI::Shell::{
    FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_UserPinned, IShellLinkW, KF_FLAG_DEFAULT,
    SHCNE_ASSOCCHANGED, SHCNE_UPDATEITEM, SHCNF_IDLIST, SHCNF_PATHW, SHChangeNotify,
    SHGetKnownFolderPath, ShellLink,
};
use windows::core::{GUID, HSTRING, Interface};

use crate::window_icon::WindowIconVariant;

/// Serializes shortcut changes, so the one at startup cannot interleave with the user's choice.
static SHORTCUT_CHANGES: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
struct IconLocation {
    path: PathBuf,
    index: i32,
}

#[derive(Debug, Default)]
struct UpdateReport {
    /// Shortcuts whose icon was changed.
    written: Vec<PathBuf>,
    /// Shortcuts of this executable that could not be changed, and folders that could not be read.
    errors: Vec<String>,
    /// Shortcuts that could not be read, so it is unknown whether they launch this executable.
    unreadable: usize,
}

struct ShortcutFolder {
    path: PathBuf,
    recursive: bool,
}

struct ComApartment;

impl ComApartment {
    fn init() -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|error| format!("CoInitializeEx: {error}"))?;
        Ok(Self)
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/// Gives every shortcut of the running executable the chosen icon and, if any of them changed,
/// makes the taskbar show it.
///
/// Reads and writes files, so it must not run on the main thread.
pub fn apply(variant: WindowIconVariant) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("failed to get the current executable path: {error}"))?;
    let icon = icon_for(variant, &exe)?;
    let _com = ComApartment::init()?;
    let report = {
        let _changes = SHORTCUT_CHANGES
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        update_shortcuts(&user_shortcut_folders()?, &exe, &icon, notify_shell)
    };
    log::info!(
        "[window-icon] shortcuts updated to {}: {} changed, {} failed, {} unreadable",
        variant.as_str(),
        report.written.len(),
        report.errors.len(),
        report.unreadable
    );
    if report.errors.is_empty() {
        Ok(())
    } else {
        Err(report.errors.join("; "))
    }
}

fn icon_for(variant: WindowIconVariant, exe: &Path) -> Result<IconLocation, String> {
    let path = match variant {
        WindowIconVariant::Square => exe.to_path_buf(),
        WindowIconVariant::Plain => {
            let path = exe.with_file_name("resources").join("icon-plain.ico");
            if !path.is_file() {
                return Err(format!("{} is missing", path.display()));
            }
            path
        }
    };
    Ok(IconLocation { path, index: 0 })
}

/// Per-user folders only: the installer works without administrator rights and creates its
/// shortcuts there, and the app has no right to change the shared ones.
fn user_shortcut_folders() -> Result<Vec<ShortcutFolder>, String> {
    Ok(vec![
        ShortcutFolder {
            path: known_folder(&FOLDERID_Programs, "Programs")?,
            recursive: true,
        },
        ShortcutFolder {
            path: known_folder(&FOLDERID_Desktop, "Desktop")?,
            recursive: false,
        },
        ShortcutFolder {
            path: known_folder(&FOLDERID_UserPinned, "UserPinned")?.join("TaskBar"),
            recursive: false,
        },
    ])
}

fn known_folder(id: &GUID, name: &str) -> Result<PathBuf, String> {
    unsafe {
        let raw = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, HANDLE::default())
            .map_err(|error| format!("SHGetKnownFolderPath({name}): {error}"))?;
        let path = raw.to_string();
        CoTaskMemFree(Some(raw.0 as *const _));
        path.map(PathBuf::from)
            .map_err(|error| format!("{name} folder path: {error}"))
    }
}

fn update_shortcuts(
    folders: &[ShortcutFolder],
    exe: &Path,
    icon: &IconLocation,
    notify: impl FnOnce(&[PathBuf]),
) -> UpdateReport {
    let report = point_shortcuts_at(folders, exe, icon);
    if !report.written.is_empty() {
        notify(&report.written);
    }
    report
}

fn point_shortcuts_at(folders: &[ShortcutFolder], exe: &Path, icon: &IconLocation) -> UpdateReport {
    let mut report = UpdateReport::default();
    let mut shortcuts = Vec::new();
    for folder in folders {
        collect_shortcuts(
            &folder.path,
            folder.recursive,
            &mut shortcuts,
            &mut report.errors,
        );
    }
    for path in shortcuts {
        let link = match LoadedShortcut::open(&path) {
            Ok(link) => link,
            Err(_) => {
                report.unreadable += 1;
                continue;
            }
        };
        if !same_executable(&link.target, exe) || link.shows(icon, exe) {
            continue;
        }
        match link.save_icon(&path, icon) {
            Ok(()) => report.written.push(path),
            Err(error) => report.errors.push(format!("{}: {error}", path.display())),
        }
    }
    report
}

fn collect_shortcuts(
    folder: &Path,
    recursive: bool,
    shortcuts: &mut Vec<PathBuf>,
    errors: &mut Vec<String>,
) {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            errors.push(format!("{}: {error}", folder.display()));
            return;
        }
    };
    for entry in entries {
        let (path, kind) = match entry.and_then(|entry| Ok((entry.path(), entry.file_type()?))) {
            Ok(entry) => entry,
            Err(error) => {
                errors.push(format!("{}: {error}", folder.display()));
                continue;
            }
        };
        if kind.is_dir() {
            if recursive {
                collect_shortcuts(&path, true, shortcuts, errors);
            }
        } else if path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("lnk"))
        {
            shortcuts.push(path);
        }
    }
}

/// Compares the names first, so a shortcut to another program never touches its target, which may
/// be on a slow or disconnected drive.
fn same_executable(target: &Path, exe: &Path) -> bool {
    let same_name = match (target.file_name(), exe.file_name()) {
        (Some(target), Some(exe)) => target.eq_ignore_ascii_case(exe),
        _ => false,
    };
    same_name
        && match (target.canonicalize(), exe.canonicalize()) {
            (Ok(target), Ok(exe)) => target == exe,
            _ => false,
        }
}

struct LoadedShortcut {
    link: IShellLinkW,
    file: IPersistFile,
    target: PathBuf,
    icon: IconLocation,
}

impl LoadedShortcut {
    fn open(path: &Path) -> windows::core::Result<Self> {
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            let file: IPersistFile = link.cast()?;
            file.Load(&HSTRING::from(path), STGM_READ)?;
            let mut target = [0u16; 1024];
            link.GetPath(&mut target, std::ptr::null_mut(), 0)?;
            let mut icon = [0u16; 1024];
            let mut index = 0;
            link.GetIconLocation(&mut icon, &mut index)?;
            Ok(Self {
                link,
                file,
                target: path_from_buffer(&target),
                icon: IconLocation {
                    path: path_from_buffer(&icon),
                    index,
                },
            })
        }
    }

    fn shows(&self, icon: &IconLocation, exe: &Path) -> bool {
        // No icon path means the icon of the target, which is how the installer leaves it.
        let current = if self.icon.path.as_os_str().is_empty() {
            exe
        } else {
            &self.icon.path
        };
        self.icon.index == icon.index
            && current
                .as_os_str()
                .eq_ignore_ascii_case(icon.path.as_os_str())
    }

    fn save_icon(&self, path: &Path, icon: &IconLocation) -> windows::core::Result<()> {
        unsafe {
            self.link
                .SetIconLocation(&HSTRING::from(icon.path.as_path()), icon.index)?;
            self.file.Save(&HSTRING::from(path), true)
        }
    }
}

fn path_from_buffer(buffer: &[u16]) -> PathBuf {
    use std::os::windows::ffi::OsStringExt;

    let end = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    PathBuf::from(std::ffi::OsString::from_wide(&buffer[..end]))
}

/// Makes the shell, the taskbar included, read the changed shortcuts again.
///
/// Both notifications are needed. The taskbar of Windows 10, which ExplorerPatcher also brings to
/// Windows 11, refreshes its buttons on `SHCNE_ASSOCCHANGED` only. The taskbar of Windows 11 does
/// not refresh pinned buttons on it and needs `SHCNE_UPDATEITEM` for each shortcut, see
/// <https://crbug.com/1294646>.
///
/// `SHCNE_ASSOCCHANGED` makes the shell drop all its cached icons and the desktop may flash, so
/// call this only after a shortcut has changed.
fn notify_shell(changed: &[PathBuf]) {
    for path in changed {
        let path = HSTRING::from(path.as_path());
        unsafe {
            SHChangeNotify(
                SHCNE_UPDATEITEM,
                SHCNF_PATHW,
                Some(path.as_ptr().cast()),
                None,
            );
        }
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{CoTaskMemFree, STGM_READWRITE};
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, PROPERTYKEY};
    use windows::core::{GUID, PROPVARIANT};

    const APP_ID_KEY: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 5,
    };
    const APP_ID: &str = "com.sayit.test";

    struct Com;

    impl Com {
        fn init() -> Self {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
                .ok()
                .expect("COM must initialize on a test thread");
            Self
        }
    }

    impl Drop for Com {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    struct Fixture {
        root: PathBuf,
        exe: PathBuf,
        plain_icon: PathBuf,
        _com: Com,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("sayit-shortcut-icon-{}", uuid::Uuid::new_v4()));
            let app = root.join("app");
            std::fs::create_dir_all(app.join("resources")).unwrap();
            std::fs::create_dir_all(root.join("Programs").join("Nested")).unwrap();
            std::fs::create_dir_all(root.join("Desktop").join("Nested")).unwrap();
            let exe = app.join("sayit.exe");
            std::fs::write(&exe, b"exe").unwrap();
            let plain_icon = app.join("resources").join("icon-plain.ico");
            std::fs::write(&plain_icon, b"icon").unwrap();
            Self {
                root,
                exe,
                plain_icon,
                _com: Com::init(),
            }
        }

        fn folders(&self) -> Vec<ShortcutFolder> {
            vec![
                ShortcutFolder {
                    path: self.root.join("Programs"),
                    recursive: true,
                },
                ShortcutFolder {
                    path: self.root.join("Desktop"),
                    recursive: false,
                },
            ]
        }

        fn plain(&self) -> IconLocation {
            icon_for(WindowIconVariant::Plain, &self.exe).expect("the plain icon exists")
        }

        fn square(&self) -> IconLocation {
            icon_for(WindowIconVariant::Square, &self.exe).expect("the square icon always exists")
        }

        /// Creates a shortcut the way the installer does: no icon path, an explicit app id.
        fn shortcut(&self, relative: &str, target: &Path) -> PathBuf {
            let path = self.root.join(relative);
            unsafe {
                let link: IShellLinkW =
                    CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
                link.SetPath(&HSTRING::from(target)).unwrap();
                link.SetArguments(&HSTRING::from("--from-shortcut"))
                    .unwrap();
                let store: IPropertyStore = link.cast().unwrap();
                store
                    .SetValue(&APP_ID_KEY, &PROPVARIANT::from(APP_ID))
                    .unwrap();
                store.Commit().unwrap();
                let file: IPersistFile = link.cast().unwrap();
                file.Save(&HSTRING::from(path.as_path()), true).unwrap();
            }
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    struct ShortcutState {
        icon: (String, i32),
        arguments: String,
        app_id: String,
    }

    fn text(buffer: &[u16]) -> String {
        let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
        String::from_utf16(&buffer[..end]).unwrap()
    }

    fn read(path: &Path) -> ShortcutState {
        unsafe {
            let link: IShellLinkW =
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
            let file: IPersistFile = link.cast().unwrap();
            file.Load(&HSTRING::from(path), STGM_READ).unwrap();
            let mut icon = [0u16; 1024];
            let mut index = 0;
            link.GetIconLocation(&mut icon, &mut index).unwrap();
            let mut arguments = [0u16; 1024];
            link.GetArguments(&mut arguments).unwrap();
            let store: IPropertyStore = link.cast().unwrap();
            let value = store.GetValue(&APP_ID_KEY).unwrap();
            let raw = PropVariantToStringAlloc(&value).unwrap();
            let app_id = raw.to_string().unwrap();
            CoTaskMemFree(Some(raw.0 as *const _));
            ShortcutState {
                icon: (text(&icon), index),
                arguments: text(&arguments),
                app_id,
            }
        }
    }

    fn set_icon(path: &Path, icon: &str) {
        unsafe {
            let link: IShellLinkW =
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
            let file: IPersistFile = link.cast().unwrap();
            file.Load(&HSTRING::from(path), STGM_READWRITE).unwrap();
            link.SetIconLocation(&HSTRING::from(icon), 0).unwrap();
            file.Save(&HSTRING::from(path), true).unwrap();
        }
    }

    #[test]
    fn square_is_the_executable_icon_and_plain_is_the_bundled_file() {
        let f = Fixture::new();
        assert_eq!(
            f.square(),
            IconLocation {
                path: f.exe.clone(),
                index: 0
            }
        );
        assert_eq!(
            f.plain(),
            IconLocation {
                path: f.plain_icon.clone(),
                index: 0
            }
        );
    }

    #[test]
    fn plain_without_its_bundled_file_is_an_error() {
        let f = Fixture::new();
        std::fs::remove_file(&f.plain_icon).unwrap();
        let error = icon_for(WindowIconVariant::Plain, &f.exe).unwrap_err();
        assert!(error.contains("icon-plain.ico"), "{error}");
    }

    #[test]
    fn changes_every_shortcut_of_the_executable_and_keeps_the_rest_of_it() {
        let f = Fixture::new();
        let start = f.shortcut("Programs/SayIt.lnk", &f.exe);
        let nested = f.shortcut("Programs/Nested/Renamed.lnk", &f.exe);
        let desktop = f.shortcut("Desktop/SayIt.lnk", &f.exe);

        let report = point_shortcuts_at(&f.folders(), &f.exe, &f.plain());

        assert!(report.errors.is_empty(), "{:?}", report.errors);
        let mut written = report.written;
        written.sort();
        let mut expected = vec![start.clone(), nested.clone(), desktop.clone()];
        expected.sort();
        assert_eq!(written, expected);
        for path in [start, nested, desktop] {
            assert_eq!(
                read(&path),
                ShortcutState {
                    icon: (f.plain_icon.to_string_lossy().into_owned(), 0),
                    arguments: "--from-shortcut".into(),
                    app_id: APP_ID.into(),
                }
            );
        }
    }

    #[test]
    fn leaves_other_programs_alone() {
        let f = Fixture::new();
        let same_name = f.root.join("other").join("sayit.exe");
        std::fs::create_dir_all(same_name.parent().unwrap()).unwrap();
        std::fs::write(&same_name, b"exe").unwrap();
        let other_name = f.root.join("app").join("other.exe");
        std::fs::write(&other_name, b"exe").unwrap();
        let untouched = [
            f.shortcut("Programs/OtherCopy.lnk", &same_name),
            f.shortcut("Programs/Other.lnk", &other_name),
            f.shortcut(
                "Programs/Missing.lnk",
                &f.root.join("gone").join("sayit.exe"),
            ),
            f.shortcut("Desktop/Nested/SayIt.lnk", &f.exe),
        ];
        let own = f.shortcut("Programs/SayIt.lnk", &f.exe);
        let before: Vec<_> = untouched
            .iter()
            .map(|p| std::fs::read(p).unwrap())
            .collect();

        let report = point_shortcuts_at(&f.folders(), &f.exe, &f.plain());

        assert_eq!(report.written, vec![own]);
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        let after: Vec<_> = untouched
            .iter()
            .map(|p| std::fs::read(p).unwrap())
            .collect();
        assert_eq!(before, after);
    }

    #[test]
    fn does_not_rewrite_a_shortcut_that_already_has_the_icon() {
        let f = Fixture::new();
        let path = f.shortcut("Programs/SayIt.lnk", &f.exe);

        // An installer shortcut has no icon path, which already means the executable's icon.
        let untouched = point_shortcuts_at(&f.folders(), &f.exe, &f.square());
        assert!(untouched.written.is_empty(), "{:?}", untouched.written);
        assert_eq!(read(&path).icon.0, "");

        assert_eq!(
            point_shortcuts_at(&f.folders(), &f.exe, &f.plain())
                .written
                .len(),
            1
        );
        let repeated = point_shortcuts_at(&f.folders(), &f.exe, &f.plain());
        assert!(repeated.written.is_empty(), "{:?}", repeated.written);

        assert_eq!(
            point_shortcuts_at(&f.folders(), &f.exe, &f.square())
                .written
                .len(),
            1
        );
        assert_eq!(read(&path).icon, (f.exe.to_string_lossy().into_owned(), 0));
        let back = point_shortcuts_at(&f.folders(), &f.exe, &f.square());
        assert!(back.written.is_empty(), "{:?}", back.written);
    }

    #[test]
    fn replaces_an_icon_that_is_neither_variant() {
        let f = Fixture::new();
        let path = f.shortcut("Programs/SayIt.lnk", &f.exe);
        set_icon(&path, r"C:\Windows\System32\shell32.dll");

        let report = point_shortcuts_at(&f.folders(), &f.exe, &f.square());

        assert_eq!(report.written, vec![path.clone()]);
        assert_eq!(read(&path).icon, (f.exe.to_string_lossy().into_owned(), 0));
    }

    #[test]
    fn a_broken_or_read_only_shortcut_does_not_stop_the_others() {
        let f = Fixture::new();
        std::fs::write(f.root.join("Programs/Broken.lnk"), b"not a shortcut").unwrap();
        let locked = f.shortcut("Programs/Locked.lnk", &f.exe);
        let mut permissions = std::fs::metadata(&locked).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&locked, permissions.clone()).unwrap();
        let own = f.shortcut("Programs/SayIt.lnk", &f.exe);

        let report = point_shortcuts_at(&f.folders(), &f.exe, &f.plain());

        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        std::fs::set_permissions(&locked, permissions).unwrap();
        assert_eq!(report.written, vec![own]);
        assert_eq!(report.unreadable, 1);
        assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
        assert!(
            report.errors[0].contains("Locked.lnk"),
            "{:?}",
            report.errors
        );
    }

    #[test]
    fn a_missing_folder_is_not_an_error() {
        let f = Fixture::new();
        let folders = [ShortcutFolder {
            path: f.root.join("does-not-exist"),
            recursive: true,
        }];
        let report = point_shortcuts_at(&folders, &f.exe, &f.plain());
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        assert!(report.written.is_empty());
    }

    #[test]
    fn notifies_the_shell_only_when_a_shortcut_has_changed() {
        let f = Fixture::new();
        let path = f.shortcut("Programs/SayIt.lnk", &f.exe);
        let mut notified = Vec::new();

        update_shortcuts(&f.folders(), &f.exe, &f.plain(), |changed| {
            notified.push(changed.to_vec())
        });
        assert_eq!(notified, vec![vec![path]]);

        update_shortcuts(&f.folders(), &f.exe, &f.plain(), |changed| {
            notified.push(changed.to_vec())
        });
        assert_eq!(notified.len(), 1, "{notified:?}");
    }
}
