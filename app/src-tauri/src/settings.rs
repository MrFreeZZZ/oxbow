// settings.json: the user's settings as flat `oxbow.*` keys, holding only values that differ
// from the defaults. A file Oxbow can't read is never written over, so saving one setting can't
// wipe out the others, and a write goes through a file beside it, so it is never left half done.

use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value};

pub type Settings = Map<String, Value>;

pub(crate) const MAX_SETTINGS: usize = 8 * 1024 * 1024;

pub(crate) fn read_limited(file: &Path, max: usize) -> std::io::Result<String> {
    let mut text = String::new();
    std::fs::File::open(file)?
        .take(max as u64 + 1)
        .read_to_string(&mut text)?;
    if text.len() > max {
        return Err(std::io::Error::other("File too large"));
    }
    Ok(text)
}

fn open_existing(path: &Path) -> io::Result<Option<File>> {
    match File::open(path) {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

// Readers never create files. For an older history without a lock, coordinate via
// the JSON file until the first writer installs the permanent sibling.
pub(crate) fn read_guard(file: &Path) -> io::Result<Option<File>> {
    let path = file.with_extension("lock");
    let guard = if let Some(guard) = open_existing(&path)? {
        guard
    } else {
        let Some(legacy) = open_existing(file)? else {
            return Ok(None);
        };
        legacy.lock_shared()?;
        if !path.try_exists()? {
            return Ok(Some(legacy));
        }
        drop(legacy);
        File::open(path)?
    };
    guard.lock_shared()?;
    Ok(Some(guard))
}

pub(crate) fn write_guard(file: &Path) -> io::Result<File> {
    std::fs::create_dir_all(file.parent().expect("config directory"))?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let guard = options.open(file.with_extension("lock"))?;
    guard.lock()?;
    // Drain readers that started before the sibling existed. Release this handle
    // before renaming the JSON on Windows. New readers wait on the sibling.
    if let Some(legacy) = open_existing(file)? {
        legacy.lock()?;
    }
    Ok(guard)
}

struct Cache {
    path: PathBuf,
    text: String,
    values: Settings,
}

static CACHE: Mutex<Option<Arc<Cache>>> = Mutex::new(None);

pub(crate) fn invalidate(file: &Path) {
    let mut cache = CACHE.lock().expect("settings cache");
    if cache.as_ref().is_some_and(|hit| hit.path == file) {
        *cache = None;
    }
}

/// A timestamp and even a file ID can stay unchanged on an in-place edit. Cache only
/// the parse, keyed by the exact bounded input, never a guess based on metadata.
pub(crate) fn cached(file: &Path) -> Result<Settings, String> {
    let mut latest = read_text(file)?;
    for _ in 0..3 {
        let Some(text) = latest else {
            invalidate(file);
            return Ok(Settings::new());
        };
        let cached = CACHE.lock().expect("settings cache").clone();
        if let Some(hit) = cached.filter(|hit| hit.path == file && hit.text == text) {
            return Ok(hit.values.clone());
        }

        // If a writer overtook this parse, retry with its bytes, even on a parse error.
        let parsed = parse(&text);
        latest = read_text(file)?;
        if latest.as_deref() != Some(text.as_str()) {
            continue;
        }
        let values = parsed?;
        let entry = Arc::new(Cache {
            path: file.to_owned(),
            text,
            values: values.clone(),
        });
        *CACHE.lock().expect("settings cache") = Some(entry);
        return Ok(values);
    }
    Err("settings.json changed while it was being read.".into())
}

/// The exact settings text, including whether the file exists.
pub fn read_text(file: &Path) -> Result<Option<String>, String> {
    match read_limited(file, MAX_SETTINGS) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Can’t read settings.json: {err}.")),
    }
}

pub fn check_text_base(file: &Path, base: Option<&str>) -> Result<(), String> {
    if read_text(file)?.as_deref() != base {
        return Err(
            "settings.json changed on disk. Copy your edits, then reopen the editor to load the latest version.".into(),
        );
    }
    Ok(())
}

#[cfg(test)]
fn write_edited_text(file: &Path, base: Option<&str>, text: &mut String) -> Result<(), String> {
    if !text.ends_with('\n') {
        text.push('\n');
    }
    stage_edited_text(file, base, text)?.commit().map_err(write_problem)
}

pub(crate) fn stage_edited_text(file: &Path, base: Option<&str>, text: &str) -> Result<StagedReplace, String> {
    check_text_base(file, base)?;
    check_size(text)?;
    let staged = stage_replace(file, text).map_err(write_problem)?;
    check_text_base(file, base)?;
    Ok(staged)
}

/// The settings in `file`; none while there is no file.
pub fn read(file: &Path) -> Result<Settings, String> {
    let Some(text) = read_text(file)? else {
        return Ok(Settings::new());
    };
    parse(&text)
}

pub(crate) fn parse(text: &str) -> Result<Settings, String> {
    // Serde's data errors can quote the offending value, including a secret pattern.
    serde_json::from_str(text).map_err(|err| {
        format!(
            "settings.json isn’t a JSON object Oxbow can read at line {}, column {}.",
            err.line(),
            err.column()
        )
    })
}

/// Save `settings` as `file`.
#[cfg(test)]
pub fn write(file: &Path, settings: &Settings) -> Result<(), String> {
    stage_settings(file, settings)?.commit().map_err(write_problem)
}

/// Save `text` as `file`: written next to it first, then moved over it.
#[cfg(test)]
fn write_text(file: &Path, text: &str) -> Result<(), String> {
    replace(file, text).map_err(write_problem)
}

pub(crate) fn stage_settings(file: &Path, settings: &Settings) -> Result<StagedReplace, String> {
    stage_replace(file, &settings_text(settings)?).map_err(write_problem)
}

pub(crate) fn settings_text(settings: &Settings) -> Result<String, String> {
    let text = serde_json::to_string_pretty(settings).map_err(|err| err.to_string())? + "\n";
    check_size(&text)?;
    Ok(text)
}

pub(crate) fn check_size(text: &str) -> Result<(), String> {
    if text.len() > MAX_SETTINGS {
        return Err("Settings exceed 8 MiB.".into());
    }
    Ok(())
}

pub(crate) fn write_problem(err: std::io::Error) -> String {
    format!("Can’t write settings.json: {err}.")
}

/// Write `text` next to `file`, then move it over `file`, so `file` is never left half written.
pub fn replace(file: &Path, text: &str) -> std::io::Result<()> {
    stage_replace(file, text)?.commit()
}

pub(crate) struct StagedReplace {
    file: PathBuf,
    next: PathBuf,
    pending: bool,
}

pub(crate) fn stage_replace(file: &Path, text: &str) -> std::io::Result<StagedReplace> {
    std::fs::create_dir_all(file.parent().expect("file has a parent"))?;
    let mut next = file.as_os_str().to_owned();
    next.push(".new");
    let next = PathBuf::from(next);
    // Never truncate an abandoned write or a file staged by another process.
    match stage_at(file, next.clone(), text) {
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && next.is_file() => stage_unique(file, text),
        result => result,
    }
}

/// A private sibling unique to this write, even across app instances.
pub(crate) fn stage_unique(file: &Path, text: &str) -> std::io::Result<StagedReplace> {
    let next = file.with_extension(format!("{}.new", uuid::Uuid::new_v4()));
    stage_at(file, next, text)
}

pub(crate) fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn stage_at(file: &Path, next: PathBuf, text: &str) -> std::io::Result<StagedReplace> {
    let file_out = create_private(&next)?;
    let replace = StagedReplace {
        file: file.to_owned(),
        next,
        pending: true,
    };
    let mut file_out = file_out;
    file_out.write_all(text.as_bytes())?;
    file_out.sync_all()?;
    Ok(replace)
}

impl StagedReplace {
    pub(crate) fn commit(&mut self) -> std::io::Result<()> {
        // Replaces `file` on Windows too.
        std::fs::rename(&self.next, &self.file)?;
        self.pending = false;
        invalidate(&self.file);
        Ok(())
    }
}

impl Drop for StagedReplace {
    fn drop(&mut self) {
        if self.pending {
            let _ = std::fs::remove_file(&self.next);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("oxbow-settings-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn no_file_is_no_settings() {
        let file = folder("none").join("settings.json");
        assert_eq!(read(&file), Ok(Settings::new()));
    }

    #[test]
    fn concurrent_staging_keeps_each_writers_own_bytes() {
        let dir = folder("staging");
        let file = dir.join("settings.json");
        let mut first = stage_replace(&file, "first").unwrap();
        let mut second = stage_replace(&file, "second").unwrap();
        first.commit().unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "first");
        second.commit().unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "second");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cached_settings_follow_replacements_and_external_changes() {
        let dir = folder("cache");
        let file = dir.join("settings.json");
        let first = Settings::from_iter([("key".into(), json!(true))]);
        write(&file, &first).unwrap();
        assert_eq!(cached(&file).unwrap(), first);
        // An external editor can preserve both the file length and timestamp.
        let stamp = std::fs::metadata(&file).unwrap().modified().unwrap();
        let original = std::fs::read_to_string(&file).unwrap();
        for (next, key) in [(&file, "one"), (&dir.join("external.json"), "two")] {
            std::fs::write(next, original.replace("key", key)).unwrap();
            std::fs::File::options()
                .write(true)
                .open(next)
                .unwrap()
                .set_modified(stamp)
                .unwrap();
            if next != &file {
                std::fs::rename(next, &file).unwrap();
            }
            assert_eq!(std::fs::metadata(&file).unwrap().len(), original.len() as u64);
            assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), stamp);
            assert_eq!(cached(&file).unwrap(), Settings::from_iter([(key.into(), json!(true))]));
        }
        write(&file, &Settings::new()).unwrap();
        assert!(cached(&file).unwrap().is_empty());
        std::fs::write(&file, "{bad").unwrap();
        assert!(cached(&file).is_err());
        std::fs::write(&file, " ".repeat(MAX_SETTINGS + 1)).unwrap();
        assert!(read_text(&file).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn written_settings_read_back() {
        let dir = folder("write");
        let file = dir.join("settings.json");
        let mut settings = Settings::new();
        settings.insert("oxbow.diff.wrap".into(), json!(false));
        write(&file, &settings).unwrap();
        settings.insert("oxbow.text.fontSize".into(), json!(14));
        write(&file, &settings).unwrap();
        assert_eq!(read(&file), Ok(settings));
        assert!(!dir.join("settings.json.new").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn text_save_rejects_a_snapshot_before_a_tag_assignment() {
        let dir = folder("stale-text");
        let file = dir.join("settings.json");
        write_text(&file, "{\r\n  \"oxbow.diff.wrap\": false\r\n}\r\n").unwrap();
        let base = read_text(&file).unwrap().unwrap();
        assert!(check_text_base(&file, Some(&base)).is_ok());
        assert!(check_text_base(&file, Some(&base.replace("\r\n", "\n"))).is_err());

        let mut latest = read(&file).unwrap();
        latest.insert("oxbow.repositoryTabTags.assignments".into(), json!({ "/repo": "red" }));
        write(&file, &latest).unwrap();
        let fresh = read_text(&file).unwrap();
        let stale_save = write_edited_text(&file, Some(&base), &mut "{}".to_owned());
        assert!(stale_save.unwrap_err().contains("changed on disk"));
        assert_eq!(read_text(&file).unwrap(), fresh);
        assert_eq!(read(&file).unwrap(), latest);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn text_save_distinguishes_absence_and_read_errors_from_contents() {
        let dir = folder("text-read");
        let file = dir.join("settings.json");
        assert_eq!(read_text(&file), Ok(None));
        assert!(check_text_base(&file, None).is_ok());
        let mut saved = "{}".to_owned();
        write_edited_text(&file, None, &mut saved).unwrap();
        assert_eq!(saved, "{}\n");
        assert!(check_text_base(&file, None).is_err());
        assert!(check_text_base(&file, Some("{}")).is_err());
        let mut next = "{ \"oxbow.diff.wrap\": true }\n".to_owned();
        write_edited_text(&file, Some(&saved), &mut next).unwrap();
        assert_eq!(read_text(&file).unwrap().as_deref(), Some(next.as_str()));
        std::fs::write(&file, [0xff]).unwrap();
        assert!(
            write_edited_text(&file, Some(&saved), &mut next)
                .unwrap_err()
                .starts_with("Can’t read settings.json")
        );
        assert_eq!(std::fs::read(&file).unwrap(), [0xff]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_broken_file_is_an_error_not_empty() {
        let dir = folder("broken");
        let file = dir.join("settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&file, "{ \"oxbow.diff.wrap\": false,, }").unwrap();
        assert!(
            read(&file)
                .unwrap_err()
                .starts_with("settings.json isn’t a JSON object")
        );
        std::fs::write(&file, "[]").unwrap();
        assert!(read(&file).is_err());
        for malformed in ["  \n", r#""private-pattern""#] {
            std::fs::write(&file, malformed).unwrap();
            assert!(!read(&file).unwrap_err().contains("private-pattern"));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_refuses_writes_is_an_error() {
        use std::os::unix::fs::PermissionsExt;
        let dir = folder("locked");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = write(&dir.join("settings.json"), &Settings::new());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Root may write anyway.
        if let Err(err) = result {
            assert!(err.starts_with("Can’t write settings.json"));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
