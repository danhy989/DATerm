#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod auth;
mod backend;
mod command;
mod connections;
mod forwarding;
#[cfg(test)]
mod gateway_tests;
mod locale;
mod model;
mod openssh;
mod sftp;
mod terminal;
mod transfer;
mod updater;

use std::sync::{atomic::Ordering, Arc};
use tauri::{Emitter, Manager};

fn main() {
    if let Some(code) = auth::helper() {
        std::process::exit(code);
    }
    let backend = Arc::new(backend::Backend::new());
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(backend)
        .manage(updater::Operations::default())
        .invoke_handler(tauri::generate_handler![
            backend::dispatch,
            backend::start_session,
            updater::check_and_update
        ])
        .setup(|app| {
            create_menu(app.handle())?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "quit-daterm" {
                let _ = app.emit_to("main", "request-exit", ());
                return;
            }
            let action = match event.id().as_ref() {
                "new-host" => "newHost",
                "local-terminal" => "local",
                "close-tab" => "closeTab",
                "check-for-updates" => "checkForUpdates",
                _ => return,
            };
            let _ = app.emit_to("main", "app-action", serde_json::json!({"action": action}));
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let backend = window.state::<Arc<backend::Backend>>();
                if window.state::<updater::Operations>().installing() {
                    api.prevent_close();
                    return;
                }
                if (backend.terminals.count() > 0 || backend.editor_open.load(Ordering::SeqCst))
                    && !backend.allow_exit.load(Ordering::SeqCst)
                {
                    api.prevent_close();
                    let _ = window.emit("request-exit", ());
                } else {
                    window.app_handle().exit(0);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Không khởi động được DATerm")
        .run(|app, event| {
            let backend = app.state::<Arc<backend::Backend>>();
            match event {
                tauri::RunEvent::ExitRequested { api, .. }
                    if !backend.allow_exit.load(Ordering::SeqCst)
                        && app.state::<updater::Operations>().installing() =>
                {
                    api.prevent_exit();
                }
                tauri::RunEvent::ExitRequested { api, .. }
                    if (backend.terminals.count() > 0
                        || backend.editor_open.load(Ordering::SeqCst))
                        && !backend.allow_exit.load(Ordering::SeqCst) =>
                {
                    api.prevent_exit();
                    let _ = app.emit_to("main", "request-exit", ());
                }
                tauri::RunEvent::Exit => backend.terminals.stop_all(),
                _ => {}
            }
        });
}

fn create_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    let about = PredefinedMenuItem::about(
        app,
        Some(&locale::text("About DATerm")),
        Some(AboutMetadata {
            name: Some("DATerm".into()),
            version: Some(app.package_info().version.to_string()),
            ..Default::default()
        }),
    )?;
    let quit = MenuItem::with_id(
        app,
        "quit-daterm",
        locale::text("Quit DATerm"),
        true,
        Some(if cfg!(target_os = "macos") {
            "Cmd+Q"
        } else {
            "Ctrl+Shift+Q"
        }),
    )?;
    let check_for_updates = MenuItem::with_id(
        app,
        "check-for-updates",
        locale::text("Check for Updates…"),
        true,
        None::<&str>,
    )?;
    let application = Submenu::with_items(app, "DATerm", true, &[&about, &check_for_updates, &quit])?;
    let new = MenuItem::with_id(
        app,
        "new-host",
        locale::text("New Server…"),
        true,
        Some("CmdOrCtrl+N"),
    )?;
    let local = MenuItem::with_id(
        app,
        "local-terminal",
        locale::text("Local Terminal"),
        true,
        Some(if cfg!(target_os = "macos") {
            "Cmd+T"
        } else {
            "Ctrl+Shift+T"
        }),
    )?;
    let close = MenuItem::with_id(
        app,
        "close-tab",
        locale::text("Close Tab"),
        true,
        Some(if cfg!(target_os = "macos") {
            "Cmd+W"
        } else {
            "Ctrl+Shift+W"
        }),
    )?;
    let sessions =
        Submenu::with_items(app, locale::text("Session"), true, &[&new, &local, &close])?;
    if cfg!(target_os = "macos") {
        let copy = PredefinedMenuItem::copy(app, Some(&locale::text("Copy")))?;
        let paste = PredefinedMenuItem::paste(app, Some(&locale::text("Paste")))?;
        let cut = PredefinedMenuItem::cut(app, Some(&locale::text("Cut")))?;
        let all = PredefinedMenuItem::select_all(app, Some(&locale::text("Select All")))?;
        let edit = Submenu::with_items(
            app,
            locale::text("Edit"),
            true,
            &[&cut, &copy, &paste, &all],
        )?;
        app.set_menu(Menu::with_items(app, &[&application, &sessions, &edit])?)?;
    } else {
        app.set_menu(Menu::with_items(app, &[&application, &sessions])?)?;
    }
    Ok(())
}
