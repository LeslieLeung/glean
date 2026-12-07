mod commands;
mod security;
mod storage;
mod updater;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::NewWindowResponse;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use crate::security::{is_allowed_in_app_navigation, is_safe_external_url};
use crate::storage::DesktopStorage;

fn build_app_menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let handle = app.handle();

    let edit_menu = Submenu::with_items(
        handle,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(handle, None)?,
            &PredefinedMenuItem::redo(handle, None)?,
            &PredefinedMenuItem::separator(handle)?,
            &PredefinedMenuItem::cut(handle, None)?,
            &PredefinedMenuItem::copy(handle, None)?,
            &PredefinedMenuItem::paste(handle, None)?,
            &PredefinedMenuItem::select_all(handle, None)?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        handle,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(handle, None)?,
            &PredefinedMenuItem::maximize(handle, None)?,
            &PredefinedMenuItem::separator(handle)?,
            &PredefinedMenuItem::close_window(handle, None)?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    {
        let check_updates_item = MenuItem::with_id(
            handle,
            "check-for-updates",
            "Check for Updates...",
            true,
            None::<&str>,
        )?;
        let app_menu = Submenu::with_items(
            handle,
            app.package_info().name.clone(),
            true,
            &[
                &PredefinedMenuItem::about(handle, None, None)?,
                &check_updates_item,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::services(handle, None)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::hide(handle, None)?,
                &PredefinedMenuItem::hide_others(handle, None)?,
                &PredefinedMenuItem::show_all(handle, None)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::quit(handle, None)?,
            ],
        )?;
        Menu::with_items(handle, &[&app_menu, &edit_menu, &window_menu])
    }

    #[cfg(not(target_os = "macos"))]
    {
        let quit_item = MenuItem::with_id(handle, "quit", "Quit Glean", true, Some("Ctrl+Q"))?;
        let file_menu = Submenu::with_items(handle, "File", true, &[&quit_item])?;
        let check_updates_item = MenuItem::with_id(
            handle,
            "check-for-updates",
            "Check for Updates...",
            true,
            None::<&str>,
        )?;
        let help_menu = Submenu::with_items(handle, "Help", true, &[&check_updates_item])?;
        Menu::with_items(handle, &[&file_menu, &edit_menu, &window_menu, &help_menu])
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            // Only activate the updater plugin when `plugins.updater` is configured
            // (e.g. official signed releases with a valid Ed25519 pubkey).
            if app.config().plugins.0.contains_key("updater") {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }

            // Initialize persistent config & secure token storage
            let config_dir = app
                .path()
                .app_config_dir()
                .map_err(|e| format!("Failed to resolve app config dir: {e}"))?;
            app.manage(DesktopStorage::new(config_dir));

            // Set native application menu
            if let Ok(menu) = build_app_menu(app) {
                let _ = app.set_menu(menu);
            }
            app.on_menu_event(|app_handle, event| match event.id().as_ref() {
                "quit" => {
                    app_handle.exit(0);
                }
                "check-for-updates" => {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    let _ = app_handle.emit_to("main", "open-updates-settings", ());
                }
                _ => {}
            });

            // Build main window with strict navigation & external-link guards
            let is_dev = cfg!(debug_assertions);
            let nav_handle = app.handle().clone();
            let new_win_handle = app.handle().clone();

            #[allow(unused_mut)]
            let mut window_builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Glean")
                    .inner_size(1200.0, 800.0)
                    .min_inner_size(800.0, 600.0)
                    .center()
                    .resizable(true)
                    .background_color(tauri::window::Color(26, 26, 26, 255))
                    .on_navigation(move |url| {
                        if is_allowed_in_app_navigation(url, is_dev) {
                            return true;
                        }
                        let raw = url.as_str();
                        if is_safe_external_url(raw) {
                            let _ = nav_handle.opener().open_url(raw, None::<&str>);
                        }
                        false
                    })
                    .on_new_window(move |url, _features| {
                        let raw = url.as_str();
                        if is_safe_external_url(raw) {
                            let _ = new_win_handle.opener().open_url(raw, None::<&str>);
                        }
                        NewWindowResponse::Deny
                    });

            #[cfg(target_os = "macos")]
            {
                window_builder = window_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            window_builder.build()?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_api_url,
            commands::set_api_url,
            commands::get_platform_info,
            commands::get_access_token,
            commands::get_refresh_token,
            commands::set_access_token,
            commands::set_refresh_token,
            commands::clear_tokens,
            commands::get_update_channel,
            commands::set_update_channel,
            commands::check_for_updates,
            commands::open_external_url,
            commands::authenticate_oidc,
            commands::check_server_health,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Glean desktop application");
}
