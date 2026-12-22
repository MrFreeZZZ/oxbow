//! Assignments in configuration files and source. Offsets always refer to the
//! original line so that the Console can combine all masks before replacing text.
#[cfg(test)]
use super::OwnRule;
use super::{OwnRules, ScanMode};
use regex::Regex;
use std::sync::LazyLock;

static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|[^A-Za-z0-9_$])["']?([A-Za-z_$][A-Za-z0-9_.$-]*)(?:\\?["'])?\s*(:=|=>|=|:)"#)
        .expect("assignment rule")
});

// Java properties also allow just whitespace between key and value.
static PROPERTY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t\x0c]*([A-Za-z_$][A-Za-z0-9_.$-]*)[ \t\x0c]+").expect("property rule"));

fn property(line: &str, masking: bool) -> Option<(&str, &str)> {
    // git grep [-n] may include a path and a line number in its output.
    let line = if masking && let Some((_, rest)) = line.split_once(".properties:") {
        rest.split_once(':')
            .filter(|(n, _)| n.bytes().all(|b| b.is_ascii_digit()))
            .map_or(rest, |(_, text)| text)
    } else {
        line
    };
    // A diff can prefix an added or deleted property with a marker.
    let text = line.strip_prefix(['+', '-']).unwrap_or(line);
    let caps = PROPERTY.captures(text)?;
    let value = &text[caps.get(0)?.end()..];
    if value.is_empty() || value.starts_with(['=', ':']) {
        return None;
    }
    Some((caps.get(1)?.as_str(), value))
}

// A component at the end of the name, including common suffixes and camel case.
// A word in the middle of a name such as tokenFirst is insufficient.
static SECRET_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:(?:^|[._$-])(?i:passw(?:or)?d|pwd|api[._-]?key|access[._-]?key|private[._-]?key|secret(?:[._-]?key)?|token|credential)",
        r"|[a-z0-9](?:Password|Passwd|Pwd|APIKey|ApiKey|AccessKey|PrivateKey|Secret(?:Key)?|Token|Credential))",
        r"(?:[._-][vV]?[0-9]+)?$"
    )).expect("secret name rule")
});

fn category(name: &str) -> Option<&'static str> {
    if !SECRET_NAME.is_match(name) {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    Some(if lower.contains("pass") || lower.contains("pwd") {
        "Password"
    } else if lower.contains("token") {
        "Token"
    } else if lower.contains("secret") || !lower.contains("key") {
        "Secret"
    } else {
        "API key"
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Syntax {
    #[default]
    Unknown,
    Source,
    Env,
    Shell,
    Properties,
    Ini,
    Json,
    Toml,
    Yaml,
    Terraform,
}

pub(super) fn syntax(path: Option<&str>) -> Syntax {
    let Some(path) = path else {
        return Syntax::Unknown;
    };
    let file = path.rsplit(['/', '\\']).next().unwrap_or(path);
    if file.get(..5).is_some_and(|s| s.eq_ignore_ascii_case(".env.")) {
        return Syntax::Env;
    }
    let Some((_, ext)) = file.rsplit_once('.') else {
        return Syntax::Unknown;
    };
    for (kind, extensions) in [
        (Syntax::Ini, &["npmrc", "pypirc", "ini"][..]),
        (Syntax::Env, &["env"]),
        (Syntax::Shell, &["envrc", "sh", "bash", "zsh"]),
        (Syntax::Terraform, &["tf", "tfvars"]),
        (Syntax::Properties, &["properties"]),
        (Syntax::Toml, &["toml"]),
        (Syntax::Yaml, &["yaml", "yml"]),
        (Syntax::Json, &["json"]),
        (
            Syntax::Source,
            &[
                "rs", "ts", "tsx", "js", "jsx", "mjs", "svelte", "py", "go", "java", "c", "h", "cpp", "cs", "php",
                "swift", "kt", "rb", "cjs", "mts", "cts", "vue", "scala",
            ],
        ),
    ] {
        if extensions.iter().any(|e| ext.eq_ignore_ascii_case(e)) {
            return kind;
        }
    }
    Syntax::Unknown
}

fn literal_single_quotes(format: Syntax) -> bool {
    matches!(format, Syntax::Toml | Syntax::Yaml | Syntax::Env | Syntax::Shell)
}

// Scan once, including strings in arrays and non-secret fields. JSON has
// no comments and properties only recognize them at the start of a line.
fn before_comment(line: &str, format: Syntax) -> Option<&str> {
    match format {
        Syntax::Properties if line.trim_start().starts_with(['#', '!']) => return Some(""),
        Syntax::Env | Syntax::Shell | Syntax::Toml | Syntax::Yaml | Syntax::Ini | Syntax::Terraform
            if line.contains('#') || format == Syntax::Ini && line.contains(';') => {}
        _ => return Some(line),
    }
    let mut quote = None;
    let mut skip = 0;
    let mut escape = false;
    for (i, b) in line.bytes().enumerate() {
        if i.is_multiple_of(16 * 1024) && crate::cli::check_stop().is_err() {
            return None;
        }
        if i < skip {
            continue;
        }
        if escape {
            escape = false;
        } else if b == b'\\' && !(literal_single_quotes(format) && matches!(quote, Some((b'\'', _)))) {
            escape = true;
        } else if let Some((delimiter, width)) = quote {
            if b == delimiter && line.as_bytes()[i..].starts_with(&[b; 3][..width]) {
                quote = None;
                skip = i + width;
                if width == 3 {
                    skip += line.as_bytes()[skip..]
                        .iter()
                        .take(2)
                        .take_while(|&&byte| byte == delimiter)
                        .count();
                }
            }
        } else if matches!(b, b'\'' | b'"') || b == b'`' && matches!(format, Syntax::Env | Syntax::Shell) {
            let width = if format == Syntax::Toml && line.as_bytes()[i..].starts_with(&[b; 3]) {
                3
            } else {
                1
            };
            quote = Some((b, width));
            skip = i + width;
        } else if (b == b'#' || b == b';' && format == Syntax::Ini)
            && (format == Syntax::Toml || i == 0 || line.as_bytes()[i - 1].is_ascii_whitespace())
        {
            return Some(&line[..i]);
        }
    }
    Some(line)
}

fn variable(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') && !s.as_bytes()[0].is_ascii_digit()
}

// Consume whole references, leaving a literal suffix for the caller.
fn after_templates(mut s: &str) -> &str {
    loop {
        let (body, close) = if let Some(inner) = s.strip_prefix("{{").or_else(|| s.strip_prefix("${{")) {
            (inner, "}}")
        } else if let Some(inner) = s.strip_prefix("${") {
            (inner, "}")
        } else {
            return s;
        };
        // Never rescan the suffix beyond the next opener for every broken reference.
        let Some(rest) = body.find(['{', '}']).and_then(|i| body[i..].strip_prefix(close)) else {
            return s;
        };
        s = rest;
    }
}

pub(super) fn templates_only(s: &str) -> bool {
    if !after_templates(s).is_empty() {
        return false;
    }
    // A shell fallback can itself be a password. An ordinary substitution
    // (including several adjacent references) contains no literal credential.
    !s.split("${").skip(1).any(|part| {
        let body = part.split_once('}').map_or(part, |(body, _)| body);
        let Some((name, fallback)) = body.split_once(['-', '=', '+']) else {
            return false;
        };
        variable(name.trim_end_matches(':'))
            && !fallback.is_empty()
            && !fallback.strip_prefix('$').is_some_and(variable)
    })
}

pub(super) fn placeholder(s: &str) -> bool {
    let s = s.trim();
    s.is_empty()
        || s.chars()
            .all(|c| matches!(c, '*' | 'x' | 'X' | '.' | '-' | '_' | '•' | '?' | '#' | '0' | '…'))
        || [
            "null",
            "none",
            "nil",
            "true",
            "false",
            "undefined",
            "changeme",
            "example",
            "placeholder",
            "gsk_your_secret_key_here",
            "your_token_here",
            "your_api_key_here",
            "your_password_here",
        ]
        .iter()
        .any(|v| s.eq_ignore_ascii_case(v))
        || (s.starts_with('<') && s.ends_with('>'))
        || templates_only(s)
        || s.strip_prefix('$').is_some_and(variable)
        || s.strip_prefix('%')
            .and_then(|v| v.strip_suffix('%'))
            .is_some_and(variable)
}

// A bare value in source must be more than an identifier or a reference.
// Configuration also accepts passwords without digits, and embedded dots.
fn code_reference(value: &str) -> bool {
    value.starts_with("++")
        || value.starts_with("--")
        || value.contains(['(', '[', '{', '<', '>', '?', '&', ':'])
        || value.contains('.')
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.'))
        || value.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_')
}

pub(super) fn provider_reference(format: Syntax, value: &str) -> bool {
    match format {
        Syntax::Source => code_reference(value) || variable(value),
        Syntax::Unknown => value.contains('(') || value.starts_with("process.env."),
        _ => false,
    }
}

fn public_stripe_key(value: &str) -> bool {
    value
        .strip_prefix("pk_live_")
        .or_else(|| value.strip_prefix("pk_test_"))
        .is_some_and(|body| !body.is_empty() && body.bytes().all(|b| b.is_ascii_alphanumeric()))
}

// Skip a type annotation before a literal in Rust, TypeScript etc.
fn after_type(rest: &str) -> &str {
    let n = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'&' | b':' | b'<' | b'>' | b'.'))
        .count();
    if n > 0
        && let Some(value) = rest[n..].trim_start().strip_prefix('=')
        && !value.starts_with(['=', '>'])
    {
        return value.trim_start();
    }
    rest
}

// Return the value and the opening delimiter width. Keep escapes in the span.
// For an unterminated quote, mask through end of line.
fn value_at(rest: &str, flat: bool, masking: bool, escaped_key: bool, format: Syntax) -> Option<(&str, usize)> {
    let width = if escaped_key && rest.starts_with(r#"\""#) {
        2 // JSON inside another string
    } else if matches!(format, Syntax::Toml | Syntax::Source | Syntax::Unknown)
        && (rest.starts_with("\"\"\"") || rest.starts_with("'''"))
    {
        3
    } else {
        usize::from(rest.starts_with(['\'', '"', '\x60']))
    };
    if width > 0 {
        let quote = rest.as_bytes()[width - 1];
        let body = &rest[width..];
        let mut slashes = 0usize;
        let mut doubled = false;
        for (i, b) in body.bytes().enumerate() {
            if i.is_multiple_of(16 * 1024) && crate::cli::check_stop().is_err() {
                return None;
            }
            if b == b'\\' && !(quote == b'\'' && literal_single_quotes(format)) {
                slashes += 1;
                continue;
            }
            if width == 2 {
                if b == quote && slashes % 4 == 1 {
                    return Some((&body[..i - 1], width));
                }
            } else if b == quote && slashes.is_multiple_of(2) && !doubled {
                if width == 3 {
                    if body[i..].starts_with(&rest[..3]) {
                        let extra = body[i + 3..].bytes().take(2).take_while(|&b| b == quote).count();
                        return Some((&body[..i + extra], width));
                    }
                } else if b == b'\'' && body.as_bytes().get(i + 1) == Some(&b) {
                    doubled = true;
                    continue;
                } else {
                    return Some((&body[..i], width));
                }
            }
            doubled = false;
            slashes = 0;
        }
        return Some((body, width));
    }
    // Punctuation and spaces are data in unquoted .env, INI and properties
    // values. With no path the console must also cover the ambiguous suffix.
    if masking {
        return Some((rest.trim_end().trim_end_matches(['\'', '"', '`']), 0));
    }
    if format == Syntax::Shell {
        // A shell assignment can prefix a command. Keep punctuation and escaped
        // spaces in the word, but do not count the following command as a secret.
        let boundary = |c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '<' | '>' | ')');
        // A command substitution alone has no literal password. Stop at
        // nested openers too, so unclosed substitutions cannot rescan the line.
        if let Some(command) = rest.strip_prefix("$(")
            && let Some(suffix) = command.find(['(', ')']).and_then(|i| command[i..].strip_prefix(')'))
            && (suffix.is_empty() || suffix.starts_with(boundary))
        {
            return Some(("", 0));
        }
        let tail = after_templates(rest);
        let mut escaped = false;
        for (i, c) in tail.char_indices() {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if boundary(c) {
                return Some((&rest[..rest.len() - tail.len() + i], 0));
            }
        }
        return Some((rest, 0));
    }
    if flat {
        return Some((rest.trim_end(), 0));
    }
    let tail = after_templates(rest);
    let end = rest.len() - tail.len()
        + tail
            .find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ')' | ']' | '}'))
            .unwrap_or(tail.len());
    let unquoted = &rest[..end];
    let value = unquoted.strip_suffix("\\\"").unwrap_or(unquoted);
    Some((value.trim_end_matches(['\'', '"', '\x60']), 0))
}

pub(super) fn visit(
    line: &str,
    format: Syntax,
    own: &OwnRules,
    mode: ScanMode,
    hit: &mut impl FnMut(&str, (usize, usize)) -> bool,
) -> bool {
    let masking = mode == ScanMode::Mask;
    let has_operator = line.contains(['=', ':']);
    if !has_operator && !masking && format != Syntax::Properties {
        return true;
    }
    let config = !matches!(format, Syntax::Source | Syntax::Unknown);
    let flat = matches!(format, Syntax::Env | Syntax::Shell | Syntax::Ini | Syntax::Properties);
    let Some(line) = before_comment(line, if masking { Syntax::Unknown } else { format }) else {
        return false;
    };
    let interpolation = !config && !masking && line.contains("format!(");
    // Don't skip an outer string that can contain a serialized object.
    let embedded = !masking && line.contains(r#"\""#);
    let property = (format == Syntax::Properties || masking)
        .then(|| property(line, masking))
        .flatten();
    let mut budget = super::SPAN_LIMIT;
    // Only the first-hit scan needs to wait for a higher-priority custom
    // name. Full scans and masking emit every span in source order.
    let defer_builtin = mode == ScanMode::First && own.has_names;
    let mut pending = None;
    let label_for = |key: &str| {
        own.name(key)
            .map(|name| (name, true))
            .or_else(|| category(key).map(|label| (label, false)))
    };
    if let Some((key, value)) = property
        && let Some((label, custom)) = label_for(key)
    {
        if masking {
            return hit(label, (0, line.len()));
        }
        if !placeholder(value) && (custom || !public_stripe_key(value)) {
            let span = (line.len() - value.len(), line.len());
            if !custom && defer_builtin {
                pending = Some((label, span));
            } else if !hit(label, span) {
                return false;
            }
        }
    }
    if has_operator {
        let mut next = 0;
        for caps in ASSIGNMENT.captures_iter(line) {
            if crate::cli::check_stop().is_err() || masking && budget == 0 {
                return false;
            }
            budget = budget.saturating_sub(1);
            let name = caps.get(1).expect("name");
            if name.start() < next || line[..name.start()].ends_with("://") {
                continue;
            }
            next = name.end();
            // A word at the end of a string in a conditional isn't a quoted key.
            if let Some(quote @ ('\'' | '"')) = line[name.end()..].chars().next()
                && !line[..name.start()].ends_with(quote)
            {
                continue;
            }
            let operator = caps.get(2).expect("operator");
            let end = operator.end() - usize::from((flat || masking) && operator.as_str() == "=>");
            let mut rest = &line[end..];
            if format != Syntax::Shell || masking || operator.as_str() != "=" {
                rest = rest.trim_start();
            }
            if !masking && !config && rest.starts_with(['=', '>', '#']) {
                continue;
            }

            let label = label_for(name.as_str());
            // A container's first field may follow its opening brace on the same line.
            // In logs, even a non-secret quoted value can contain a password assignment.
            if label.is_none() && (masking || embedded || !rest.starts_with(['\'', '"', '\x60'])) {
                continue;
            }
            if !flat && !masking && rest.starts_with(['{', '[']) && !rest.starts_with("{{") {
                continue;
            }
            if !config && !masking && &caps[2] == ":" {
                rest = after_type(rest);
            }
            let escaped_key = line[name.end()..].starts_with(r#"\""#);
            let Some((value, width)) = value_at(rest, flat, masking, escaped_key, format) else {
                return false;
            };
            let quoted = width != 0;
            let start = line.len() - rest.len() + width;
            next = start + value.len();
            let Some((label, custom)) = label else {
                continue;
            };
            if value.is_empty() {
                continue;
            }
            if interpolation
                && quoted
                && value
                    .strip_prefix('{')
                    .and_then(|v| v.strip_suffix('}'))
                    .is_some_and(variable)
            {
                continue;
            }
            // A quoted member of a literal union type in TypeScript.
            if !masking
                && !config
                && quoted
                && &caps[2] == ":"
                && line[next..].get(width..).is_some_and(|tail| {
                    let tail = tail.trim_start();
                    tail.starts_with('|') && !tail.starts_with("||")
                })
            {
                continue;
            }
            if !masking {
                if placeholder(value) || !custom && public_stripe_key(value) {
                    continue;
                }
                if !quoted && !config {
                    if code_reference(value) || format == Syntax::Source && variable(value) {
                        continue;
                    }
                    if !custom && (value.len() < 8 || value.len() < 20 && !value.bytes().any(|b| b.is_ascii_digit())) {
                        continue;
                    }
                }
            }
            if !custom && defer_builtin {
                pending.get_or_insert((label, (start, next)));
            } else if !hit(label, (start, next)) {
                return false;
            }
        }
    }
    pending.is_none_or(|(label, span)| hit(label, span))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(path: &str, line: &str, masking: bool) -> Vec<(String, String)> {
        let mut hits = Vec::new();
        assert!(visit(
            line,
            syntax(Some(path)),
            &OwnRules::default(),
            if masking { ScanMode::Mask } else { ScanMode::All },
            &mut |kind, (start, end)| {
                hits.push((kind.to_owned(), line[start..end].to_owned()));
                true
            }
        ));
        hits
    }

    #[test]
    fn config_literals_and_code_references() {
        let mut misses = Vec::new();
        for (path, name, kind, value) in [
            (".env", "DB_PASSWORD", "Password", "hunter2"),
            ("a/.env.local", "DB_PASSWORD", "Password", "BlueRiverSunset"),
            ("deploy.env", "DB_PASSWORD", "Password", "Sunshine.2026"),
            ("settings.ini", "passwd", "Password", "'a short phrase'"),
            ("deploy.yaml", "api-key", "API key", "abc"),
            ("app.json", "clientSecret", "Secret", "\"sample\""),
            ("deploy.yml", "access-key", "API key", "'100%#good'"),
            ("app.properties", "pwd", "Password", "$ample.23"),
            ("app.toml", "apiKey", "API key", "'yournewsecret'"),
            (".npmrc", "//registry.npmjs.org/:_authToken", "Token", "abcd"),
            (".pypirc", "password", "Password", "%demo"),
            ("app.rs", "let TOKEN: &str", "Token", "\"hello\""),
            ("src/config.ts", "const API_KEY_V7: string", "API key", "'short'"),
            ("unknown", "TOKEN", "Token", "'short'"),
        ] {
            let line = format!("{name} = {value}");
            let hits = found(path, &line, false);
            if hits != [(kind.to_owned(), value.trim_matches(['\'', '"']).to_owned())] {
                misses.push((path, name));
            }
        }
        let mut false_positives = Vec::new();
        assert!(found("app.rs", r##"let line = format!(r#"TOKEN = "{variable}""#);"##, false).is_empty());
        assert_eq!(
            found(".env", concat!("TOKEN", "='{variable}'"), false),
            [("Token".into(), "{variable}".into())]
        );
        for line in [
            "max_tokens = 12345678",
            "token = authenticationResult",
            "token = authenticationResult2",
            "API_KEY = process.env.API_TOKEN",
            "password: String",
            "PWD=os.getenv('TEST')",
            "secrets: Vec<oxbow_core::SecretFinding>",
            "pub secrets: Option<Box<Vec<crate::secrets::SecretFinding>>>",
            "tokenFirst={model.signIn.tokenFirst}",
            r#"tokenFirst: model.account?.method === "token""#,
            "token = getToken()",
            "const token = ++this.#historyRequest;",
            r#"token: "accent-text" | "green";"#,
            r#"body: [n === 1 ? "it is a real secret" : "they are real secrets"]"#,
            r#"echo \"password=$OXBOW_GITLAB_TOKEN\";"#,
            "const token = foo.bar",
            "token = options?.token",
            "token == 'literal'",
        ] {
            if !found("app.ts", line, false).is_empty() {
                false_positives.push(line);
            }
        }
        for reference in [
            "",
            "***",
            "<token>",
            "${TOKEN}",
            "{{ secrets.TOKEN }}",
            "$TOKEN",
            "your_token_here",
            "%TOKEN%",
        ] {
            let line = format!("DB_PASSWORD={reference}");
            if !found(".env", &line, false).is_empty() {
                false_positives.push(reference);
            }
        }
        assert!(
            misses.is_empty() && false_positives.is_empty(),
            "misses={misses:?}, unwanted={false_positives:?}"
        );
    }

    #[test]
    fn config_literals_mask_whole_quoted_values_and_neighbors() {
        let json = concat!(
            r#"{"clientSecret"#,
            r#"":"a\"b#c","password"#,
            r#"":"one two","api-key"#,
            r#"":"%abc"}"#
        );
        let expected = [
            ("Secret".into(), r#"a\"b#c"#.into()),
            ("Password".into(), "one two".into()),
            ("API key".into(), "%abc".into()),
        ];
        assert_eq!(found("app.json", json, false), expected);
        assert_eq!(found("", json, true), expected);
        assert_eq!(
            found("", concat!("export DB_PASSWORD", "=hunter2 # ignored"), true),
            [("Password".into(), "hunter2 # ignored".into())]
        );
        assert_eq!(
            found("", concat!("pwd", "='a long phrase'"), true),
            [("Password".into(), "a long phrase".into())]
        );
    }

    #[test]
    fn config_literals_keep_punctuation_and_only_stop_at_real_comments() {
        for value in [
            "Blue34,River43",
            ",River43",
            "=Blue34",
            ">Blue34",
            "[Blue55]",
            "{one; two}",
            "Blue34)tail",
        ] {
            let line = format!("DB_PASSWORD={value}");
            for path in ["demo.env", ".env.local", "demo.ini", "demo.properties"] {
                assert_eq!(found(path, &line, false), [("Password".into(), value.into())], "{path}");
            }
            assert_eq!(found("", &line, true), [("Password".into(), value.into())]);
        }
        for (path, line) in [
            ("app.json", concat!(r##"{"items":["#"],"password"##, r##"":"Blue34"}"##)),
            (
                "app.yml",
                concat!(
                    r##"{items: ["#"], password"##,
                    r##": "Blue34"} # password"##,
                    r##": "other""##
                ),
            ),
            (
                "app.toml",
                concat!(
                    r##"item = { items = ["a\"#"], password"##,
                    r##" = "Blue34" } # password"##,
                    r##"="other""##
                ),
            ),
            (
                "app.ini",
                concat!(
                    r##"items = ["#;"] password"##,
                    r##" = "Blue34" ; password"##,
                    r##" = "other""##
                ),
            ),
        ] {
            assert_eq!(
                found(path, line, false),
                [("Password".into(), "Blue34".into())],
                "{path}"
            );
        }
        assert!(found("app.properties", "! password=Blue34", false).is_empty());
        assert!(found("app.yml", "password: [one, two]", false).is_empty());
    }

    #[test]
    fn config_literals_in_containers_and_comments() {
        let plain = concat!(r#"{"settings":{"credentials":[{"clientSecret"#, r#"":"demo"}]}}"#);
        assert_eq!(found("app.json", plain, false), [("Secret".into(), "demo".into())]);
        assert_eq!(
            found("config.yml", concat!("password", ": 'one''two#three'"), false),
            [("Password".into(), "one''two#three".into())]
        );
        assert!(found("config.ini", "; password=sample", false).is_empty());
        assert!(found("config.ini", "mode=local ; password=exampleV2", false).is_empty());
        assert!(found(".env", "A=1 # DB_PASSWORD=sample", false).is_empty());
        assert!(found(".npmrc", "//registry.npmjs.org/:_authToken=${NPM_TOKEN}", false).is_empty());
        assert!(found("config.yml", "password: ${DB_PASSWORD}", false).is_empty());
        assert!(found("src/a.ts", "const password = options.tier2 ?? 'default'", false).is_empty());
        assert_eq!(
            found("", concat!("log: DB_PASSWORD", "=hunter2"), true),
            [("Password".into(), "hunter2".into())]
        );
        assert_eq!(
            found("", concat!("log='DB_PASSWORD", "=hunter2'"), true),
            [("Password".into(), "hunter2".into())]
        );
    }

    #[test]
    fn shell_assignments_end_before_commands() {
        for path in ["deploy.sh", "deploy.bash", "deploy.zsh", ".envrc"] {
            for line in [
                "DB_PASSWORD=$DB_PASSWORD ./deploy",
                "export API_TOKEN=${TOKEN}; run",
                "DB_PASSWORD= ./deploy",
                "DB_PASSWORD=$(cat /run/db-pass)",
            ] {
                assert!(found(path, line, false).is_empty(), "{path}: {line}");
            }
            for value in ["a,b.c", r"one\ two", "${PASS:-one two}"] {
                let line = format!("DB_PASSWORD={value} ./deploy");
                assert_eq!(found(path, &line, false), [("Password".into(), value.into())]);
            }
        }
    }

    #[test]
    fn hashes_quotes_and_shell_alternates() {
        for ext in [".env", ".ENV.local", ".envrc", ".sh", ".bash", ".zsh"] {
            for value in ["#secret123", "a#b", "${VAR:+real_secret}", "${VAR+real_secret}"] {
                let line = format!("DB_PASSWORD={value} # comment");
                assert_eq!(
                    found(ext, &line, false),
                    [("Password".into(), value.into())],
                    "{ext}: {line}"
                );
            }
            assert!(found(ext, "DB_PASSWORD= # comment", false).is_empty());
        }
        for ext in ["app.toml", "app.yaml"] {
            let line = format!(r#"{{ p = 'C:\', {} = "abc #123" }} # comment"#, "password");
            assert_eq!(found(ext, &line, false), [("Password".into(), "abc #123".into())]);
        }
        let line = format!(r##"{} = """a " # b"""#comment"##, "password");
        assert_eq!(
            found("app.toml", &line, false),
            [("Password".into(), r#"a " # b"#.into())]
        );
        assert!(found("properties", "password secret123", false).is_empty());
        for ext in ["cjs", "mts", "cts", "vue", "scala"] {
            assert!(found(&format!("app.{ext}"), "password = variable123;", false).is_empty());
        }
        for ext in ["tf", "tfvars"] {
            assert_eq!(found(&format!("app.{ext}"), "password = short", false).len(), 1);
        }
    }

    #[test]
    fn comment_boundaries_respect_yaml_escapes_and_toml_closing_quotes() {
        let key = "password";
        let note = "'''hello'";
        for (path, comment) in [
            ("app.yaml", ": fake"),
            ("app.ini", "=fake"),
            (".env", "=fake"),
            ("app.tf", "=fake"),
        ] {
            let line = format!("note: {note} # {key}{comment}");
            assert_eq!(
                before_comment(&line, syntax(Some(path))),
                line.split_once('#').map(|(before, _)| before)
            );
            assert!(found(path, &line, false).is_empty(), "{line}");
        }
        let line = format!("note: {note}, {key}: real # {key}: fake");
        assert_eq!(found("app.yaml", &line, false), [("Password".into(), "real".into())]);
        for q in ["'", "\""] {
            for n in 4..=5 {
                let value = format!("{}abc{}", q.repeat(3), q.repeat(n));
                let line = format!("{key} = {value} # {key} = 'fake'");
                assert_eq!(
                    before_comment(&line, Syntax::Toml),
                    line.split_once('#').map(|(before, _)| before)
                );
                assert_eq!(
                    found("app.toml", &line, false),
                    [("Password".into(), format!("abc{}", q.repeat(n - 3)))]
                );
            }
        }
    }

    #[test]
    fn all_assignments_include_every_heuristic_with_custom_names() {
        let own = OwnRules::from(vec![OwnRule::Name {
            name: Regex::new("^device$").unwrap(),
            label: "Device".into(),
        }]);
        let line = format!(r#"{{"{}":"a","device":"b","{}":"c"}}"#, "password", "token");
        let mut spans = Vec::new();
        assert!(visit(
            &line,
            Syntax::Json,
            &own,
            ScanMode::All,
            &mut |_, (start, end)| {
                spans.push(&line[start..end]);
                true
            }
        ));
        assert_eq!(spans, ["a", "b", "c"]);
    }

    #[test]
    fn custom_names_share_one_pass_with_builtin_assignment_masks() {
        let own = OwnRules::from(
            ["unused", "device"]
                .map(|name| OwnRule::Name {
                    name: Regex::new(&format!("(?i)^{name}$")).unwrap(),
                    label: "Device".into(),
                })
                .to_vec(),
        );
        let line = format!(
            r#"{{{}"x.DEVICE":"serial","{}":"demo"}}"#,
            r#""plain":1,"#.repeat(600),
            "password"
        );
        let mut spans = Vec::new();
        let mut record = |_: &str, (start, end): (usize, usize)| {
            spans.push(&line[start..end]);
            true
        };
        assert!(visit(&line, Syntax::Unknown, &own, ScanMode::Mask, &mut record));
        assert_eq!(spans, ["serial", "demo"]);
    }

    #[test]
    fn config_literals_preserve_custom_name_priority() {
        let own = OwnRule::Name {
            name: Regex::new(r"(?i)^device$").unwrap(),
            label: "By name".into(),
        };
        let mut labels = Vec::new();
        let line = concat!(r#"password"#, r#"="demo", data.device="id""#);
        let done = visit(
            line,
            Syntax::Json,
            &OwnRules::from(vec![own]),
            ScanMode::First,
            &mut |label, _| {
                labels.push(label.to_owned());
                false
            },
        );
        assert!(!done);
        assert_eq!(labels, ["By name"]);
    }

    #[test]
    fn config_literals_keep_exact_spans_in_escaped_and_multiline_string_syntax() {
        let name = "password";
        for (path, line, expected) in [
            (
                "app.toml",
                format!(r#"{name} = """one "quoted" word""""#),
                r#"one "quoted" word"#,
            ),
            (
                "app.toml",
                format!("{name} = '''a 'short' phrase'''"),
                "a 'short' phrase",
            ),
            (
                "nested.json",
                format!(r#"{{"outer":"{{\"{name}\" : \"one \\\"two\\\" three\"}}"}}"#),
                r#"one \\\"two\\\" three"#,
            ),
        ] {
            for masking in [false, true] {
                assert_eq!(found(path, &line, masking), [("Password".into(), expected.into())]);
            }
        }
        let line = format!("+{name} \t several words");
        assert_eq!(found("", &line, true), [("Password".into(), line)]);
    }

    #[test]
    fn config_literals_exclude_only_complete_templates() {
        let key = "TOKEN";
        for reference in ["${FIRST}${SECOND}", "{{ secrets.KEY }}", "${{ env.KEY }}"] {
            for (path, sep) in [(".env", "="), ("app.yaml", ": ")] {
                assert!(found(path, &format!("{key}{sep}{reference}"), false).is_empty());
                let mixed = format!("{reference}FakeSuffix23");
                assert_eq!(
                    found(path, &format!("{key}{sep}{mixed}"), false),
                    [("Token".into(), mixed)]
                );
            }
        }
    }

    #[test]
    fn incomplete_templates_stop_at_the_next_opener() {
        let line = concat!("TOKEN", "=${X ").repeat(100_000);
        assert!(found("a.ts", &line, false).is_empty());
    }

    #[test]
    fn config_literals_bounded_and_stoppable() {
        let line = concat!("DB_PASSWORD", "='synthetic1' ").repeat(super::super::SPAN_LIMIT + 1);
        let mut count = 0;
        assert!(!visit(
            &line,
            Syntax::Unknown,
            &OwnRules::default(),
            ScanMode::Mask,
            &mut |_, _| {
                count += 1;
                true
            }
        ));
        assert_eq!(count, super::super::SPAN_LIMIT);

        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut visited = 0;
        let done = crate::cli::stoppable(&cancel, || {
            visit(
                &line,
                Syntax::Unknown,
                &OwnRules::default(),
                ScanMode::All,
                &mut |_, _| {
                    visited += 1;
                    cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                    true
                },
            )
        });
        assert!(!done);
        assert_eq!(visited, 1);
    }
}
