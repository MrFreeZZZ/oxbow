//! Credentials embedded in protocol syntax. Only byte offsets leave this module.
use crate::cli::check_stop;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use regex::Regex;
use std::sync::LazyLock;

static AUTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:proxy-)?authorization(?:\\?["'`])?[ \t]*[:=][ \t]*(?:\\?["'`])?[ \t]*(bearer|basic)[ \t]+(?:\\?["'`])?([^\s"'`,;})\]]+)"#)
        .expect("authorization header")
});
// Keep a braced substitution together so literal shell defaults are still checked.
static AUTHORITY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b[a-zA-Z][a-zA-Z0-9+.-]*://(?:\$\{[^\s/?#"<>@}]*\}|[^\s/?#"<>\]}@])+@"#).expect("URL authority")
});
// Diagnostics also hide ambiguous or malformed URLs (e.g. unescaped punctuation).
static MASK_AUTHORITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s/?#"<>]+@"#).expect("URL authority"));
static VARIABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:\$[A-Z_][A-Z_0-9]*|%[A-Z_][A-Z_0-9]*%|<[^<>]+>|your_token_here|placeholder|changeme|example|\*+|•+)$",
    )
    .expect("placeholder")
});
static DSN_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:server|host|port|database|data source|initial catalog|user(?:[ _]?id)?|uid|driver|dbname|sslmode|dsn)\s*=").expect("connection property")
});
static PASSWORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:password|pwd)\s*=\s*").expect("connection password"));
static JWT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+").expect("JWT segments"));

fn literal(text: &str) -> bool {
    !super::assignments::templates_only(text) && !VARIABLE.is_match(text)
}

// A web address with a port can precede an email in a list. Require a
// complete email here: a path, query or port after the host belongs to a URL.
static SEPARATE_ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^https?://(?:[a-z0-9.-]+\.[a-z0-9-]+|localhost):[0-9]{1,5}'?[,;]'?",
        r#"[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z0-9-]+(?:$|[\s'",;)\]}<>])"#
    ))
    .expect("web address followed by email")
});

// Decode complete four-character groups. Keep only the presence of the
// colon separating user and password, even on a very long header.
fn basic(token: &str) -> bool {
    let mut colon = false;
    let mut chunks = token.as_bytes().chunks(4096).peekable();
    while let Some(chunk) = chunks.next() {
        if check_stop().is_err() || chunks.peek().is_some() && chunk.contains(&b'=') {
            return false;
        }
        let decoder = if chunk.ends_with(b"=") {
            STANDARD
        } else {
            STANDARD_NO_PAD
        };
        let Ok(bytes) = decoder.decode(chunk) else {
            return false;
        };
        colon |= bytes.contains(&b':');
    }
    colon
}

// Recognize the structure only. Never check a signature or expose decoded data.
fn jwt(token: &str, masking: bool) -> bool {
    const HEADER: usize = 8 * 1024;
    const PAYLOAD: usize = 64 * 1024;
    let Some((head, rest)) = token.split_once('.') else {
        return false;
    };
    let Some((body, signature)) = rest.split_once('.') else {
        return false;
    };
    if head.len() > (HEADER * 4).div_ceil(3) || body.len() > (PAYLOAD * 4).div_ceil(3) {
        return masking;
    }
    // A JSON object with a nonempty string "alg" needs at least 11 bytes.
    // The first byte is a brace, space, tab, LF or CR.
    if head.len() < 15
        || body.len() < 3
        || !matches!(head.as_bytes(), [b'e', b'w'..=b'z', ..] | [b'I' | b'C' | b'D', ..])
    {
        return false;
    }
    let json = |encoded: &str| {
        let bytes = URL_SAFE_NO_PAD.decode(encoded).ok()?;
        serde_json::from_slice::<serde_json::Value>(&bytes).ok()
    };
    // JWT already enforces the alphabet and nonempty segments. Only the
    // last group of the signature can have invalid padding bits.
    let tail = signature.len() / 4 * 4;
    URL_SAFE_NO_PAD.decode_slice(&signature[tail..], &mut [0; 3]).is_ok()
        && json(head)
            .and_then(|obj| obj.get("alg")?.as_str().map(|alg| !alg.trim().is_empty()))
            .unwrap_or(false)
        && json(body).is_some_and(|obj| obj.is_object())
}

// DSN values may contain semicolons and escaped or doubled quotes. With
// a missing closing quote hide the rest of the line in diagnostics.
fn dsn_value(text: &str, semicolons: bool) -> (usize, usize) {
    if let Some(rest) = text.strip_prefix(r#"\""#) {
        return (2, rest.find(r#"\""#).map_or(text.len(), |i| i + 2));
    }
    let mut next = 0;
    let mut stopped = |i| {
        if i < next {
            return false;
        }
        next = i + 16 * 1024;
        check_stop().is_err()
    };
    let bytes = text.as_bytes();
    let end = match bytes.first() {
        Some(b'{') => b'}',
        Some(b @ (b'\'' | b'"')) => *b,
        _ => {
            let mut escaped = false;
            for (i, c) in text.char_indices() {
                if stopped(i) {
                    return (0, 0);
                }
                if escaped {
                    escaped = false;
                    continue;
                }
                if c == '\\' {
                    escaped = true;
                    continue;
                }
                if matches!(c, ';' | '"' | '\'') || !semicolons && c.is_whitespace() {
                    return (0, text[..i].trim_end().len());
                }
            }
            return (0, text.trim_end().len());
        }
    };
    let mut i = 1;
    while i < bytes.len() {
        if stopped(i) {
            return (0, 0);
        }
        if bytes[i] == end {
            if bytes.get(i + 1) != Some(&end) {
                return (1, i);
            }
            i += 2;
        } else if bytes[i] == b'\\' {
            i += 2;
        } else {
            i += 1;
        }
    }
    (1, text.len())
}

pub(super) fn visit(line: &str, masking: bool, hit: &mut impl FnMut(&'static str, (usize, usize)) -> bool) -> bool {
    if check_stop().is_err() {
        return false;
    }
    // Count rejected protocol candidates too. The caller budgets all accepted spans.
    let mut candidates = 0;
    let mut proceed = || {
        candidates += 1;
        (!masking || candidates <= super::SPAN_LIMIT) && check_stop().is_ok()
    };
    if line.len() >= 20 && line.contains([':', '=']) {
        // Treat escaped LF and CRLF as real header boundaries. Otherwise
        // the end of one value can consume the start of the next header.
        let mut offset = 0;
        for part in line.split(r"\n") {
            let header = part.strip_suffix(r"\r").unwrap_or(part);
            if check_stop().is_err() {
                return false;
            }
            for caps in AUTH.captures_iter(header) {
                if !proceed() {
                    return false;
                }
                let value = caps.get(2).unwrap();
                let text = if header[value.end()..].starts_with(['"', '\'', '`']) {
                    value.as_str().strip_suffix('\\').unwrap_or(value.as_str())
                } else {
                    value.as_str()
                };
                let bearer = caps[1].eq_ignore_ascii_case("bearer");
                let kind = if bearer { "Bearer token" } else { "Basic credentials" };
                let valid = || {
                    if bearer {
                        let body = text.trim_end_matches('=');
                        !body.is_empty()
                            && body
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"-._~+/".contains(&b))
                    } else {
                        basic(text)
                    }
                };
                if !text.is_empty()
                    && (masking || literal(text) && valid())
                    && !hit(kind, (offset + value.start(), offset + value.start() + text.len()))
                {
                    return false;
                }
            }
            offset += part.len() + 2;
        }
    }
    if line.contains("://") {
        let authority = if masking { &MASK_AUTHORITY } else { &AUTHORITY };
        for m in authority.find_iter(line) {
            if !proceed() {
                return false;
            }
            let authority = m.as_str().split_once("://").unwrap().1;
            let credentials = &authority[..authority.len() - 1];
            let has_host = line[m.end()..].starts_with(|c: char| !c.is_whitespace() && !"/?#\"'<>,".contains(c));
            let Some((_, password)) = credentials.split_once(':') else {
                continue;
            };
            let end = m.end() - 1;
            if !password.is_empty()
                && (masking || has_host && literal(password) && !SEPARATE_ADDRESS.is_match(&line[m.start()..]))
                && !hit("Password in URL", (end - password.len(), end))
            {
                return false;
            }
        }
    }
    if line.contains('=') && DSN_FIELD.is_match(line) {
        let semicolons = line.contains(';');
        let mut next = 0;
        for m in PASSWORD.find_iter(line) {
            if !proceed() {
                return false;
            }
            if m.start() < next {
                continue;
            }
            let rest = &line[m.end()..];
            if rest.starts_with("{{") {
                continue;
            }
            let (left, right) = dsn_value(rest, semicolons);
            next = m.end() + right;
            if left < right
                && (masking || literal(&rest[left..right]))
                && !hit("Password in DSN", (m.end() + left, next))
            {
                return false;
            }
        }
    }
    if line.contains('.') {
        for m in JWT.find_iter(line) {
            if !proceed() {
                return false;
            }
            if line[..m.start()].ends_with('.')
                || line[m.end()..]
                    .strip_prefix('.')
                    .is_some_and(|tail| tail.starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
            {
                continue;
            }
            if jwt(m.as_str(), masking) && !hit("JWT", (m.start(), m.end())) {
                return false;
            }
        }
    }
    check_stop().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hits(line: &str, masking: bool) -> Vec<(&'static str, &str)> {
        let mut found = Vec::new();
        assert!(visit(line, masking, &mut |kind, (start, end)| {
            found.push((kind, &line[start..end]));
            true
        }));
        found
    }

    #[test]
    fn escaped_header_boundaries_do_not_swallow_neighbors() {
        let header = "Authorization";
        let line = format!(r"GET / HTTP/1.1\r\n{header}: Bearer FakeHeader984\r\n{header}: Basic dTpw\r\n");
        for masking in [false, true] {
            assert_eq!(
                hits(&line, masking),
                [("Bearer token", "FakeHeader984"), ("Basic credentials", "dTpw")]
            );
        }
    }

    #[test]
    fn template_headers_distinguish_literals_from_interpolation() {
        for (scheme, value, kind) in [
            ("Bearer", "Demo34", "Bearer token"),
            ("Basic", "dTpw", "Basic credentials"),
        ] {
            let line = format!("{{authorization: `{scheme} {value}`}}");
            for masking in [false, true] {
                assert_eq!(hits(&line, masking), [(kind, value)]);
            }
        }
        assert!(hits("{authorization: `Bearer ${accessToken}`}", false).is_empty());
    }

    #[test]
    fn authorization_headers_and_connection_strings() {
        let basic = STANDARD.encode("demo:phrase:second");
        for prefix in [
            "Proxy-Authorization: Bearer ",
            "curl -H 'AUTHORIZATION: bearer ",
            r#"{"Authorization" : "Bearer "#,
            "authorization = 'BEARER ",
            "'authorization': Bearer\t",
        ] {
            let input = format!("тест {prefix}aB+z/~=, timeout=1");
            assert_eq!(hits(&input, false), [("Bearer token", "aB+z/~=")]);
        }
        let second = "Q2";
        let headers =
            format!(r#"curl -H "Authorization: Basic {basic}" -H 'Proxy-Authorization: bearer {second}' --other"#);
        assert_eq!(
            hits(&headers, false),
            [("Basic credentials", basic.as_str()), ("Bearer token", "Q2")]
        );
        let invalid = STANDARD.encode("no delimiter");
        for value in [
            "Bearer",
            "Basic",
            "Basic ???",
            &format!("Basic {invalid}"),
            "Bearer $TOKEN",
            "Bearer <access_token>",
            "Bearer {{ key }}",
            "Bearer %AUTH%",
            concat!("Bearer $", "{{ env.TOKEN }}"),
        ] {
            assert!(hits(&format!("Authorization: {value}"), false).is_empty(), "{value}");
        }
        for scheme in [
            "redis",
            "rediss",
            "postgres",
            "postgresql",
            "mysql",
            "mongodb",
            "mongodb+srv",
            "https",
            "http",
            "ssh",
        ] {
            let urls = format!("{scheme}://:p:a%40s@[::1]:6379/x {scheme}://me:z@localhost?q=1");
            assert_eq!(
                hits(&urls, false),
                [("Password in URL", "p:a%40s"), ("Password in URL", "z")],
                "{scheme}"
            );
        }
        for address in [
            "git@host",
            "git:@host",
            "me:$PASSWORD@host",
            "host:80/user:a@foo",
            "host:80?a=me:p@foo",
            "host:80#me:pass@foo",
        ] {
            assert!(hits(&format!("https://{address}"), false).is_empty(), "{address}");
        }
        let dsn = concat!(
            r#"Server=db; Pwd"#,
            r#" = 'two; words';Password"#,
            r#"="more ""words""";Other=field"#
        );
        assert_eq!(
            hits(dsn, false),
            [
                ("Password in DSN", "two; words"),
                ("Password in DSN", r#"more ""words"""#)
            ]
        );
        assert_eq!(
            hits(concat!("host=db password", "=hi user=demo"), false),
            [("Password in DSN", "hi")]
        );
        assert!(hits("Server=db;Pwd=$PASSWORD;User=user", false).is_empty());
    }

    #[test]
    fn authorization_headers_adjacent_literals() {
        let escaped = concat!(r#"{\"Authorization\": \"Bearer "#, r#"alpha\"}"#);
        assert_eq!(hits(escaped, false), [("Bearer token", "alpha")]);
        let line = concat!("redis", "://:x@db,rediss", "://:z@db");
        assert_eq!(hits(line, false), [("Password in URL", "x"), ("Password in URL", "z")]);
        for (dsn, expected) in [
            (concat!("Server=db;Password", "=two words;User ID=user"), "two words"),
            (
                concat!("Driver=xx;Pwd", "={more }}punct;uation}"),
                "more }}punct;uation",
            ),
            (
                concat!(r#"{"url":"User ID=me;Pwd"#, r#"=\"space here\";Host=db"}"#),
                "space here",
            ),
            (concat!("host=db password", "=two\\ words user=demo"), "two\\ words"),
        ] {
            assert_eq!(hits(dsn, false), [("Password in DSN", expected)]);
            assert_eq!(hits(dsn, true), [("Password in DSN", expected)]);
        }
        let url = concat!("postgres", "://me:%40k@db");
        assert_eq!(hits(url, false), [("Password in URL", "%40k")]);
        let basic = STANDARD.encode(format!("{}:a", "x".repeat(4096)));
        assert_eq!(
            hits(&format!("Authorization: Basic {basic}"), false),
            [("Basic credentials", basic.as_str())]
        );
        assert!(hits(&format!("Authorization: Basic {basic}!"), false).is_empty());
        assert!(hits("authorization: bearer ===", false).is_empty());
    }

    #[test]
    fn escaped_header_boundaries_and_separate_addresses() {
        let auth = format!("Authorization: Bearer {}", "realToken123");
        let basic = STANDARD.encode("demo:test");
        for suffix in [r"\nHost: api.example.com", r"\r\nHost: api.example.com", "}", "]", ")"] {
            assert_eq!(
                hits(&format!("{{{auth}{suffix}"), false),
                [("Bearer token", "realToken123")]
            );
            assert_eq!(
                hits(&format!("Authorization: Basic {basic}{suffix}"), false),
                [("Basic credentials", basic.as_str())]
            );
        }
        let both = format!(r"{auth}\nAuthorization: Basic {basic}");
        assert_eq!(
            hits(&both, true),
            [("Bearer token", "realToken123"), ("Basic credentials", basic.as_str())]
        );
        for line in [
            "https://a.com:8080,user@example.com",
            "['https://a.com:8080','user@example.com']",
            "https://u:$PASS@host1,admin@host2",
        ] {
            assert!(hits(line, false).is_empty());
        }
    }

    #[test]
    fn url_passwords_can_contain_sub_delimiters() {
        for password in ["Blue,423", "pa;ss", "ab)cd", "we're", "123,456"] {
            for (scheme, user, host) in [
                ("postgres", "demo", "db.invalid/x"),
                ("postgres", "alice.smith", "db.invalid"),
                ("https", "alice.smith", "db.invalid/x"),
                ("https", "alice.smith", "db.invalid:443"),
            ] {
                let line = format!("{scheme}://{user}:{password}@{host}");
                for masking in [false, true] {
                    assert_eq!(hits(&line, masking), [("Password in URL", password)], "{line}");
                }
            }
        }
    }

    #[test]
    fn shell_alternates_in_url_credentials_are_checked_and_masked() {
        let address = |value: &str| format!("{}://u:{value}@host", "https");
        let alternate = "${PASS:+real_secret}";
        let line = address(alternate);
        for masking in [false, true] {
            assert_eq!(hits(&line, masking), [("Password in URL", alternate)]);
        }
        assert!(hits(&address("${PASS}"), false).is_empty());
    }

    #[test]
    fn cancellable_even_when_all_dsn_escapes_have_even_width() {
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        for pair in [r"\\", "''"] {
            let line = format!("'{}'", pair.repeat(24 * 1024));
            assert_eq!(dsn_value(&line, true), (1, line.len() - 1));
            crate::cli::stoppable(&stop, || assert_eq!(dsn_value(&line, true), (0, 0)));
        }
    }

    #[test]
    fn authorization_headers_jwt_and_limits() {
        let jwt = |header: &str, payload: &str| {
            format!(
                "{}.{}.{}",
                URL_SAFE_NO_PAD.encode(header),
                URL_SAFE_NO_PAD.encode(payload),
                URL_SAFE_NO_PAD.encode("synthetic")
            )
        };
        let header = r#"{"alg":"HS256","typ":"JWT"}"#;
        let token = jwt(header, "{}");
        for prefix in ["", " ", "\t", "\n", "\r"] {
            let minimal = jwt(&format!(r#"{prefix}{{"alg":"x"}}"#), "{}");
            assert_eq!(hits(&minimal, false), [("JWT", minimal.as_str())]);
        }
        assert_eq!(hits(&format!("before: {token}."), false), [("JWT", token.as_str())]);
        for invalid in [
            jwt("{}", "{}"),
            jwt(r#"{"alg":123}"#, "{}"),
            jwt(header, "[]"),
            format!("{token}.extra"),
            "org.demo.project".into(),
            "1.20.30".into(),
            "aaa.bbb.ccc".into(),
        ] {
            assert!(hits(&invalid, false).is_empty());
        }
        for oversized in [
            jwt(&format!("{header}{}", " ".repeat(8192)), "{}"),
            jwt(header, &format!("{}{{}}", " ".repeat(65536))),
        ] {
            assert!(hits(&oversized, false).is_empty());
            assert_eq!(hits(&oversized, true), [("JWT", oversized.as_str())]);
            assert_eq!(
                hits(&format!("authorization: Bearer {oversized}"), false),
                [("Bearer token", oversized.as_str())]
            );
        }
    }

    #[test]
    fn authorization_headers_stop_immediately() {
        let many = "1.2.3 ".repeat(super::super::SPAN_LIMIT + 1);
        assert!(!visit(&many, true, &mut |_, _| panic!()));
        assert!(visit(&many, false, &mut |_, _| panic!()));
        let mut count = 0;
        let line = concat!("authorization: Bearer ", "qqq authorization: Bearer ", "zzz");
        assert!(!visit(line, false, &mut |_, _| {
            count += 1;
            false
        }));
        assert_eq!(count, 1);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        crate::cli::stoppable(&stop, || assert!(!visit(line, true, &mut |_, _| panic!())));
    }
}
