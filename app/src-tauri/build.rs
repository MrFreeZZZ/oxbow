//! Records build provenance and validates distribution identity. The application reads its
//! version from Tauri's package info, the same source used by the bundle and updater.

mod build_identity;

use std::collections::BTreeSet;
use std::path::Path;
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// "20 Oct 2026, 07:12 UTC" for seconds since the epoch.
fn built_at(secs: i64) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days since the epoch to a civil date (Howard Hinnant's days_from_civil, backwards).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{day} {} {year}, {:02}:{:02} UTC",
        MONTHS[(month - 1) as usize],
        rest / 3600,
        rest % 3600 / 60
    )
}

fn generate_code_theme_ids() {
    let path = "../code-theme-sources.json";
    let default_path = "../code-theme-default.json";
    println!("cargo:rerun-if-changed={path}");
    println!("cargo:rerun-if-changed={default_path}");
    let default_id: String = serde_json::from_slice(&std::fs::read(default_path).expect("read default code theme"))
        .expect("parse default code theme");
    let sources: Vec<serde_json::Value> =
        serde_json::from_slice(&std::fs::read(path).expect("read code theme sources"))
            .expect("parse code theme sources");
    let mut variants = BTreeSet::new();
    for source in &sources {
        let id = source["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .expect("code theme ID");
        let look = source["look"]
            .as_str()
            .filter(|look| matches!(*look, "light" | "dark"))
            .expect("code theme look");
        assert!(variants.insert((id, look)), "duplicate code theme source {id}/{look}");
    }
    for look in ["light", "dark"] {
        assert!(
            variants.contains(&(default_id.as_str(), look)),
            "missing default code theme {default_id}/{look}"
        );
    }
    // Estuary Light is local and has no upstream source record.
    variants.insert(("estuary", "light"));
    let mut ids = variants
        .into_iter()
        .map(|(id, look)| format!("{id}/{look}"))
        .collect::<Vec<_>>();
    ids.sort_unstable();
    // The local TextMate limit includes the default inks used by partial themes.
    let [light_inks, dark_inks] = ["light", "dark"].map(|look| {
        let path = format!("../src/lib/diffSyntaxThemes/{default_id}-{look}.json");
        println!("cargo:rerun-if-changed={path}");
        let syntax: serde_json::Value = serde_json::from_slice(&std::fs::read(path).expect("read default theme inks"))
            .expect("parse default theme inks");
        ["fg", "bg"].map(|key| syntax[key].as_str().expect("default theme ink").to_owned())
    });
    let default_light = format!("{default_id}/light");
    let default_dark = format!("{default_id}/dark");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo output directory"));
    std::fs::write(
        out.join("code_theme_ids.rs"),
        format!(
            "const CODE_THEME_IDS: &[&str] = &{ids:?};\n\
             const DEFAULT_CODE_THEME_ID: &str = {default_id:?};\n\
             const DEFAULT_LIGHT_THEME: &str = {default_light:?};\n\
             const DEFAULT_DARK_THEME: &str = {default_dark:?};\n\
             pub(crate) const DEFAULT_LIGHT_INKS: [&str; 2] = {light_inks:?};\n\
             pub(crate) const DEFAULT_DARK_INKS: [&str; 2] = {dark_inks:?};\n"
        ),
    )
    .expect("write code theme IDs");
}

fn main() {
    generate_code_theme_ids();
    // Again when the checked-out commit changes, not on every build.
    if let Some(dir) = git(&["rev-parse", "--git-dir"]) {
        let dir = Path::new(&dir);
        println!("cargo:rerun-if-changed={}", dir.join("HEAD").display());
        println!("cargo:rerun-if-changed={}", dir.join("packed-refs").display());
        if let Some(head) = git(&["symbolic-ref", "-q", "HEAD"]) {
            println!("cargo:rerun-if-changed={}", dir.join(head).display());
        }
    }
    println!("cargo:rerun-if-env-changed=SOURCE_DATE_EPOCH");
    for key in [
        "OXBOW_BUILD_CHANNEL",
        "OXBOW_BUILD_VERSION",
        "OXBOW_BUILD_COMMIT",
        "OXBOW_BASE_RELEASE",
        "OXBOW_COMMITS_SINCE_RELEASE",
        "TAURI_CONFIG",
        "OXBOW_UPDATER_TEST_ROOT",
    ] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    println!("cargo:rerun-if-changed=build_identity.rs");
    let config: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string("tauri.conf.json").expect("read Tauri config"))
            .expect("parse Tauri config");
    let override_config: serde_json::Value = std::env::var("TAURI_CONFIG")
        .map(|text| serde_json::from_str(&text).expect("parse Tauri config override"))
        .unwrap_or_default();
    let version = override_config
        .get("version")
        .unwrap_or(&config["version"])
        .as_str()
        .expect("Tauri version is a string");
    if std::env::var_os("CARGO_FEATURE_TAURI_MCP_TEST").is_some() {
        for key in ["CI", "GITHUB_ACTIONS"] {
            println!("cargo:rerun-if-env-changed={key}");
            assert!(
                std::env::var_os(key)
                    .is_none_or(|value| value.is_empty() || value == "0" || value.eq_ignore_ascii_case("false")),
                "Tauri MCP cannot be enabled in CI ({key})"
            );
        }
        assert!(
            matches!(
                override_config["identifier"].as_str(),
                Some("app.oxbow.tauri-mcp-test" | "app.oxbow.updater-test")
            ),
            "Tauri MCP requires an isolated local test identifier"
        );
    }
    if std::env::var_os("CARGO_FEATURE_UPDATER_TEST").is_some() {
        assert_eq!(
            override_config["identifier"], "app.oxbow.updater-test",
            "Updater tests require their own identifier"
        );
        assert!(
            matches!(
                version,
                "0.1.747" | "0.1.750" | "2026.8.1" | "2026.9.0-preview.748" | "2026.9.0-preview.749"
            ),
            "Updater tests require an explicit migration fixture version"
        );
        let key = override_config
            .pointer("/plugins/updater/pubkey")
            .and_then(serde_json::Value::as_str)
            .expect("Explicit updater test public key");
        assert!(
            !key.is_empty() && key != config["plugins"]["updater"]["pubkey"].as_str().unwrap(),
            "Updater tests must use a disposable signing key"
        );
        let root = std::env::var("OXBOW_UPDATER_TEST_ROOT").expect("Updater test fixture directory");
        println!("cargo:rustc-env=OXBOW_UPDATER_TEST_ROOT={root}");
        println!("cargo:rerun-if-changed={root}/certificate.pem");
    }
    let full_commit = git(&["rev-parse", "HEAD"]);
    let expected_version = std::env::var("OXBOW_BUILD_VERSION").ok();
    let expected_commit = std::env::var("OXBOW_BUILD_COMMIT").ok();
    let channel = std::env::var("OXBOW_BUILD_CHANNEL").ok();
    let identity = build_identity::BuildIdentity {
        version,
        commit: full_commit.as_deref(),
        expected_version: expected_version.as_deref(),
        expected_commit: expected_commit.as_deref(),
        channel: channel.as_deref(),
    };
    let channel = identity.validate().expect("distribution build identity");
    println!("cargo:rustc-env=OXBOW_BUILD_CHANNEL={channel}");
    let base = std::env::var("OXBOW_BASE_RELEASE").unwrap_or_default();
    let distance = std::env::var("OXBOW_COMMITS_SINCE_RELEASE").unwrap_or_default();
    build_identity::validate_release_context(&base, &distance, expected_version.is_some())
        .expect("resolved About metadata");
    println!("cargo:rustc-env=OXBOW_BASE_RELEASE={base}");
    println!("cargo:rustc-env=OXBOW_COMMITS_SINCE_RELEASE={distance}");
    let commit = match git(&["rev-parse", "--short=7", "HEAD"]) {
        Some(sha) if git(&["status", "--porcelain", "--untracked-files=no"]).is_some_and(|s| !s.is_empty()) => {
            format!("{sha}, modified")
        }
        Some(sha) => sha,
        None => "unknown commit".to_owned(),
    };
    let now = std::env::var("SOURCE_DATE_EPOCH")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_secs() as i64)
        });
    println!("cargo:rustc-env=OXBOW_COMMIT={commit}");
    println!("cargo:rustc-env=OXBOW_BUILT={}", built_at(now));

    tauri_build::build()
}
