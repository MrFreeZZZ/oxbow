//! Public formats in decreasing specificity. The first capture, when present,
//! delimits the credential inside its field, cookie or service URL.

use super::assignments::Syntax;
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::{Regex, RegexSet};
use std::sync::LazyLock;

pub(super) struct Format {
    #[cfg(test)]
    pub(super) id: &'static str,
    pub(super) kind: &'static str,
    pattern: Regex,
}

static FORMATS: LazyLock<Vec<Format>> = LazyLock::new(|| {
    let mut formats = Vec::new();
    let mut add = |_id: &'static str, kind, pattern: &str| {
        formats.push(Format {
            #[cfg(test)]
            id: _id,
            kind,
            pattern: Regex::new(pattern).expect("built-in secret format"),
        })
    };
    add(
        "pem",
        "Private key",
        r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----",
    );
    add("aws", "AWS access key", r"(?:AKIA|ASIA)[0-9A-Z]{16}");
    add(
        "github-app",
        "GitHub App token",
        r"ghs_[0-9]+_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+",
    );
    add(
        "github",
        "GitHub token",
        r"gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}",
    );
    add(
        "gitlab-pat",
        "GitLab token",
        r"glpat-(?:[A-Za-z0-9_-]{27,}\.[a-z0-9]{9}|[A-Za-z0-9_-]{20,})",
    );
    add("gitlab-deploy", "GitLab deploy token", r"gldt-[A-Za-z0-9_-]{20}");
    add(
        "gitlab-runner",
        "GitLab runner token",
        r"glrt-(?:t[0-9]_[A-Za-z0-9_-]{27,}\.[a-z0-9]{9}|[A-Za-z0-9_-]{20})",
    );
    add(
        "gitlab",
        "GitLab token",
        r"glcbt-[A-Za-z0-9]{1,5}_[A-Za-z0-9_-]{20}|glptt-[0-9a-f]{40}|gloas-[A-Za-z0-9_-]{64}|gl(?:ffct|ft|soat)-[A-Za-z0-9_-]{20}|glimt-[A-Za-z0-9_-]{25}|glagent-[A-Za-z0-9_-]{50}",
    );
    add(
        "gitlab-session",
        "GitLab session",
        r#"\b_gitlab_session\s*=\s*["']?([^\s;,"']+)"#,
    );
    add("npm", "npm token", r"npm_[A-Za-z0-9]{36}");
    add("pypi", "PyPI token", r"pypi-[A-Za-z0-9_-]{85,}");
    add("google", "Google API key", r"AIza[A-Za-z0-9_-]{35}");
    add("slack", "Slack token", r"xox[abposr]-[A-Za-z0-9-]{10,}");
    add(
        "slack-hook",
        "Slack webhook",
        r"hooks\.slack\.com/services/T[A-Za-z0-9]+/B[A-Za-z0-9]+/[A-Za-z0-9]+",
    );
    add("stripe", "Stripe key", r"[sr]k_(?:live|test)_[0-9A-Za-z]{16,}");
    add("webhook", "Webhook signing secret", r"whsec_[A-Za-z0-9+/]{32,}={0,2}");
    add("anthropic", "Anthropic API key", r"sk-ant-[A-Za-z0-9_-]{32,}");
    add("openai", "OpenAI API key", r"sk-(?:proj|svcacct)-[A-Za-z0-9_-]{32,}");
    add("generic-sk", "API key", r"sk-[A-Za-z0-9_-]{32,}");
    add("digitalocean", "DigitalOcean token", r"do[por]_v1_[0-9a-fA-F]{64}");
    add("shopify", "Shopify token", r"shp(?:at|ca|pa|ss)_[0-9a-fA-F]{32}");
    add("huggingface", "Hugging Face token", r"hf_[A-Za-z]{34}");
    add(
        "discord-url",
        "Discord webhook",
        r"(?i:https?://discord(?:app)?\.com)/api/(?:v[0-9]+/)?webhooks/[0-9]{17,20}/([A-Za-z0-9_-]{32,})",
    );
    add(
        "telegram-url",
        "Telegram bot token",
        r"(?i:https?://api\.telegram\.org)/bot([0-9]{6,12}:[A-Za-z0-9_-]{35})",
    );
    let gl = r"gl(?:dt|rt|rtr|cbt|ptt|oas|jsrt|agent|wt|soat|ft|imt|ffct|hcat)-[A-Za-z0-9_-]{16,}";
    let docker = r"dckr_pat_[A-Za-z0-9_-]{20,}";
    add(
        "gitlab-url",
        "GitLab token",
        &format!(r"(?i:https?://)[^\s/:@]*:({gl})@(?i:gitlab\.com)(?:[/?#\s]|:\d+(?:[/?#\s]|$)|$)"),
    );
    add(
        "docker-url",
        "Docker Hub token",
        &format!(
            r"(?i:https?://)[^\s/:@]*:({docker})@(?i:(?:hub|index|registry-1)\.docker\.io|hub\.docker\.com)(?:[/?#\s]|:\d+(?:[/?#\s]|$)|$)"
        ),
    );
    add(
        "groq-url",
        "Groq API key",
        r#"(?i:https?://api\.groq\.com(?:/[^ \t"']*)?[\s"']+[^\r\n]{0,160}?authorization:\s*bearer\s+)(gsk_[A-Za-z0-9]{32,})"#,
    );
    for (id, kind, name, body) in [
        (
            "gitlab-field",
            "GitLab token",
            "GITLAB_TOKEN|CI_JOB_TOKEN|RUNNER_TOKEN",
            gl,
        ),
        (
            "stripe-field",
            "Stripe webhook secret",
            "STRIPE_WEBHOOK_SECRET|endpointSecret",
            r"whsec_[A-Za-z0-9]{16,}",
        ),
        (
            "telegram-field",
            "Telegram bot token",
            "TELEGRAM_BOT_TOKEN",
            r"[0-9]{6,12}:[A-Za-z0-9_-]{35}",
        ),
        (
            "docker-field",
            "Docker Hub token",
            "DOCKER_TOKEN|DOCKER_PASSWORD",
            docker,
        ),
        (
            "sendgrid-field",
            "SendGrid API key",
            "SENDGRID_API_KEY",
            r"SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}",
        ),
        ("groq-field", "Groq API key", "GROQ_API_KEY", r"gsk_[A-Za-z0-9]{32,}"),
        (
            "gemini-field",
            "Gemini API key",
            "GEMINI_API_KEY|GOOGLE_API_KEY|x-goog-api-key",
            r"AQ\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*",
        ),
        ("xai-field", "xAI API key", "XAI_API_KEY", r#"[^ "'\t\r\n,;&}\]]+"#),
    ] {
        add(id, kind, &format!(r#"\b(?i:{name})["']?\s*[:=]\s*["']?({body})"#));
    }
    formats
});

fn part(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

// A fixed or capped body can match a prefix of a longer token. Reject
// continuations only in that version's alphabet. Unbounded bodies already
// consume their full alphabet greedily.
fn continues(kind: &str, value: &str, b: u8) -> bool {
    match kind {
        "AWS access key" => b.is_ascii_uppercase() || b.is_ascii_digit(),
        "npm token" | "Groq API key" | "Stripe webhook secret" => b.is_ascii_alphanumeric(),
        "DigitalOcean token" | "Shopify token" => b.is_ascii_hexdigit(),
        "Hugging Face token" => b.is_ascii_alphabetic(),
        "Webhook signing secret" => b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='),
        // Only the standalone 40-hex version ends here. A field may
        // contain a longer token using the full URL-safe alphabet.
        "GitLab token" if value.len() == 46 && value.starts_with("glptt-") => {
            b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
        }
        "GitLab token" | "GitLab runner token" if value.contains('.') => b.is_ascii_lowercase() || b.is_ascii_digit(),
        "GitLab token"
        | "GitLab deploy token"
        | "GitLab runner token"
        | "Google API key"
        | "Discord webhook"
        | "Telegram bot token"
        | "Docker Hub token"
        | "SendGrid API key" => part(b),
        _ => false,
    }
}

fn valid(kind: &str, value: &str, tail: &str) -> bool {
    // Don't expand a long optional suffix into hundreds of NFA states.
    let too_long = match kind {
        "GitLab token" | "GitLab runner token" => {
            if let Some((head, _)) = value.split_once('.') {
                head.len() > if kind == "GitLab runner token" { 308 } else { 306 }
            } else {
                !value.starts_with("glpat-") && value.split_once('-').is_some_and(|(_, body)| body.len() > 300)
            }
        }
        "Discord webhook" => value.len() > 128,
        "Stripe webhook secret" => value.len() > 6 + 128,
        "Webhook signing secret" => value.len() > 6 + 88,
        "Docker Hub token" => value.len() > 9 + 64,
        "Groq API key" => value.len() > 4 + 64,
        _ => false,
    };
    if too_long {
        return false;
    }
    if tail.as_bytes().first().is_some_and(|&b| continues(kind, value, b)) {
        return false;
    }
    if kind == "Webhook signing secret" {
        return STANDARD
            .decode(&value[6..])
            .is_ok_and(|bytes| (24..=64).contains(&bytes.len()));
    }
    if kind == "API key"
        && ["sk-ant-", "sk-proj-", "sk-svcacct-"]
            .iter()
            .any(|prefix| value.starts_with(prefix))
    {
        return false;
    }
    if matches!(kind, "GitLab session" | "xAI API key" | "Gemini API key")
        && (value.starts_with(['$', '<', '{', '*'])
            || super::assignments::placeholder(value)
            || value.starts_with("process.env.")
            || value.starts_with("os.getenv("))
    {
        return false;
    }
    !(matches!(
        kind,
        "GitLab token" | "GitLab runner token" | "GitHub App token" | "SendGrid API key" | "Gemini API key"
    ) && tail
        .strip_prefix('.')
        .and_then(|s| s.as_bytes().first())
        .is_some_and(|&b| part(b)))
}

// A combined search eliminates absent providers in one pass. Leave Unicode
// word boundaries to the precise patterns: they can force an expensive NFA
// fallback for every provider on lines containing non-ASCII text.
static SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(FORMATS.iter().map(|rule| rule.pattern.as_str().replace(r"\b", ""))).expect("provider prefilter")
});

#[cfg(test)]
thread_local! {static FILTER:std::cell::Cell<u8>=const{std::cell::Cell::new(2)};}

// All matches of a rule have the same continuation alphabet. Reuse the
// previous boundary when many malformed tokens share one long suffix.
fn mask_end(
    line: &str,
    mut end: usize,
    covered: usize,
    webhook: bool,
    mut stop: impl FnMut() -> bool,
) -> Option<usize> {
    if end <= covered {
        return Some(covered);
    }
    for chunk in line.as_bytes()[end..].chunks(16 * 1024) {
        if stop() {
            return None;
        }
        let n = chunk
            .iter()
            .take_while(|&&b| part(b) || b == b'.' || webhook && matches!(b, b'+' | b'/' | b'='))
            .count();
        end += n;
        if n < chunk.len() {
            break;
        }
    }
    Some(end)
}

pub(super) fn visit(
    line: &str,
    format: Syntax,
    masking: bool,
    hit: &mut impl FnMut(&Format, (usize, usize)) -> bool,
) -> bool {
    #[cfg(test)]
    let mode = FILTER.get();
    #[cfg(not(test))]
    let mode = 2;
    // is_match needs no allocation on clean lines. Only enumerate providers
    // when at least one matched. Tests compare against an unfiltered pass.
    if mode != 0 && !SET.is_match(line) {
        return true;
    }
    let candidates = (mode == 2).then(|| SET.matches(line));
    for (i, rule) in FORMATS.iter().enumerate() {
        if candidates.as_ref().is_some_and(|matches| !matches.matched(i)) {
            continue;
        }
        if line.len() >= 16 * 1024 && crate::cli::check_stop().is_err() {
            return false;
        }
        let mut covered = 0;
        let mut accept = |full: regex::Match<'_>, value: regex::Match<'_>| {
            let before = &line[..full.start()];
            let after = &line[value.end()..];
            let separated = !before.as_bytes().last().is_some_and(|&b| part(b))
                && !(rule.kind == "Slack webhook" && before.ends_with('.'));
            if !masking && rule.kind != "Private key" {
                if !separated || !valid(rule.kind, value.as_str(), after) {
                    return true;
                }
                if rule.kind == "xAI API key"
                    && !line[..value.start()].ends_with(['\'', '"'])
                    && super::assignments::provider_reference(format, value.as_str())
                {
                    return true;
                }
            }
            let end = if masking && rule.kind != "Private key" {
                let webhook = rule.kind == "Webhook signing secret";
                let Some(end) = mask_end(line, value.end(), covered, webhook, || {
                    crate::cli::check_stop().is_err()
                }) else {
                    return false;
                };
                covered = end;
                end
            } else {
                value.end()
            };
            hit(rule, (value.start(), end))
        };
        let done = if rule.pattern.captures_len() == 1 {
            rule.pattern.find_iter(line).all(|m| accept(m, m))
        } else {
            rule.pattern
                .captures_iter(line)
                .all(|caps| accept(caps.get(0).expect("match"), caps.get(1).expect("credential")))
        };
        if !done {
            return false;
        }
    }
    true
}

#[cfg(test)]
#[path = "../../tests/support/secret_samples.rs"]
pub(super) mod secret_samples;

#[cfg(test)]
mod tests {
    use super::secret_samples::{additional, samples};
    use crate::secrets::check_with;

    use super::FILTER;

    #[test]
    fn overlapping_masks_scan_the_suffix_once_and_check_for_stop() {
        let key = format!("AKIA{}", "V".repeat(16));
        let line = format!("{}{}", key.repeat(512), "A".repeat(1024 * 1024));
        let mut chunks = 0;
        let mut covered = 0;
        for i in 1..=512 {
            covered = super::mask_end(&line, i * key.len(), covered, false, || {
                chunks += 1;
                false
            })
            .unwrap();
            assert_eq!(covered, line.len());
        }
        assert_eq!(chunks, line.len().div_ceil(16 * 1024));
        assert_eq!(crate::console::mask(&line), crate::console::MASK);
        let mut count = 0;
        assert_eq!(
            super::mask_end(&line, key.len(), 0, false, || {
                count += 1;
                count == 2
            }),
            None
        );
    }

    #[test]
    fn pem_labels_can_contain_digits() {
        for label in ["SSH2 ENCRYPTED", "PKCS8"] {
            let line = format!("-----BEGIN {label} PRIVATE KEY-----");
            assert_eq!(check_with(&line, &[]).unwrap().0, "Private key");
        }
    }

    #[test]
    fn gitlab_and_discord_credential_length_limits() {
        for (id, field, prefix, suffix, tail, max) in [
            ("gitlab-pat", "", "glpat-", ".abcdef123", "", 300),
            ("gitlab-pat", "", "glpat-", "", "", 300),
            ("gitlab-runner", "", "glrt-t2_", ".abcdef123", "", 300),
            ("gitlab-field", concat!("GITLAB_TOKEN", "="), "glhcat-", "", "", 300),
            ("gitlab-url", "https://u:", "glhcat-", "", "@gitlab.com", 300),
            (
                "discord-url",
                "https://discord.com/api/webhooks/12345678901234567/",
                "",
                "",
                "",
                128,
            ),
        ] {
            for n in [max, max + 1] {
                let token = format!("{prefix}{}{suffix}", "a".repeat(n));
                let line = format!("{field}{token}{tail}");
                let mut spans = Vec::new();
                assert!(super::visit(
                    &line,
                    super::Syntax::Unknown,
                    false,
                    &mut |rule, (start, end)| {
                        if rule.id == id {
                            spans.push(&line[start..end]);
                        }
                        true
                    }
                ));
                // Older standalone GitLab PATs without a checksum have no upper bound.
                if n == max || id == "gitlab-pat" && suffix.is_empty() {
                    assert_eq!(spans, [token.as_str()], "{id} {n}");
                } else {
                    assert!(spans.is_empty(), "{id} {n}");
                }
            }
        }
    }

    #[test]
    fn prefilter_matches_full_scan() {
        use crate::secrets::{PatternKind, SecretPattern, compile, scan};
        let lines: Vec<String> = samples()
            .into_iter()
            .chain(additional())
            .map(|(_, field, value)| format!("тест {field}{value}"))
            .chain(
                [
                    "Ω",
                    "abc",
                    "AcMe_90",
                    "xoxb-fake",
                    "api_key=$VALUE",
                    concat!("Authorization: Bearer ", "synthetic"),
                    "tag=123",
                ]
                .map(String::from),
            )
            .chain([format!("{} {}", "я".repeat(4096), samples()[3].2)])
            .collect();
        for n in [0, 10, 100] {
            let custom: Vec<_> = (0..n)
                .map(|i| SecretPattern {
                    kind: PatternKind::Text,
                    pattern: format!("(?i)acme_{i}"),
                })
                .collect();
            let own: Vec<_> = custom.iter().enumerate().filter_map(compile).collect();
            let compiled = crate::secrets::OwnRules::from(own);
            for line in &lines {
                let read = |mode| {
                    FILTER.set(mode);
                    let mut spans = Vec::new();
                    let done = crate::secrets::visit(
                        line,
                        super::Syntax::Unknown,
                        &compiled,
                        crate::secrets::ScanMode::Mask,
                        |_, span| {
                            spans.push(span);
                            true
                        },
                    );
                    (
                        scan(line, &compiled),
                        crate::secrets::first_hit(line, super::Syntax::Unknown, &compiled),
                        done,
                        spans,
                    )
                };
                let expected = read(0);
                assert_eq!(expected, read(1));
                assert_eq!(expected, read(2));
            }
        }
        FILTER.set(2);
    }

    #[test]
    #[ignore = "release timing on synthetic input"]
    fn measure_prefilters() {
        use std::{hint::black_box, time::Instant};
        for (case, row, n) in [
            ("code", "let my_item = self.file.read(index - 1);", 50000),
            (
                "json",
                r#"{"my_key":"my-example","empty":false,"nested":{"a.b.c":42}}"#,
                50000,
            ),
            ("small", "let my_item = self.file.read(index - 1);", 100),
        ] {
            for pair in 0..24 {
                for mode in if pair % 2 == 0 { [0, 1, 2] } else { [2, 1, 0] } {
                    FILTER.set(mode);
                    let start = Instant::now();
                    for _ in 0..n {
                        black_box(check_with(black_box(row), &[]));
                    }
                    println!("bench={case} pair={pair} mode={mode} ns={}", start.elapsed().as_nanos());
                }
            }
        }
        FILTER.set(2);
    }

    #[test]
    fn exact_boundaries_and_host_context() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        for (kind, prefix, min, max, extra, delimiter) in [
            ("AWS access key", "AKIA", 16, 16, 'Z', '-'),
            ("AWS access key", "ASIA", 16, 16, '9', 'a'),
            ("Google API key", "AIza", 35, 35, '-', '!'),
            ("npm token", "npm_", 36, 36, 'Z', '-'),
            ("Hugging Face token", "hf_", 34, 34, 'a', '5'),
            ("DigitalOcean token", "dop_v1_", 64, 64, 'a', 'Z'),
            ("Shopify token", "shpat_", 32, 32, 'E', 'g'),
            ("GitLab deploy token", "gldt-", 20, 20, '_', '/'),
            ("GitLab token", "glptt-", 40, 40, 'b', 'G'),
            ("Groq API key", "GROQ_API_KEY=gsk_", 32, 64, 'Q', '_'),
            ("Stripe webhook secret", "endpointSecret=whsec_", 16, 128, 'Q', '-'),
        ] {
            let start = prefix.find('=').map_or(0, |i| i + 1);
            let body = if prefix == "glptt-" { "a" } else { "A" };
            let full = format!("{prefix}{}", body.repeat(max));
            let expected = Some((kind.to_owned(), (start, full.len())));
            assert_eq!(check_with(&full, &[]), expected);
            let right = format!("{full}{delimiter}note");
            assert_eq!(check_with(&right, &[]), expected, "{prefix}");
            for bad in [
                format!("{full}{extra}"),
                format!("x{full}"),
                full[..prefix.len() + min - 1].to_owned(),
            ] {
                assert!(!check_with(&bad, &[]).is_some_and(|(k, _)| k == kind), "{prefix}");
            }
        }
        for (kind, value, delimiter) in [
            ("GitHub token", format!("ghp_{}", "A".repeat(36)), '_'),
            ("GitHub token", format!("github_pat_{}", "A".repeat(40)), '-'),
            ("Slack token", format!("xoxb-{}", "A".repeat(10)), '_'),
            ("Stripe key", format!("sk_live_{}", "A".repeat(16)), '-'),
            (
                "Webhook signing secret",
                format!("whsec_{}", STANDARD.encode([251; 24])),
                '_',
            ),
            ("GitLab token", format!("glpat-{}.123456789", "A".repeat(27)), 'Z'),
        ] {
            let right = format!("{value}{delimiter}note");
            assert_eq!(check_with(&right, &[]), Some((kind.to_owned(), (0, value.len()))));
        }
        for size in [23, 24, 32, 64, 65] {
            let key = format!("whsec_{}", STANDARD.encode(vec![251; size]));
            assert_eq!(check_with(&key, &[]).is_some(), (24..=64).contains(&size));
        }
        for (host, prefix, kind) in [
            ("gitlab.com", "glwt-", "GitLab token"),
            ("hub.docker.com", "dckr_pat_", "Docker Hub token"),
        ] {
            let url = format!("{}://user:{prefix}{}@{host}", "https", "B".repeat(25));
            for (suffix, ok) in [
                ("", true),
                (":443/path", true),
                (".invalid/path", false),
                ("-test", false),
            ] {
                assert_eq!(
                    check_with(&format!("{url}{suffix}"), &[]).is_some_and(|(k, _)| k == kind),
                    ok
                );
            }
        }
    }

    #[test]
    fn audit_standalone_formats() {
        for (prefix, kind, body, bad) in [
            ("ghp_", "GitHub token", "A".repeat(36), "A".repeat(35)),
            ("ghs_", "GitHub App token", "42_ab.cd.ef".into(), "42_ab.cd".into()),
            ("npm_", "npm token", "A".repeat(36), "A".repeat(35)),
            ("pypi-", "PyPI token", "B".repeat(85), "B".repeat(84)),
            ("gldt-", "GitLab deploy token", "C".repeat(20), "C".repeat(19)),
            ("whsec_", "Webhook signing secret", "Q".repeat(32), "Q".repeat(31)),
        ] {
            for field in ["sample ", concat!("TOKEN", "=")] {
                let key = format!("{prefix}{body}");
                let line = format!("{field}{key}");
                assert_eq!(
                    check_with(&line, &[]),
                    Some((kind.to_owned(), (field.len(), line.len())))
                );
                assert!(!crate::console::mask(&line).contains(&key[key.len() - 6..]));
                let wrong = format!("{field}{prefix}{bad}");
                assert!(!check_with(&wrong, &[]).is_some_and(|(k, _)| k == kind));
            }
        }
    }

    #[test]
    fn service_and_ai_boundaries() {
        for (field, prefix, kind, lengths, range) in [
            (
                concat!("DOCKER_PASSWORD", "="),
                "dckr_pat_",
                "Docker Hub token",
                &[19, 20, 27, 64, 65][..],
                20..=64,
            ),
            (
                concat!("GROQ_API_KEY", "="),
                "gsk_",
                "Groq API key",
                &[31, 32, 48, 52, 64, 65],
                32..=64,
            ),
            ("", "sk-proj-", "OpenAI API key", &[31, 32], 32..=32),
            ("", "sk-svcacct-", "OpenAI API key", &[31, 32], 32..=32),
            ("", "sk-ant-", "Anthropic API key", &[31, 32], 32..=32),
        ] {
            for &n in lengths {
                let line = format!("{field}{prefix}{}", "A".repeat(n));
                let hit = check_with(&line, &[]);
                if range.contains(&n) {
                    assert_eq!(hit, Some((kind.to_owned(), (field.len(), line.len()))));
                } else if field.is_empty() {
                    assert!(hit.is_none());
                } else {
                    assert!(!hit.is_some_and(|(k, _)| k == kind));
                }
            }
        }
        for line in [
            "GROQ_API_KEY=gsk_your_secret_key_here",
            "XAI_API_KEY=your_api_key_here",
            "XAI_API_KEY=placeholder",
            "XAI_API_KEY=${XAI_API_KEY}",
        ] {
            assert!(check_with(line, &[]).is_none());
        }
    }

    fn verify(range: std::ops::Range<usize>) {
        let cases: Vec<_> = samples().into_iter().chain(additional()).collect();
        let mut missed = vec![];
        for (i, (kind, field, value)) in cases.iter().enumerate().filter(|(i, _)| range.contains(i)) {
            let prefix = format!("sample {field}");
            let line = format!("{prefix}{value},");
            let want = (kind.to_string(), (prefix.len(), prefix.len() + value.len()));
            if check_with(&line, &[]) != Some(want) {
                missed.push((i, kind));
            }
            if !field.is_empty() {
                let plain = format!("sample {value}");
                assert_ne!(
                    check_with(&plain, &[]).as_ref().map(|(k, _)| k.as_str()),
                    Some(*kind),
                    "context {i}"
                );
            }
        }
        assert!(missed.is_empty(), "{missed:?}");
    }
    #[test]
    fn provider_formats_in_plain_text() {
        verify(0..17);
        verify(32..36);
    }
    #[test]
    fn service_formats() {
        verify(21..28);
        verify(36..43);
        verify(43..usize::MAX);
    }
    #[test]
    fn ai_formats() {
        verify(17..21);
        verify(28..32);
    }
}
