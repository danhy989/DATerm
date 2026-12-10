use crate::{backend::Backend, model::AppResult};
use serde_json::{json, Value};
use std::{
    sync::{atomic::Ordering, Arc, RwLock, RwLockReadGuard},
    time::Duration,
};
use tauri::{async_runtime, ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Error, UpdaterExt};

const IN_USE: &str = "Hãy đóng các phiên và chờ truyền file hoàn tất trước khi cập nhật DATerm.";
const INSTALLING: &str = "DATerm đang cài đặt bản cập nhật.";

#[derive(Default)]
pub struct Operations {
    update: async_runtime::Mutex<()>,
    install: RwLock<()>,
}

impl Operations {
    pub fn installing(&self) -> bool {
        self.install.try_read().is_err()
    }

    pub fn session_start(&self) -> AppResult<RwLockReadGuard<'_, ()>> {
        self.install.try_read().map_err(|_| INSTALLING.into())
    }
}

fn ensure_idle(backend: &Backend) -> AppResult<()> {
    if backend.terminals.count() > 0 || backend.editor_open.load(Ordering::SeqCst) {
        return Err(IN_USE.into());
    }
    Ok(())
}

#[tauri::command]
pub async fn check_and_update(
    app: AppHandle,
    backend: State<'_, Arc<Backend>>,
    operations: State<'_, Operations>,
    progress: Channel<Value>,
) -> AppResult<&'static str> {
    let _update = operations
        .update
        .try_lock()
        .map_err(|_| "DATerm đang kiểm tra hoặc cài đặt bản cập nhật.")?;
    #[cfg(target_os = "linux")]
    {
        use tauri::utils::{config::BundleType, platform::bundle_type};
        match bundle_type() {
            Some(BundleType::Deb) => {}
            Some(BundleType::AppImage) if app.env().appimage.is_some() => {}
            _ => return Ok("packageManager"),
        }
    }
    let updater = match app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(updater) => updater,
        Err(Error::EmptyEndpoints) => return Ok("unconfigured"),
        Err(error) => return Err(format!("Không thể kiểm tra bản cập nhật: {error}")),
    };
    let mut update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => return Ok("current"),
        Err(Error::TargetNotFound(_) | Error::TargetsNotFound(_)) => return Ok("noPackage"),
        Err(error) => return Err(format!("Không thể kiểm tra bản cập nhật: {error}")),
    };
    ensure_idle(&backend)?;
    if update.download_url.scheme() != "https" {
        return Err("URL tải bản cập nhật phải dùng HTTPS.".into());
    }

    let version = update.version.clone();
    let _ = progress.send(json!({"stage":"downloading", "version":version}));
    let mut downloaded = 0u64;
    let mut last_percent = 0;
    update.timeout = Some(Duration::from_secs(300));
    let bytes = update
        .download(
            |size, total| {
                downloaded = downloaded.saturating_add(size as u64);
                if let Some(total) = total.filter(|total| *total > 0) {
                    let percent = (downloaded.min(total) as u128 * 100 / total as u128) as u64;
                    if percent > last_percent {
                        last_percent = percent;
                        let _ = progress.send(
                            json!({"stage":"downloading", "version":version, "percent":percent}),
                        );
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|error| format!("Không thể tải hoặc xác minh bản cập nhật: {error}"))?;

    async_runtime::spawn_blocking(move || {
        let operations = app.state::<Operations>();
        let _install = operations.install.try_write().map_err(|_| IN_USE)?;
        let backend = app.state::<Arc<Backend>>();
        ensure_idle(&backend)?;
        let _ = progress.send(json!({"stage":"installing", "version":version}));
        update
            .install(bytes)
            .map_err(|error| format!("Không thể cài đặt bản cập nhật: {error}"))?;
        // The Windows updater launches the installer, which reopens DATerm.
        backend.allow_exit.store(true, Ordering::SeqCst);
        app.request_restart();
        Ok("restarting")
    })
    .await
    .map_err(|error| format!("Không thể cài đặt bản cập nhật: {error}"))?
}
