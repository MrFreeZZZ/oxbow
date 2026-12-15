//! Native callers own paths and hold the candidate for the lifetime of a preview.
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use serde::Serialize;

use super::archive::{ARCHIVE_LIMIT, Archive};
use super::parse::{self, Loader};
use super::store::ThemePayload;
use crate::CommandResult;

pub(super) const FILE_LIMIT: usize = 4 * 1024 * 1024;
pub(super) const TOTAL_LIMIT: usize = 32 * 1024 * 1024;
pub(crate) const NEED_FOLDER: &str = "Select the folder containing the theme and its dependencies.";

pub(crate) enum ThemeSource<'a> {
    Directory(&'a Path),
    Vsix(&'a Path),
    #[allow(dead_code)]
    OpenVsx(Vec<u8>),
    File {
        path: &'a Path,
        folder: Option<&'a Path>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CandidatePackage {
    pub key: String,
    pub source: &'static str,
    pub name: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(skip)]
    pub(super) license_text: Option<String>,
    pub variants: Vec<CandidateVariant>,
    pub warnings: Vec<String>,
    #[serde(skip)]
    pub(super) payloads: HashMap<String, ThemePayload>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CandidateVariant {
    pub variant_id: String,
    pub name: String,
    pub look: &'static str,
    pub high_contrast: bool,
    pub inferred: bool,
    #[serde(skip)]
    pub path: String,
}

pub(super) fn relative(from: &str, path: &str) -> CommandResult<String> {
    let invalid = "Invalid relative theme path.";
    if path.is_empty() || path.starts_with(['/', '\\']) || path.contains(':') || path.chars().any(char::is_control) {
        return Err(invalid.into());
    }
    let mut parts: Vec<_> = from.split('/').collect();
    parts.pop();
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => (),
            ".." => {
                parts.pop().ok_or(invalid)?;
            }
            _ if part.ends_with([' ', '.']) => return Err(invalid.into()),
            _ => parts.push(part),
        }
    }
    if parts.is_empty() {
        return Err(invalid.into());
    }
    Ok(parts.join("/"))
}

pub(super) fn bounded(reader: impl Read, limit: usize) -> CommandResult<Vec<u8>> {
    let mut data = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "Cannot read theme data.")?;
    if data.len() > limit {
        return Err(format!("Theme file exceeds {} MiB.", limit >> 20));
    }
    Ok(data)
}

// Pin the selected root. Resolve one component at a time without following links.
#[cfg(unix)]
struct Folder(File);

#[cfg(unix)]
impl Folder {
    fn open(root: &Path) -> io::Result<Self> {
        use rustix::fs::{Mode, OFlags, open};
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        Ok(Self(open(root, flags, Mode::empty())?.into()))
    }

    fn file(&self, path: &str) -> io::Result<File> {
        use rustix::fs::{Mode, OFlags, openat};
        use std::os::unix::fs::MetadataExt;
        let mut handle = self.0.try_clone()?;
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            let mut flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
            if parts.peek().is_some() {
                flags |= OFlags::DIRECTORY;
            }
            handle = openat(&handle, part, flags, Mode::empty())?.into();
        }
        let meta = handle.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(handle)
    }
}

#[cfg(windows)]
struct Folder {
    root: std::path::PathBuf,
    _handle: File,
}

#[cfg(windows)]
impl Folder {
    // As in worktrees/copy, deny delete sharing and keep all ancestors open.
    fn handle(path: &Path, dir: bool) -> io::Result<File> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
        let handle = File::options()
            .read(true)
            .share_mode(3)
            .custom_flags(0x00200000 | if dir { 0x02000000 } else { 0 })
            .open(path)?;
        let meta = handle.metadata()?;
        if meta.file_attributes() & 0x0400 != 0 || (if dir { !meta.is_dir() } else { !meta.is_file() }) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if !dir {
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            // SAFETY: the handle stays open and info is writable for the duration of the call.
            if unsafe { GetFileInformationByHandle(handle.as_raw_handle(), &mut info) } == 0 {
                return Err(io::Error::last_os_error());
            }
            if info.nNumberOfLinks != 1 {
                return Err(io::ErrorKind::InvalidInput.into());
            }
        }
        Ok(handle)
    }

    fn open(root: &Path) -> io::Result<Self> {
        use std::path::{Component, Prefix};
        if !matches!(root.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Self {
            root: root.into(),
            _handle: Self::handle(root, true)?,
        })
    }

    fn file(&self, path: &str) -> io::Result<File> {
        let mut current = self.root.clone();
        let mut parents = Vec::new();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            current.push(part);
            if parts.peek().is_none() {
                return Self::handle(&current, false);
            }
            parents.push(Self::handle(&current, true)?);
        }
        Err(io::ErrorKind::InvalidInput.into())
    }
}

enum Input {
    Folder(Folder),
    Archive(Archive),
    Single(Vec<u8>),
}

pub(super) struct Files {
    input: Input,
    remaining: usize,
}

impl Files {
    pub(super) fn read(&mut self, path: &str) -> CommandResult<Option<Vec<u8>>> {
        let data = match &mut self.input {
            Input::Folder(folder) => match folder.file(path) {
                Ok(file) => Some(bounded(file, FILE_LIMIT)?),
                Err(err) if err.kind() == io::ErrorKind::NotFound => None,
                Err(_) => return Err("Cannot open theme file safely.".into()),
            },
            Input::Archive(archive) => archive.read(path)?,
            Input::Single(bytes) => {
                if bytes.is_empty() {
                    return Err(NEED_FOLDER.into());
                }
                Some(std::mem::take(bytes))
            }
        };
        if let Some(bytes) = &data {
            self.remaining = self
                .remaining
                .checked_sub(bytes.len())
                .ok_or("Theme package exceeds 32 MiB.")?;
        }
        Ok(data)
    }

    pub(super) fn dependency(&self, from: &str, path: &str) -> CommandResult<String> {
        if matches!(self.input, Input::Single(_)) {
            return Err(NEED_FOLDER.into());
        }
        relative(from, path)
    }
}

fn folder(path: &Path) -> CommandResult<Folder> {
    Folder::open(path).map_err(|_| "Cannot open theme folder.".into())
}

fn selected(path: &Path, limit: usize) -> CommandResult<Vec<u8>> {
    let parent = folder(path.parent().ok_or("Missing theme folder.")?)?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("Missing file name.")?;
    relative("", name)?;
    bounded(parent.file(name).map_err(|_| "Cannot open selected file.")?, limit)
}

pub(crate) fn inspect_theme_source(source: ThemeSource<'_>) -> CommandResult<CandidatePackage> {
    let (kind, input) = match source {
        ThemeSource::Directory(root) => ("vscode", Input::Folder(folder(root)?)),
        ThemeSource::Vsix(path) => ("vsix", Input::Archive(Archive::new(selected(path, ARCHIVE_LIMIT)?)?)),
        ThemeSource::OpenVsx(bytes) => ("openvsx", Input::Archive(Archive::new(bytes)?)),
        ThemeSource::File { path, folder: root } => {
            let (path, input) = if let Some(root) = root {
                let path = path.strip_prefix(root).map_err(|_| NEED_FOLDER)?;
                (path.to_str(), Input::Folder(folder(root)?))
            } else {
                (
                    path.file_name().and_then(|n| n.to_str()),
                    Input::Single(selected(path, FILE_LIMIT)?),
                )
            };
            let path = relative("", path.ok_or("Invalid theme file name.")?)?;
            let mut files = Files {
                input,
                remaining: TOTAL_LIMIT,
            };
            return Loader::new(&mut files).standalone(path);
        }
    };
    let mut files = Files {
        input,
        remaining: TOTAL_LIMIT,
    };
    let mut candidate = read_manifest(&mut files, kind)?;
    Loader::new(&mut files).prepare_all(&mut candidate)?;
    for name in [
        "LICENSE",
        "LICENSE.md",
        "LICENSE.txt",
        "LICENSE-MIT",
        "License",
        "license",
    ] {
        if let Some(bytes) = files.read(name)? {
            candidate.license_text = Some(String::from_utf8(bytes).map_err(|_| "Invalid license text.")?);
            break;
        }
    }
    Ok(candidate)
}

fn read_manifest(files: &mut Files, kind: &'static str) -> CommandResult<CandidatePackage> {
    let manifest = files.read("package.json")?.ok_or("Missing package.json.")?;
    let nls = files.read("package.nls.json")?;
    parse::manifest(manifest, nls, kind)
}

pub(super) fn inspect_vsix_manifest(path: &Path) -> CommandResult<CandidatePackage> {
    let mut files = Files {
        input: Input::Archive(Archive::new(selected(path, ARCHIVE_LIMIT)?)?),
        remaining: TOTAL_LIMIT,
    };
    read_manifest(&mut files, "vsix")
}

pub(crate) fn inspect_directory_manifest(path: &Path) -> CommandResult<CandidatePackage> {
    let mut files = Files {
        input: Input::Folder(folder(path)?),
        remaining: TOTAL_LIMIT,
    };
    read_manifest(&mut files, "vscode")
}

#[allow(dead_code)]
pub(crate) fn inspect_market_manifest(data: Vec<u8>, nls: Option<Vec<u8>>) -> CommandResult<CandidatePackage> {
    parse::manifest(data, nls, "openvsx")
}

pub(crate) fn prepare_theme<'a>(candidate: &'a CandidatePackage, variant: &str) -> CommandResult<&'a ThemePayload> {
    candidate
        .payloads
        .get(variant)
        .ok_or_else(|| "Theme variant unavailable.".into())
}

pub(crate) fn set_inferred_look(candidate: &mut CandidatePackage, look: &str) -> CommandResult<()> {
    let [variant] = candidate.variants.as_mut_slice() else {
        return Err("Expected a single file.".into());
    };
    if !variant.inferred {
        return Err("The theme specifies its base.".into());
    }
    let look = match look {
        "light" => "light",
        "dark" => "dark",
        _ => return Err("Invalid theme base.".into()),
    };
    candidate
        .payloads
        .get(&variant.variant_id)
        .ok_or("Theme variant unavailable.")?
        .validate(look)?;
    variant.look = look;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::fs;
    use std::io::{Cursor, Write};
    use std::path::PathBuf;
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn fixture(path: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/themes")
            .join(path)
    }

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in files {
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn from_file(path: &Path, folder: Option<&Path>) -> CommandResult<CandidatePackage> {
        inspect_theme_source(ThemeSource::File { path, folder })
    }

    fn payload(c: &CandidatePackage, index: usize) -> Value {
        serde_json::to_value(prepare_theme(c, &c.variants[index].variant_id).unwrap()).unwrap()
    }

    #[test]
    fn identical_directory_and_vsix_variants_match_catalog_keys() {
        let root = fixture("duo");
        let dir = inspect_theme_source(ThemeSource::Directory(&root)).unwrap();
        let data = ["package.json", "package.nls.json", "themes/dark.json", "themes/夜.json"]
            .map(|name| (format!("extension/{name}"), fs::read(root.join(name)).unwrap()));
        let bytes = archive(&data.each_ref().map(|(name, data)| (name.as_str(), data.as_slice())));
        let temp = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let vsix = temp.path().join("duo.vsix");
        fs::write(&vsix, bytes).unwrap();
        let zip = inspect_theme_source(ThemeSource::Vsix(&vsix)).unwrap();
        assert_ne!(zip.key, dir.key);
        assert_eq!(dir.display_name, "Night");
        assert_eq!(zip.variants.len(), 2);
        assert_eq!(zip.variants[1].name, "Midnight Soft");
        assert_eq!(
            zip.variants[0].variant_id,
            "9744f5a9dd0c2d27eba263f04db7953a19c5cc763416eddf19f9d95fbbb081f7"
        );
        assert_eq!(
            zip.variants[1].variant_id,
            "f964195a6f7d7edd286a748478dd7569e43a7c57328bb58334123604393e3bb0"
        );
        assert_eq!(payload(&zip, 1)["colors"]["editor.background"], "#222233");
        assert_eq!(payload(&zip, 1)["colors"]["editor.foreground"], "#DDDDDD");
        for i in 0..2 {
            assert_eq!(payload(&zip, i), payload(&dir, i));
        }
        assert!(prepare_theme(&dir, "unknown").is_err());
        assert!(!serde_json::to_string(&dir).unwrap().contains("editor.background"));
    }

    #[test]
    fn standalone_and_inherited_textmate_match_frontend_fixture() {
        let mut minimal = from_file(&fixture("minimal.jsonc"), None).unwrap();
        assert_eq!(minimal.display_name, "Snow // ice");
        assert_eq!(minimal.variants[0].look, "light");
        set_inferred_look(&mut minimal, "dark").unwrap();
        assert_eq!(minimal.variants[0].look, "dark");
        let tm = from_file(&fixture("duo/base.tmTheme"), None).unwrap();
        assert_eq!(tm.name, "Paper");
        let path = fixture("duo/themes/light.json");
        assert_eq!(from_file(&path, None).unwrap_err(), NEED_FOLDER);
        let mut child = from_file(&path, Some(&fixture("duo"))).unwrap();
        assert_eq!(child.variants[0].look, "light");
        assert!(set_inferred_look(&mut child, "dark").is_err());
        let expected: Value = serde_json::from_slice(&fs::read(fixture("expected.json")).unwrap()).unwrap();
        assert_eq!(payload(&child, 0), expected);
    }

    #[test]
    fn manifest_only_does_not_read_broken_files_and_full_inspection_is_atomic() {
        let broken = fixture("broken");
        let manifest = inspect_directory_manifest(&broken).unwrap();
        assert_eq!(manifest.variants.len(), 2);
        assert!(prepare_theme(&manifest, &manifest.variants[0].variant_id).is_err());
        assert!(
            inspect_theme_source(ThemeSource::Directory(&broken))
                .unwrap_err()
                .contains("color")
        );
        assert!(inspect_directory_manifest(&fixture("empty")).is_err());
        let inspect = |themes: Value| {
            inspect_market_manifest(
                json!({"name":"pkg","contributes":{"themes":themes}})
                    .to_string()
                    .into_bytes(),
                None,
            )
        };
        let hc = inspect(json!([{"path":"light.json","uiTheme":"hc-light"},{"path":"dark.json","uiTheme":"hc-black"}]))
            .unwrap();
        assert!(hc.variants.iter().all(|v| v.high_contrast));
        assert_eq!((hc.variants[0].look, hc.variants[1].look), ("light", "dark"));
        let item = json!({"path":"x.json","uiTheme":"vs"});
        assert!(inspect(json!([item, item])).unwrap_err().contains("Duplicate"));
        assert!(inspect(Value::Array(vec![item; 129])).unwrap_err().contains("128"));
    }

    #[test]
    fn normalize_textmate_styles_and_ignore_unusable_colors_and_scopes() {
        let root = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let path = root.path().join("theme.json");
        let theme = json!({"tokenColors":[
            {"scope":"keyword","settings":{"fontStyle":"normal","foreground":"white"}},
            {"scope":"string","settings":{"foreground":"inherit"}},
            {"scope":"variable","settings":{"fontStyle":"regular"}},
            {"scope":[],"settings":{"foreground":"#abc"}},
            {"scope":"comment","settings":{"foreground":"#def","background":"white"}}
        ]});
        fs::write(&path, theme.to_string()).unwrap();
        let data = payload(&from_file(&path, None).unwrap(), 0);
        assert_eq!(
            data["syntax"]["settings"],
            json!([
                {"scope":"keyword","settings":{"fontStyle":""}},
                {"scope":"variable","settings":{"fontStyle":""}},
                {"scope":"comment","settings":{"foreground":"#DDEEFF"}}
            ])
        );
        assert!(data["syntax"]["fg"].is_null());
    }

    #[test]
    fn allow_only_standard_apple_plist_doctypes() {
        let root = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let path = root.path().join("theme.tmTheme");
        let original = fixture("duo/base.tmTheme");
        let expected = payload(&from_file(&original, None).unwrap(), 0);
        let xml = fs::read_to_string(original).unwrap();
        let inspect = |header: &str| {
            fs::write(&path, xml.replace("<plist ", &format!("{header}\n<plist "))).unwrap();
            from_file(&path, None)
        };
        let apple =
            r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#;
        for header in [apple.to_owned(), apple.replace("Apple", "Apple Computer")] {
            assert_eq!(payload(&inspect(&header).unwrap(), 0), expected);
        }
        for header in [
            apple.replace("www.apple.com", "example.org"),
            apple.replace('>', " [<!ELEMENT plist ANY>]>"),
            format!("{apple}{apple}"),
            format!("{apple}<!ENTITY test 'value'>"),
        ] {
            assert!(inspect(&header).unwrap_err().contains("XML"));
        }
        fs::write(&path, xml.replace("<dict>", &format!("<dict>{apple}"))).unwrap();
        assert!(from_file(&path, None).unwrap_err().contains("XML"));
    }

    #[test]
    fn reject_invalid_data_cycles_and_deep_includes() {
        let root = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let path = root.path().join("theme.json");
        for (data, error) in [
            (r#"{"include":"./theme.json"}"#, "Circular"),
            (r#"{"include":"missing.json"}"#, "Missing"),
            (r#"{"include":"../outside.json"}"#, "relative"),
            (r##"{"type":"unknown","colors":{"foreground":"#abc"}}"##, "type"),
            (
                r##"{"tokenColors":[{"scope":[],"settings":{"foreground":"#abc"}}]}"##,
                "no supported",
            ),
            (
                r#"{"tokenColors":[{"scope":"keyword","settings":{"foreground":"white"}}]}"#,
                "no supported",
            ),
            (
                r#"{"tokenColors":[{"scope":"keyword","settings":{"foreground":"url(test)"}}]}"#,
                "Invalid theme color",
            ),
            (r#"{"colors":{"editor.background":"white"}}"#, "Invalid theme color"),
            (r#"{"tokenColors":false}"#, "JSON"),
            (r##"{"colors":{"irrelevant":"#fff"}}"##, "no supported"),
            (
                r#"{"tokenColors":[{"scope":"source","settings":{"fontStyle":"url(test)"}}]}"#,
                "font style",
            ),
            (r#"{"semanticTokenColors":{"keyword":"red"}}"#, "no supported"),
        ] {
            fs::write(&path, data).unwrap();
            assert!(
                from_file(&path, Some(root.path())).unwrap_err().contains(error),
                "{data}"
            );
        }
        for i in 0..17 {
            fs::write(
                root.path().join(format!("{i}.json")),
                json!({"include":format!("{}.json",i+1)}).to_string(),
            )
            .unwrap();
        }
        assert!(
            from_file(&root.path().join("0.json"), Some(root.path()))
                .unwrap_err()
                .contains("16")
        );
        let tm = root.path().join("bad.tmTheme");
        fs::write(&tm, r#"<!DOCTYPE plist SYSTEM "file:///ignored"><plist/>"#).unwrap();
        assert!(from_file(&tm, None).unwrap_err().contains("XML"));
    }

    #[test]
    fn unsafe_paths_and_archive_conflicts() {
        for path in [
            "../escape",
            "/tmp/file",
            "file:///tmp/x",
            "C:\\file",
            "\\\\host\\share",
            "https://host",
        ] {
            assert!(relative("theme.json", path).is_err());
        }
        for (a, b) in [("a", "A"), ("a", "a/b"), ("a", "a/../b"), ("a", "../b")] {
            assert!(Archive::new(archive(&[(a, b""), (b, b"")])).is_err());
        }
        let mut duplicate = archive(&[("a", b""), ("b", b"")]);
        for byte in &mut duplicate {
            if *byte == b'b' {
                *byte = b'a';
            }
        }
        assert!(Archive::new(duplicate).is_err());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.add_symlink("link", "other", SimpleFileOptions::default()).unwrap();
        assert!(Archive::new(zip.finish().unwrap().into_inner()).is_err());
    }

    #[test]
    fn entry_count_includes_unreferenced_archive_files() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for i in 0..4097 {
            zip.start_file(
                format!("file{i}"),
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
            )
            .unwrap();
        }
        let bytes = zip.finish().unwrap().into_inner();
        assert!(
            inspect_theme_source(ThemeSource::OpenVsx(bytes))
                .unwrap_err()
                .contains("4096")
        );
    }

    #[test]
    fn limits_apply_to_actual_bytes_and_textmate_inks() {
        assert!(
            inspect_theme_source(ThemeSource::OpenVsx(vec![0; ARCHIVE_LIMIT + 1]))
                .unwrap_err()
                .contains("25")
        );
        let zip = archive(&[("extension/package.json", &vec![0; FILE_LIMIT + 1])]);
        assert!(
            inspect_theme_source(ThemeSource::OpenVsx(zip))
                .unwrap_err()
                .contains("4 MiB")
        );
        let tmp = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let path = tmp.path().join("file.json");
        let mut files = Files {
            input: Input::Folder(folder(tmp.path()).unwrap()),
            remaining: TOTAL_LIMIT,
        };
        fs::write(&path, vec![0; FILE_LIMIT]).unwrap();
        for _ in 0..8 {
            files.read("file.json").unwrap();
        }
        assert!(files.read("file.json").unwrap_err().contains("32"));
        let rules: Vec<_> = (0..512)
            .map(|i| json!({"scope":"keyword","settings":{"foreground":format!("#{i:06x}")}}))
            .collect();
        fs::write(&path, json!({"tokenColors":rules}).to_string()).unwrap();
        assert!(from_file(&path, None).unwrap_err().contains("511"));
    }

    #[test]
    fn reject_hard_links() {
        let root = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let data = root.path().join("data");
        fs::write(&data, b"{}").unwrap();
        fs::hard_link(data, root.path().join("theme.json")).unwrap();
        assert!(folder(root.path()).unwrap().file("theme.json").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn reject_links_and_special_files_and_pin_folder() {
        use std::os::unix::fs::symlink;
        let root = oxbow_core::cli::private_temp_folder("oxbow-import-").unwrap();
        let dir = root.path().join("selected");
        fs::create_dir(&dir).unwrap();
        let selected = folder(&dir).unwrap();
        symlink(fixture("duo"), dir.join("link")).unwrap();
        symlink(fixture("minimal.jsonc"), dir.join("file")).unwrap();
        assert!(folder(Path::new("/dev")).unwrap().file("null").is_err());
        for path in ["link/package.json", "file"] {
            assert!(selected.file(path).is_err());
        }
        fs::rename(&dir, root.path().join("moved")).unwrap();
        symlink(fixture("duo"), dir).unwrap();
        assert!(selected.file("package.json").is_err());
    }
}
