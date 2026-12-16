//! Read only the local, prepared format. No source packages are opened on startup.
use std::collections::{BTreeMap, HashSet};
use std::io::{ErrorKind, Read};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::CommandResult;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub(crate) struct ThemeCatalog {
    pub(crate) generation: u64,
    pub(super) installed: Vec<ThemeEntry>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThemeEntry {
    pub(super) id: String,
    pub(super) package_id: String,
    pub(super) variant_id: String,
    pub(super) revision: String,
    pub(super) name: String,
    pub(super) look: String,
    pub(super) high_contrast: bool,
    pub(super) source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) package_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) sample: Option<[Option<String>; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) extension_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) license_digest: Option<String>,
}

#[derive(Deserialize)]
struct Index {
    version: u32,
    #[serde(flatten)]
    catalog: ThemeCatalog,
}

fn key(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

pub(super) const DATA_LIMIT: usize = 8 * 1024 * 1024;

pub(super) fn read(root: &Path, parts: &[&str]) -> CommandResult<Option<Vec<u8>>> {
    read_bounded(root, parts, DATA_LIMIT)
}

pub(super) fn read_bounded(root: &Path, parts: &[&str], limit: usize) -> CommandResult<Option<Vec<u8>>> {
    let mut path = root.to_path_buf();
    for part in parts {
        path.push(part);
        match path.symlink_metadata() {
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(meta) if meta.is_dir() || meta.is_file() => (),
            _ => return Err("Invalid theme storage path.".into()),
        }
    }
    let mut data = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(limit as u64 + 1).read_to_end(&mut data))
        .map_err(|_| "Cannot read theme data.")?;
    if data.len() > limit {
        return Err("Theme data is too large.".into());
    }
    Ok(Some(data))
}

impl ThemeCatalog {
    pub(crate) fn read(root: &Path) -> CommandResult<Self> {
        let Some(data) = read(root, &["themes", "index.json"])? else {
            return Ok(Self::default());
        };
        Self::decode(&data)
    }

    pub(super) fn encode(&self) -> CommandResult<String> {
        let data = serde_json::to_string(
            &serde_json::json!({"version":1,"generation":self.generation,"installed":self.installed}),
        )
        .map_err(|e| e.to_string())?;
        if data.len() > DATA_LIMIT {
            return Err("Theme index exceeds 8 MiB.".into());
        }
        Self::decode(data.as_bytes())?;
        Ok(data)
    }

    fn decode(data: &[u8]) -> CommandResult<Self> {
        let Index { version, catalog } = serde_json::from_slice(data).map_err(|_| "Invalid theme index.")?;
        if version != 1 || !(1..=9_007_199_254_740_991).contains(&catalog.generation) {
            return Err("Unsupported theme index.".into());
        }
        let mut variants = HashSet::new();
        let mut packages = BTreeMap::new();
        for entry in &catalog.installed {
            let package = (
                &entry.revision,
                &entry.source,
                &entry.extension_id,
                &entry.publisher,
                &entry.license_digest,
            );
            if packages
                .insert(&entry.package_id, package)
                .is_some_and(|previous| previous != package)
                || !key(&entry.package_id)
                || !key(&entry.variant_id)
                || !key(&entry.revision)
                || !matches!(entry.look.as_str(), "light" | "dark")
                || !matches!(entry.source.as_str(), "file" | "vsix" | "vscode" | "openvsx")
                || entry.name.trim().is_empty()
                || entry.id != format!("user/{}/{}/{}", entry.package_id, entry.variant_id, entry.look)
                || !variants.insert((&entry.package_id, &entry.variant_id))
            {
                return Err("Invalid installed theme.".into());
            }
        }
        Ok(catalog)
    }

    pub(crate) fn entry(&self, id: &str) -> Option<&ThemeEntry> {
        self.installed.iter().find(|entry| entry.id == id)
    }

    pub(crate) fn update(&mut self, next: Self) -> CommandResult<bool> {
        if self.generation == next.generation && *self != next {
            return Err("Theme index changed without a new generation.".into());
        }
        if next.generation <= self.generation {
            return Ok(false);
        }
        *self = next;
        Ok(true)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ThemePayload {
    pub(super) colors: BTreeMap<String, String>,
    pub(super) syntax: Syntax,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Syntax {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) fg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) bg: Option<String>,
    pub(super) brackets: Vec<Option<String>>,
    pub(super) settings: Vec<Rule>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rule {
    pub(super) scope: Scope,
    pub(super) settings: Style,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub(super) enum Scope {
    One(String),
    Many(Vec<String>),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Style {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) foreground: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) font_style: Option<String>,
}

// Match themeHex and opaqueOver in prepareTheme. The input has already been checked.
fn rgba(hex: &str) -> u32 {
    let value = u32::from_str_radix(&hex[1..], 16).expect("validated color");
    if hex.len() == 7 { value << 8 | 255 } else { value }
}

fn opaque_over(color: u32, base: u32) -> u32 {
    let alpha = color & 255;
    let mut result = 255;
    for shift in [8, 16, 24] {
        let from = (base >> shift) & 255;
        let to = (color >> shift) & 255;
        result |= ((from * (255 - alpha) + to * alpha + 127) / 255) << shift;
    }
    result
}

impl ThemeEntry {
    pub(crate) fn revision(&self) -> &str {
        &self.revision
    }

    pub(crate) fn payload(&self, root: &Path) -> CommandResult<Option<ThemePayload>> {
        let name = format!("{}.json", self.variant_id);
        let Some(data) = read(root, &["themes", "packages", &self.package_id, &self.revision, &name])? else {
            return Ok(None);
        };
        if let Some(expected) = &self.digest
            && super::install::digest(&data) != *expected
        {
            return Err("Theme data changed on disk.".into());
        }
        let payload: ThemePayload = serde_json::from_slice(&data).map_err(|_| "Invalid theme data.")?;
        payload.validate(&self.look)?;
        Ok(Some(payload))
    }
}

impl ThemePayload {
    pub(super) fn sample(&self) -> [Option<String>; 4] {
        let mut sample = [
            self.colors
                .get("editor.background")
                .or(self.syntax.bg.as_ref())
                .cloned(),
            None,
            None,
            None,
        ];
        for rule in &self.syntax.settings {
            let Some(color) = &rule.settings.foreground else {
                continue;
            };
            let mut add = |scope: &str| {
                let index = match scope.trim() {
                    "keyword" => 1,
                    "entity.name.function" => 2,
                    "string" => 3,
                    _ => return,
                };
                sample[index] = Some(color.clone());
            };
            match &rule.scope {
                Scope::One(scopes) => scopes.split(',').for_each(add),
                Scope::Many(scopes) => {
                    for scope in scopes {
                        add(scope)
                    }
                }
            }
        }
        sample
    }

    pub(super) fn validate(&self, look: &str) -> CommandResult<()> {
        let syntax = &self.syntax;
        for rule in &syntax.settings {
            if let Some(style) = &rule.settings.font_style
                && !style
                    .split_whitespace()
                    .all(|word| matches!(word, "bold" | "italic" | "underline" | "strikethrough"))
            {
                return Err("Invalid TextMate font style.".into());
            }
        }
        let mut foregrounds = syntax
            .settings
            .iter()
            .filter_map(|rule| rule.settings.foreground.as_ref());
        for color in self
            .colors
            .values()
            .chain(syntax.fg.iter())
            .chain(syntax.bg.iter())
            .chain(syntax.brackets.iter().flatten())
            .chain(foregrounds.clone())
        {
            if !matches!(color.len(), 7 | 9)
                || !color.starts_with('#')
                || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err("Invalid theme color.".into());
            }
        }
        let [base_fg, base_bg] = if look == "light" {
            crate::preferences::DEFAULT_LIGHT_INKS
        } else {
            crate::preferences::DEFAULT_DARK_INKS
        };
        let fg = self.colors.get("editor.foreground").or(syntax.fg.as_ref());
        let bg = self.colors.get("editor.background").or(syntax.bg.as_ref());
        let mut colors = HashSet::from([
            rgba(fg.map_or(base_fg, String::as_str)),
            opaque_over(rgba(bg.map_or(base_bg, String::as_str)), rgba(base_bg)),
        ]);
        // TextMate has nine bits for foregrounds. Zero is reserved. Brackets have their own palette.
        if foregrounds.any(|color| colors.insert(rgba(color)) && colors.len() > 511) {
            return Err("TextMate supports up to 511 distinct colors per theme.".into());
        }
        Ok(())
    }
}
