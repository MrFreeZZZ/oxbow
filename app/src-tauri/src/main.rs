// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod about_window;
mod accounts;
mod actions;
mod background;
mod ci;
mod commit_summary_window;
mod conflicts;
mod console_window;
mod drafts;
mod favorites;
mod git_config;
mod gitlab_accounts;
mod history;
mod menu;
mod open_in;
mod outside;
mod overview;
mod preferences;
mod pulls;
mod recent;
mod recent_comparisons;
mod repo_files;
mod repo_projects;
mod repos;
mod session;
mod settings;
mod setup;
mod tab_settings;
mod themes;
mod trusted;
mod turns;
mod updates;
mod user_command_window;
mod user_commands;
mod windows;
mod working;

#[cfg(test)]
#[path = "../build_identity.rs"]
mod build_identity;

use tauri::{Emitter, Manager};

use crate::preferences::{apply_settings, preview};
use crate::session::Session;

type CommandResult<T> = Result<T, String>;

fn main() {
    let context = tauri::generate_context!();
    // Distribution jobs can inspect the actual executable without starting a GUI or Git.
    if std::env::args().nth(1).as_deref() == Some("--build-info") {
        println!(
            "{}",
            serde_json::to_string(&updates::build_info(context.package_info().version.to_string()))
                .expect("build metadata")
        );
        return;
    }
    #[cfg(feature = "tauri-mcp-test")]
    let context = {
        let mut context = context;
        if let Some(profile) = std::env::var_os("OXBOW_MCP_SMOKE_PROFILE") {
            let profile = std::path::PathBuf::from(profile);
            assert!(
                profile.is_absolute() && profile.is_dir(),
                "The smoke profile must be an existing absolute directory"
            );
            let app = &mut context.config_mut().app;
            app.app_directories_override = Some(tauri::utils::config::AppDirectoriesOverride::Root(profile));
            // Repository tabs can also be restored from WebView local storage.
            for window in &mut app.windows {
                window.incognito = true;
            }
        }
        context
    };
    let builder = tauri::Builder::default();
    #[cfg(feature = "tauri-mcp-test")]
    let builder = builder.plugin(
        tauri_plugin_mcp_bridge::Builder::new()
            .bind_address("127.0.0.1")
            .build(),
    );
    // Other systems have no menu bar; the window's own ⌘, / Ctrl+, opens Settings there.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(windows::app_menu);
    // About always opens at its built-in size.
    let window_state = tauri_plugin_window_state::Builder::default().with_denylist(&["about"]);
    #[cfg(target_os = "macos")]
    let window_state = window_state.skip_initial_state("settings");
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(window_state.build())
        .manage(Session::default())
        .manage(user_command_window::CommandWindows::default())
        .manage(commit_summary_window::SummaryWindows::default())
        .manage(overview::OverviewRuns::default())
        .manage(console_window::ConsoleRequests::default())
        .manage(menu::MenuState::default())
        .manage(themes::openvsx::Registry::default())
        .manage(updates::UpdateChecks::default())
        .manage(accounts::Accounts::default())
        .manage(gitlab_accounts::GitLabTokens::default())
        .on_window_event(|window, event| {
            let session = window.state::<Session>();
            let label = window.label().to_owned();
            preview::owner_event(window.app_handle(), &session, &label, event);
            match event {
                tauri::WindowEvent::CloseRequested { api, .. }
                    if updates::restarting(window.app_handle())
                        || ((label == "main" || label.starts_with("repo-")) && session.topology().is_err()) =>
                {
                    windows::cancel_quit();
                    api.prevent_close()
                }
                // Settings shows and changes the repository of the window used last.
                tauri::WindowEvent::Focused(true) if label == "main" || label.starts_with("repo-") => {
                    let changed = session.focused.lock().expect("session lock").replace(label.clone()) != Some(label);
                    if changed {
                        let _ = window.emit_to("settings", "repo-changed", ());
                        let _ = window.emit_to("console", "repo-changed", ());
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    if label == "console" {
                        window.state::<console_window::ConsoleRequests>().clear_pending();
                    }
                    if label == "settings" {
                        tauri::async_runtime::spawn(preferences::settings_closed());
                        updates::settings_closed(window.app_handle());
                    }
                    if commit_summary_window::is_summary_window(&label) {
                        window.state::<commit_summary_window::SummaryWindows>().remove(&label);
                    }
                    window.state::<overview::OverviewRuns>().stop(&label, None);
                    session.remove_window(&label);
                    let mut focused = session.focused.lock().expect("session lock");
                    if focused.as_deref() == Some(label.as_str()) {
                        *focused = None;
                    }
                    drop(focused);
                    if label == "main" || label.starts_with("repo-") {
                        repos::changed(window.app_handle());
                    }
                }
                _ => {}
            }
        })
        .on_menu_event(|app, event| {
            if updates::restarting(app) {
                return;
            }
            if event.id() == "settings" || event.id() == "help-keys" {
                let section = (event.id() == "help-keys").then_some("keys");
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = preferences::show_settings_at(&app, section).await;
                });
            }
            #[cfg(target_os = "macos")]
            if event.id() == "help-release-notes" {
                let _ = outside::open_release_notes();
            }
            #[cfg(target_os = "macos")]
            if event.id() == "help-report-bug" {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = outside::report_oxbow_bug(app).await;
                });
            }
            #[cfg(target_os = "macos")]
            if event.id() == "about" {
                let _ = about_window::show_about(app);
            }
            #[cfg(target_os = "macos")]
            if event.id() == "check-updates" {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = updates::show_updates(&app).await;
                });
            }
            let focused = app.state::<Session>().focused.lock().expect("session lock").clone();
            menu::picked(app, event.id().as_ref(), focused);
            #[cfg(target_os = "macos")]
            if event.id() == "quit" {
                windows::quit(app.clone());
            }
        })
        .setup(|app| {
            #[cfg(desktop)]
            app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
            // Before anything runs git: it must find git-lfs where Homebrew put it.
            oxbow_core::lfs::extend_path();
            let handle = app.handle();
            themes::install::startup(handle);
            let session = handle.state::<Session>();
            let settings = preferences::initial_settings(handle, &session);
            session
                .repositories
                .lock()
                .expect("session lock")
                .set_tabs_disabled(!tab_settings::enabled(&settings));
            apply_settings(handle, &session, &settings, true);
            accounts::lend_to_git(handle);
            gitlab_accounts::lend_to_git(handle);
            console_window::follow(handle);
            menu::recent_changed(handle);
            updates::start(handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            preferences::display_options,
            background::background_image,
            background::background_image_version,
            repos::open_repo,
            repos::open_repo_tab,
            repos::find_repo_tab,
            repos::activate_repo_tab,
            session::repo_events,
            repos::close_repo,
            repos::close_repo_tabs,
            repo_projects::list_repo_projects,
            repo_projects::update_repo_projects,
            repo_projects::claim_repo_project,
            repo_projects::release_repo_project,
            repo_projects::delete_repo_project,
            tab_settings::repo_tabs_ready,
            tab_settings::repo_tabs_enabled,
            repos::trust_repo,
            trusted::trusted_repos,
            trusted::untrust_repo,
            repos::initial_repo,
            recent::recent_repos,
            favorites::favorites,
            favorites::change_favorite,
            recent_comparisons::recent_comparisons,
            recent_comparisons::remember_comparison,
            recent_comparisons::remove_recent_comparison,
            recent_comparisons::clear_recent_comparisons,
            recent::clone_matches_for_url,
            recent::cancel_clone_matches,
            recent::revalidate_clone_match,
            overview::repository_overview,
            overview::cancel_repository_overview,
            recent::forget_repo,
            repos::gone_folder,
            repos::reconnect_folder,
            recent::clear_recent,
            setup::welcome_info,
            updates::update_info,
            updates::update_status,
            updates::check_updates,
            updates::prepare_channel_switch,
            updates::confirm_channel_switch,
            updates::cancel_channel_switch,
            updates::open_update_release,
            updates::download_update,
            updates::cancel_update_download,
            updates::install_update,
            updates::update_restart_ready,
            setup::folder_state,
            setup::probe_remote,
            setup::clone_command,
            setup::clone_repo,
            setup::plan_new_repo,
            setup::create_repo,
            history::history,
            history::commit_file_counts,
            history::commit_detail,
            history::commit_diff,
            history::commit_diff_page,
            session::stop_reads,
            history::folder_states,
            history::settle_unpushed,
            history::compare,
            history::compare_with_working_copy,
            history::compare_working_tree,
            history::compare_stash_with_working_copy,
            history::compare_diff,
            history::compare_diff_page,
            history::compare_counts,
            history::favorite_facts,
            history::favorite_branch_commits,
            history::favorite_file_branch,
            history::file_history,
            history::file_history_compare,
            history::blame,
            history::line_history,
            history::file_pickaxe,
            history::local_history,
            history::local_history_all,
            history::local_history_problem,
            history::local_version_diff,
            history::save_local_version,
            history::files,
            history::tree_at,
            history::files_at,
            history::search_text_at,
            history::file_at,
            history::file_is_binary_at,
            history::save_file_at,
            history::save_file_patch,
            history::save_stash_patch,
            working::working_tree,
            working::working_snapshot,
            working::working_counts,
            working::recent_messages,
            working::working_diff,
            working::working_diff_page,
            working::changelists,
            working::edit_changelists,
            working::source_bytes,
            working::source_lines,
            working::filtered_diff,
            working::preview_filter,
            working::source_totals,
            working::open_source,
            working::deletion_check,
            working::remote_deletion_check,
            working::merge_preview,
            working::patch_preview,
            working::patch_range,
            conflicts::conflict_file,
            conflicts::conflict_syntax,
            conflicts::conflict_revisions,
            conflicts::conflict_comparison,
            conflicts::conflict_review,
            conflicts::conflict_history,
            conflicts::staged_conflict_text,
            conflicts::merge_tool,
            conflicts::open_merge_tool,
            conflicts::conflict_draft,
            conflicts::save_conflict_draft,
            conflicts::drop_conflict_draft,
            windows::cancel_quit,
            working::stash_check,
            history::stack,
            history::restack,
            history::save_restack,
            history::landed_on,
            history::stack_preview,
            history::split_files,
            actions::plan_action,
            actions::perform_action,
            actions::recheck_secrets,
            session::stop_action,
            actions::dismiss_secret_approval,
            preferences::get_setting,
            preferences::all_settings,
            preferences::set_setting,
            preferences::validate_secret_patterns,
            preferences::edit_tab_tag,
            preferences::reset_settings_group,
            preferences::open_settings,
            preferences::warm_code_theme,
            preview::theme_preview_state,
            preview::begin_theme_preview,
            preview::preview_theme,
            preview::cancel_theme_preview,
            preview::accept_theme,
            themes::openvsx::search_theme_packages,
            themes::openvsx::cancel_theme_search,
            themes::openvsx::refresh_theme_package,
            themes::openvsx::prepare_theme_package,
            themes::openvsx::check_theme_update,
            themes::discovery::discover_themes,
            themes::discovery::prepare_theme_import,
            themes::discovery::theme_import_payload,
            preview::install_theme,
            preview::plan_theme_change,
            preview::apply_theme_change,
            themes::theme_catalog,
            themes::theme_payload,
            preferences::set_settings_key,
            menu::set_menu,
            menu::recent_menu,
            menu::clear_recent_menu,
            about_window::open_about,
            outside::open_release_notes,
            windows::quit,
            git_config::git_settings,
            git_config::commit_template,
            git_config::repo_settings,
            git_config::repository_remotes,
            git_config::worktree_copy_files,
            git_config::set_git_config,
            git_config::set_commit_checks,
            user_commands::run_user_command,
            user_commands::user_command_shell,
            user_command_window::user_command_state,
            repo_files::repo_files,
            repo_files::repo_file_text,
            repo_files::check_repo_file,
            repo_files::save_repo_file,
            actions::fetch_in_background,
            actions::stop_fetch,
            actions::public_key,
            actions::pull_setup,
            outside::working_file_statuses,
            outside::open_working_file,
            outside::folder_editor_name,
            outside::open_repository_in_editor,
            outside::open_in_file_manager,
            outside::open_in_terminal,
            outside::reveal_worktree,
            windows::open_window,
            working::submodule_move,
            working::submodules,
            working::worktrees,
            working::unpushed_submodules,
            outside::reveal_file,
            outside::quick_look,
            working::lfs_status,
            working::lfs_prune_preview,
            outside::open_lfs_download,
            outside::open_oxbow_github,
            outside::report_oxbow_bug,
            history::operation_log,
            history::series,
            history::last_rewrite,
            history::reflog_entries,
            history::recovery_scan,
            history::lost_file_text,
            history::save_lost_file,
            history::fix_state,
            history::compare_snapshot,
            history::operation_changes,
            preferences::monospace_fonts,
            actions::refresh_remote_tags,
            history::search,
            history::compare_candidates,
            history::compare_candidates_page,
            history::compare_candidates_total,
            history::resolve_commit,
            preferences::settings_text,
            preferences::save_settings_text,
            preferences::settings_location,
            preferences::restore_default_settings,
            preferences::restore_settings_backup,
            preferences::reveal_settings,
            commit_summary_window::commit_link,
            commit_summary_window::open_commit_summary,
            commit_summary_window::commit_summary_state,
            commit_summary_window::open_summary_commit_link,
            console_window::open_console,
            console_window::console_take_reveal,
            console_window::console_repos,
            console_window::console_entries,
            console_window::console_clear,
            accounts::github_account,
            accounts::github_sign_in_setup,
            accounts::github_device_start,
            accounts::github_device_wait,
            accounts::github_device_stop,
            accounts::github_sign_in_token,
            accounts::github_sign_out,
            accounts::open_github,
            accounts::github_owners,
            accounts::github_publish,
            gitlab_accounts::gitlab_accounts,
            gitlab_accounts::gitlab_sign_in_setup,
            gitlab_accounts::gitlab_open_new_token,
            gitlab_accounts::gitlab_open_profile,
            gitlab_accounts::gitlab_sign_in,
            gitlab_accounts::gitlab_sign_in_stop,
            gitlab_accounts::gitlab_sign_out,
            pulls::github_repo,
            ci::ci_targets,
            ci::ci_resolve,
            ci::ci_related,
            ci::ci_summary,
            ci::ci_runs,
            ci::ci_detail,
            ci::ci_previous_jobs,
            ci::ci_stage_jobs,
            ci::ci_log,
            ci::ci_artifacts,
            ci::save_ci_file,
            ci::ci_workflows,
            ci::ci_refs,
            ci::ci_workflow_inputs,
            ci::ci_execute,
            pulls::gitlab_projects,
            pulls::gitlab_merge_requests,
            pulls::gitlab_merge_request,
            pulls::gitlab_calls_preview,
            pulls::gitlab_run,
            pulls::gitlab_create_facts,
            pulls::gitlab_code_owners,
            pulls::gitlab_people,
            pulls::gitlab_statuses,
            pulls::gitlab_fetch,
            pulls::open_gitlab,
            pulls::github_pulls,
            pulls::github_pull,
            pulls::github_calls_preview,
            pulls::github_run,
            pulls::code_owners,
            pulls::github_pull_statuses,
            pulls::pull_fetch,
            pulls::github_viewing,
            pulls::github_send,
            pulls::review_draft,
            pulls::review_drafts,
            pulls::save_review_draft,
            pulls::gitlab_viewing,
            pulls::gitlab_set_viewed,
            gitlab_accounts::gitlab_namespaces,
            gitlab_accounts::gitlab_publish
        ])
        .run(context)
        .expect("error while running Oxbow");
}
