//! Convert inert JSONC and TextMate data into the same payload the local store reads.
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::rc::Rc;

use serde::{Deserialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::source::{CandidatePackage, CandidateVariant, FILE_LIMIT, Files, TOTAL_LIMIT, relative};
use super::store::{DATA_LIMIT, Rule, Scope, Style, ThemePayload};
use crate::CommandResult;

fn json<T: DeserializeOwned>(mut data: Vec<u8>) -> CommandResult<T> {
    if data.len() > FILE_LIMIT {
        return Err("Theme file exceeds 4 MiB.".into());
    }
    json_strip_comments::strip_slice(&mut data).map_err(|_| "Invalid JSONC comment.")?;
    let data = data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data);
    if data.iter().find(|c| !c.is_ascii_whitespace()) != Some(&b'{') {
        return Err("Expected a JSON theme object.".into());
    }
    serde_json::from_slice(data).map_err(|err| format!("Invalid theme JSON at line {}.", err.line()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    name: String,
    display_name: Option<String>,
    publisher: Option<String>,
    version: Option<String>,
    license: Option<String>,
    contributes: Option<Contributions>,
}

#[derive(Deserialize)]
struct Contributions {
    themes: Option<Vec<Contribution>>,
}

#[derive(Deserialize)]
struct Contribution {
    label: Option<String>,
    id: Option<String>,
    path: String,
    #[serde(rename = "uiTheme")]
    ui_theme: String,
}

fn variant_key(id: Option<&str>, path: &str, high_contrast: bool) -> String {
    let identity = match id.filter(|id| !id.is_empty()) {
        Some(id) => format!("id:{id}"),
        None => format!("path:{path}"),
    };
    let mut hash = Sha256::new();
    if high_contrast {
        hash.update(b"hc:");
    }
    hash.update(identity.as_bytes());
    use std::fmt::Write;
    let mut key = String::with_capacity(64);
    for byte in hash.finalize() {
        write!(key, "{byte:02x}").unwrap();
    }
    key
}

fn stem(path: &str) -> String {
    Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_owned()
}

fn package(name: String, source: &'static str) -> CandidatePackage {
    CandidatePackage {
        key: Uuid::new_v4().to_string(),
        source,
        display_name: name.clone(),
        name,
        publisher: None,
        version: None,
        license: None,
        license_text: None,
        variants: Vec::new(),
        warnings: Vec::new(),
        payloads: HashMap::new(),
    }
}

pub(super) const NO_THEMES: &str = "Package has no color themes.";

pub(super) fn manifest(data: Vec<u8>, nls: Option<Vec<u8>>, source: &'static str) -> CommandResult<CandidatePackage> {
    let manifest: Manifest = json(data)?;
    let themes = manifest.contributes.and_then(|c| c.themes).unwrap_or_default();
    if themes.is_empty() {
        return Err(NO_THEMES.into());
    }
    if themes.len() > 128 {
        return Err("Package exceeds 128 theme variants.".into());
    }
    let translations: HashMap<String, serde_json::Value> = nls.map(json).transpose()?.unwrap_or_default();
    let localize = |label: String| {
        let key = label.strip_prefix('%').and_then(|s| s.strip_suffix('%'));
        match key {
            Some(key) => translations.get(key)?.as_str().map(str::to_owned),
            None => Some(label),
        }
    };
    let mut result = package(manifest.name, source);
    if let Some(name) = manifest.display_name.and_then(localize) {
        result.display_name = name;
    }
    result.publisher = manifest.publisher;
    result.version = manifest.version;
    result.license = manifest.license;
    if result.license.is_none() {
        result.warnings.push("Unknown license.".into());
    }
    let mut label_bytes = 0;
    let mut keys = HashSet::new();
    for theme in themes {
        let path = relative("", &theme.path)?;
        let (look, high_contrast) = match theme.ui_theme.as_str() {
            "vs" => ("light", false),
            "vs-dark" => ("dark", false),
            "hc-light" => ("light", true),
            "hc-black" => ("dark", true),
            _ => return Err("Unsupported uiTheme.".into()),
        };
        let variant_id = variant_key(theme.id.as_deref(), &path, high_contrast);
        if !keys.insert(variant_id.clone()) {
            return Err("Duplicate theme variant.".into());
        }
        let name = theme
            .label
            .and_then(localize)
            .or(theme.id)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| stem(&path));
        label_bytes += name.len();
        if label_bytes > DATA_LIMIT {
            return Err("Theme index exceeds 8 MiB.".into());
        }
        result.variants.push(CandidateVariant {
            variant_id,
            name,
            look,
            high_contrast,
            path,
            inferred: false,
        });
    }
    Ok(result)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Layer {
    name: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    include: Option<String>,
    #[serde(default)]
    colors: HashMap<String, Option<String>>,
    token_colors: Option<Tokens>,
    settings: Option<Vec<Token>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Tokens {
    Path(String),
    Rules(Vec<Token>),
}

#[derive(Deserialize)]
struct Token {
    scope: Option<Scope>,
    settings: TokenStyle,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenStyle {
    foreground: Option<String>,
    background: Option<String>,
    font_style: Option<String>,
}

// Only roles consumed by workbenchTheme.ts and themeCatalog.ts can make a theme usable.
const COLOR_ROLES: &[&str] = &[
    "button.background",
    "button.foreground",
    "descriptionForeground",
    "diffEditor.insertedLineBackground",
    "diffEditor.insertedTextBackground",
    "diffEditor.insertedTextBorder",
    "diffEditor.removedLineBackground",
    "diffEditor.removedTextBackground",
    "diffEditor.removedTextBorder",
    "editor.background",
    "editor.foreground",
    "editorBracketHighlight.foreground1",
    "editorBracketHighlight.foreground2",
    "editorBracketHighlight.foreground3",
    "editorBracketHighlight.foreground4",
    "editorBracketHighlight.foreground5",
    "editorBracketHighlight.foreground6",
    "editorGroup.border",
    "editorGroupHeader.tabsBackground",
    "editorGroupHeader.tabsBorder",
    "editorGutter.addedBackground",
    "editorGutter.deletedBackground",
    "editorLineNumber.foreground",
    "editorWarning.foreground",
    "editorWidget.background",
    "focusBorder",
    "foreground",
    "gitDecoration.addedResourceForeground",
    "gitDecoration.deletedResourceForeground",
    "icon.foreground",
    "input.background",
    "input.border",
    "input.foreground",
    "list.hoverBackground",
    "list.inactiveSelectionBackground",
    "menu.background",
    "menu.border",
    "menu.foreground",
    "menu.selectionBackground",
    "panel.border",
    "progressBar.background",
    "quickInput.background",
    "sideBar.background",
    "sideBar.border",
    "tab.activeBackground",
    "tab.activeBorderTop",
    "tab.activeForeground",
    "tab.border",
    "tab.divider",
    "tab.inactiveBackground",
    "tab.inactiveForeground",
    "terminal.background",
    "terminal.foreground",
    "textLink.foreground",
    "widget.border",
];

fn color(value: &str) -> CommandResult<String> {
    let invalid = "Invalid theme color.";
    let hex = value.strip_prefix('#').ok_or(invalid)?;
    if !matches!(hex.len(), 3 | 4 | 6 | 8) || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(invalid.into());
    }
    let mut result = String::from("#");
    for c in hex.chars() {
        result.push(c.to_ascii_uppercase());
        if hex.len() <= 4 {
            result.push(c.to_ascii_uppercase());
        }
    }
    if result.len() == 9 && result.ends_with("FF") {
        result.truncate(7);
    }
    Ok(result)
}

impl Layer {
    // Includes shared by multiple variants are parsed and normalized once per inspection.
    fn normalize(&mut self) -> CommandResult<()> {
        self.colors
            .retain(|key, _| COLOR_ROLES.binary_search(&key.as_str()).is_ok());
        for value in self.colors.values_mut().flatten() {
            if value != "default" {
                *value = color(value)?;
            }
        }
        let rules = match (&mut self.settings, &mut self.token_colors) {
            (Some(tokens), _) | (_, Some(Tokens::Rules(tokens))) => tokens,
            _ => return Ok(()),
        };
        rules.retain(|token| !matches!(&token.scope, Some(Scope::Many(scopes)) if scopes.is_empty()));
        for token in rules {
            let style = &mut token.settings;
            if let Some(font) = &mut style.font_style
                && matches!(font.trim(), "normal" | "regular")
            {
                font.clear();
            }
            // TextMate ignores named colors and keywords such as "inherit".
            for field in [&mut style.foreground, &mut style.background] {
                if let Some(value) = field {
                    if !value.is_empty() && value.bytes().all(|c| c.is_ascii_alphabetic()) {
                        *field = None;
                    } else {
                        *value = color(value)?;
                    }
                }
            }
        }
        Ok(())
    }
}

fn apply_rules(payload: &mut ThemePayload, tokens: &[Token]) {
    for Token { scope, settings } in tokens {
        let foreground = settings.foreground.clone();
        let Some(scope) = scope
            .as_ref()
            .filter(|s| !matches!(s, Scope::One(s) if s.trim().is_empty()))
        else {
            if foreground.is_some() {
                payload.syntax.fg = foreground;
            }
            if settings.background.is_some() {
                payload.syntax.bg.clone_from(&settings.background);
            }
            continue;
        };
        if foreground.is_some() || settings.font_style.is_some() {
            payload.syntax.settings.push(Rule {
                scope: scope.clone(),
                settings: Style {
                    foreground,
                    font_style: settings.font_style.clone(),
                },
            });
        }
    }
}

// Remove the two conventional plist headers before parsing. Never pass a DTD to plist.
fn plist_xml(data: Vec<u8>) -> CommandResult<String> {
    let mut xml = String::from_utf8(data).map_err(|_| "Expected UTF-8 tmTheme.")?;
    let invalid = "XML declarations with external resources are unsupported.";
    if xml.contains("<!ENTITY") || xml.contains('\0') {
        return Err(invalid.into());
    }
    if xml.contains("<!DOCTYPE") {
        let prolog = xml.trim_start_matches('\u{feff}').trim_start();
        let body = if prolog.starts_with("<?xml ") {
            prolog.split_once("?>").ok_or(invalid)?.1.trim_start()
        } else {
            prolog
        };
        let headers = [
            r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#,
            r#"<!DOCTYPE plist PUBLIC "-//Apple Computer//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#,
        ];
        let header = headers.iter().find(|h| body.starts_with(**h)).ok_or(invalid)?;
        let start = xml.len() - body.len();
        xml.drain(start..start + header.len());
        if xml.contains("<!DOCTYPE") {
            return Err(invalid.into());
        }
    }
    Ok(xml)
}

fn read_layer(path: &str, data: Vec<u8>) -> CommandResult<Layer> {
    let ext = path.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    match ext.as_str() {
        "json" | "jsonc" => json(data),
        "tmtheme" => {
            #[derive(Deserialize)]
            struct TextMate {
                name: Option<String>,
                settings: Vec<Token>,
            }
            let xml = plist_xml(data)?;
            let tm: TextMate = plist::from_reader_xml(xml.as_bytes()).map_err(|_| "Invalid tmTheme.")?;
            Ok(Layer {
                name: tm.name,
                settings: Some(tm.settings),
                ..Layer::default()
            })
        }
        _ => Err("Expected a JSON, JSONC or tmTheme file.".into()),
    }
}

pub(super) struct Loader<'a> {
    files: &'a mut Files,
    layers: HashMap<String, Rc<Layer>>,
    stack: Vec<String>,
    prepared_bytes: usize,
}

impl<'a> Loader<'a> {
    pub(super) fn new(files: &'a mut Files) -> Self {
        Self {
            files,
            layers: HashMap::new(),
            stack: Vec::new(),
            prepared_bytes: 0,
        }
    }

    fn layer(&mut self, path: &str) -> CommandResult<Rc<Layer>> {
        if let Some(layer) = self.layers.get(path) {
            return Ok(layer.clone());
        }
        let data = self
            .files
            .read(path)?
            .ok_or_else(|| format!("Missing theme file: {path}"))?;
        let mut layer = read_layer(path, data)?;
        layer.normalize()?;
        let layer = Rc::new(layer);
        self.layers.insert(path.to_owned(), layer.clone());
        Ok(layer)
    }

    fn apply(&mut self, path: &str, payload: &mut ThemePayload) -> CommandResult<()> {
        if self.stack.len() > 16 {
            return Err("Theme exceeds 16 levels of includes.".into());
        }
        if self.stack.iter().any(|entry| entry == path) {
            return Err("Circular theme include.".into());
        }
        self.stack.push(path.to_owned());
        let layer = self.layer(path)?;
        if let Some(parent) = &layer.include {
            self.apply(&self.files.dependency(path, parent)?, payload)?;
        }
        if let Some(settings) = &layer.settings {
            apply_rules(payload, settings);
        } else {
            for (key, value) in &layer.colors {
                match value.as_deref() {
                    Some("default") => {
                        payload.colors.remove(key);
                    }
                    Some(value) => {
                        payload.colors.insert(key.clone(), value.to_owned());
                    }
                    None => (),
                }
            }
            match &layer.token_colors {
                Some(Tokens::Path(file)) => {
                    let file = self.files.dependency(path, file)?;
                    if !file.to_ascii_lowercase().ends_with(".tmtheme") {
                        return Err("Expected a tmTheme reference.".into());
                    }
                    self.apply(&file, payload)?;
                }
                Some(Tokens::Rules(tokens)) => apply_rules(payload, tokens),
                None => (),
            }
        }
        self.stack.pop();
        Ok(())
    }

    fn payload(&mut self, path: &str) -> CommandResult<ThemePayload> {
        let mut payload = ThemePayload::default();
        self.apply(path, &mut payload)?;
        let syntax = &mut payload.syntax;
        if payload.colors.is_empty() && syntax.settings.is_empty() && syntax.fg.is_none() && syntax.bg.is_none() {
            return Err("Theme has no supported colors or rules.".into());
        }
        for i in 1..=6 {
            if let Some(value) = payload.colors.get(&format!("editorBracketHighlight.foreground{i}")) {
                syntax.brackets.resize(i, None);
                syntax.brackets[i - 1] = Some(value.clone());
            }
        }
        // A shared include may be repeated in every variant. Bound the expanded copy too.
        let size = serde_json::to_vec(&payload).map_err(|_| "Cannot encode theme.")?.len();
        if size > DATA_LIMIT {
            return Err("Prepared theme exceeds 8 MiB.".into());
        }
        self.prepared_bytes += size;
        if self.prepared_bytes > TOTAL_LIMIT {
            return Err("Prepared package exceeds 32 MiB.".into());
        }
        Ok(payload)
    }

    pub(super) fn prepare_all(&mut self, candidate: &mut CandidatePackage) -> CommandResult<()> {
        for variant in &candidate.variants {
            let payload = self.payload(&variant.path)?;
            payload.validate(variant.look)?;
            candidate.payloads.insert(variant.variant_id.clone(), payload);
        }
        Ok(())
    }

    pub(super) fn standalone(&mut self, path: String) -> CommandResult<CandidatePackage> {
        let layer = self.layer(&path)?;
        let payload = self.payload(&path)?;
        let (look, high_contrast) = match layer.kind.as_deref() {
            Some("dark") => ("dark", false),
            Some("light") => ("light", false),
            Some("hcLight" | "hc-light") => ("light", true),
            Some("hcDark" | "hc-black") => ("dark", true),
            Some(_) => return Err("Unsupported theme type.".into()),
            None => {
                let bg = payload.colors.get("editor.background").or(payload.syntax.bg.as_ref());
                let light = bg.is_some_and(|bg| {
                    let channel = |i| u32::from_str_radix(&bg[i..i + 2], 16).expect("normalized color");
                    299 * channel(1) + 587 * channel(3) + 114 * channel(5) >= 128_000
                });
                (if light { "light" } else { "dark" }, false)
            }
        };
        payload.validate(look)?;
        let name = layer
            .name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| stem(&path));
        let mut candidate = package(name.clone(), "file");
        let variant_id = variant_key(None, path.rsplit('/').next().unwrap_or(&path), high_contrast);
        candidate.payloads.insert(variant_id.clone(), payload);
        candidate.variants.push(CandidateVariant {
            variant_id,
            name,
            look,
            high_contrast,
            path,
            inferred: layer.kind.is_none(),
        });
        candidate.warnings.push("Unknown license.".into());
        Ok(candidate)
    }
}
