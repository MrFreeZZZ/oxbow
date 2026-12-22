//! Scanner IDs stay private. Never derive a diagnostic label from arbitrary input.
//! Sources, status and alphabet definitions: docs/reports/2026-12-22-secret-formats.md.

use super::{all_hits, formats};
use crate::console;

pub(super) const GL: &[&str] = &[
    "gldt-", "glrt-", "glrtr-", "glcbt-", "glptt-", "gloas-", "gljsrt-", "glagent-", "glwt-", "glsoat-", "glft-",
    "glimt-", "glffct-", "glhcat-",
];
const GH: &[&str] = &["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"];
const SLACK: &[&str] = &["xoxa-", "xoxb-", "xoxo-", "xoxp-", "xoxs-", "xoxr-"];
const STRIPE: &[&str] = &["sk_live_", "sk_test_", "rk_live_", "rk_test_"];
const OPENAI: &[&str] = &["sk-proj-", "sk-svcacct-"];
const AWS: &[&str] = &["AKIA", "ASIA"];
const DIGITAL: &[&str] = &["dop_v1_", "doo_v1_", "dor_v1_"];
const SHOP: &[&str] = &["shpat_", "shpca_", "shppa_", "shpss_"];

pub(super) fn id(rule: &str, value: &str) -> String {
    let prefixes = match rule {
        "aws" => AWS,
        "github" => GH,
        "gitlab" | "gitlab-field" | "gitlab-url" => GL,
        "gitlab-pat" | "gitlab-runner" => {
            let version = if value.contains('.') { "suffix" } else { "plain" };
            return format!("{rule}/{version}");
        }
        "slack" => SLACK,
        "stripe" => STRIPE,
        "openai" => OPENAI,
        "digitalocean" => DIGITAL,
        "shopify" => SHOP,
        _ => return rule.into(),
    };
    let prefix = prefixes
        .iter()
        .find(|p| value.starts_with(**p))
        .expect("unlabelled variant");
    format!("{rule}/{prefix}")
}

// Public fixtures carry only the expected display name and the surrounding text.
// Pick the expected detector independently of the actual match and its range.
pub(super) fn expected(kind: &str, field: &str, value: &str) -> String {
    let rule = match kind {
        "Private key" => "pem",
        "AWS access key" => "aws",
        "GitHub App token" => "github-app",
        "GitHub token" => "github",
        "GitLab token" if !field.is_empty() => "gitlab-field",
        "GitLab token" if value.starts_with("glpat-") => "gitlab-pat",
        "GitLab token" => "gitlab",
        "GitLab deploy token" => "gitlab-deploy",
        "GitLab runner token" => "gitlab-runner",
        "GitLab session" => "gitlab-session",
        "npm token" => "npm",
        "PyPI token" => "pypi",
        "Google API key" => "google",
        "Slack token" => "slack",
        "Slack webhook" => "slack-hook",
        "Stripe key" => "stripe",
        "Webhook signing secret" => "webhook",
        "Stripe webhook secret" => "stripe-field",
        "Anthropic API key" => "anthropic",
        "OpenAI API key" => "openai",
        "API key" => "generic-sk",
        "DigitalOcean token" => "digitalocean",
        "Shopify token" => "shopify",
        "Hugging Face token" => "huggingface",
        "Discord webhook" => "discord-url",
        "Telegram bot token" if field.starts_with("https") => "telegram-url",
        "Telegram bot token" => "telegram-field",
        "Docker Hub token" => "docker-field",
        "SendGrid API key" => "sendgrid-field",
        "Groq API key" if field.starts_with("https") => "groq-url",
        "Groq API key" => "groq-field",
        "Gemini API key" => "gemini-field",
        "xAI API key" => "xai-field",
        _ => panic!("missing version for {kind}"),
    };
    id(rule, value)
}

fn check(version: &str, field: &str, value: &str, suffix: &str, valid: bool) {
    let line = format!("--demo '{field}{value}{suffix}',");
    let start = "--demo '".len() + field.len();
    let end = start + value.len();
    let hits = all_hits(&line, "sample.env");
    let spans: Vec<_> = hits.iter().filter(|(k, _)| k == version).map(|h| h.1).collect();
    if valid {
        assert_eq!(spans, [(start, end)], "{version}");
        let hidden = console::mask(&line);
        assert!(!hidden.contains(value), "{version}");
        if value.len() > 10 {
            assert!(!hidden.contains(&value[value.len() - 8..]), "{version}: exposed suffix");
        }
    } else {
        assert!(spans.is_empty(), "{version}: {spans:?}");
    }
}

#[test]
fn provider_formats_in_plain_text_and_fields() {
    use formats::secret_samples::{additional, samples};
    for (kind, field, value) in samples().into_iter().chain(additional()) {
        let version = expected(kind, field, &value);
        check(&version, "", &value, "", field.is_empty());
        check(
            &version,
            if field.is_empty() { "sample=" } else { field },
            &value,
            "",
            true,
        );
        for fake in ["${DEMO}", "***", ""] {
            check(&version, field, fake, "", false);
        }
        if field.is_empty() && version != "pem" {
            check(&version, "x", &value, "", false);
        }
    }
}

#[test]
fn overlapping_rules_keep_both_versions_and_the_same_span() {
    let value = format!("glcbt-ax_{}", "Z".repeat(20));
    let field = concat!("CI_JOB_TOKEN", "=");
    let line = format!("{field}{value}");
    let span = (field.len(), line.len());
    let hits = all_hits(&line, ".env");
    assert!(hits.contains(&("gitlab/glcbt-".into(), span)));
    assert!(hits.contains(&("gitlab-field/glcbt-".into(), span)));
    assert!(hits.contains(&("Token".into(), span)));
    let mut order = vec![];
    formats::visit(&line, Default::default(), false, &mut |rule, _| {
        order.push(rule.id);
        true
    });
    assert_eq!(order, ["gitlab", "gitlab-field"]);
}

// Each row fixes the credential alphabet (by its boundary character), its lengths,
// context and suffix. None means an open upper bound, not a scanner input limit.
fn bounds(version: &str, field: &str, prefix: &str, body: char, min: usize, max: Option<usize>, suffix: &str) {
    let make = |n| format!("{prefix}{}{suffix}", body.to_string().repeat(n));
    check(version, field, &make(min - 1), "", false);
    check(version, field, &make(min), "", true);
    if let Some(max) = max {
        check(version, field, &make(max), "", true);
        check(version, field, &make(max + 1), "", false);
    }
    let mut broken = make(min);
    broken.insert(prefix.len() + min / 2, '!');
    check(version, field, &broken, "", false);
    if !prefix.is_empty() {
        check(version, field, &make(min)[prefix.len()..], "", false);
        let mut wrong_case = make(min);
        let stem = &mut wrong_case[..prefix.len()];
        if stem.bytes().any(|b| b.is_ascii_lowercase()) {
            stem.make_ascii_uppercase()
        } else {
            stem.make_ascii_lowercase()
        }
        if wrong_case != make(min) {
            check(version, field, &wrong_case, "", false);
        }
    }
}

#[test]
fn provider_formats_segment_boundaries() {
    let app = "ghs_";
    for body in ["1_a.b.c", "123_-.Z._"] {
        check("github-app", "", &format!("{app}{body}"), "", true);
    }
    for body in ["_a.b.c", "1_.b.c", "1_a..c", "1_a.b.", "1_a.b.c.d"] {
        check("github-app", "", &format!("{app}{body}"), "", false);
    }
    let slack = "hooks.slack.com/services/";
    for body in ["T1/B2/a", "T/B2/a", "T1/B/a", "T1/B2/"] {
        check("slack-hook", "", &format!("{slack}{body}"), "", body == "T1/B2/a");
    }
    for (group, prefixes, c, min, max) in [
        ("aws", AWS, '9', 16, Some(16)),
        ("github", &GH[..5], 'z', 36, None),
        ("github", &GH[5..], '_', 40, None),
        ("slack", SLACK, '-', 10, None),
        ("stripe", STRIPE, 'A', 16, None),
        ("openai", OPENAI, '_', 32, None),
        ("digitalocean", DIGITAL, 'b', 64, Some(64)),
        ("shopify", SHOP, 'F', 32, Some(32)),
    ] {
        for p in prefixes {
            bounds(&format!("{group}/{p}"), "", p, c, min, max, "");
        }
    }
    for (version, prefix, c, min, max) in [
        ("google", "AIza", '-', 35, Some(35)),
        ("npm", "npm_", 'a', 36, Some(36)),
        ("pypi", "pypi-", '_', 85, None),
        ("huggingface", "hf_", 'Z', 34, Some(34)),
        ("generic-sk", "sk-", 'a', 32, None),
        ("anthropic", "sk-ant-", '_', 32, None),
        ("gitlab-pat/plain", "glpat-", '_', 20, None),
        ("gitlab-runner/plain", "glrt-", '-', 20, Some(20)),
        ("gitlab-deploy", "gldt-", 'a', 20, Some(20)),
        ("gitlab/glptt-", "glptt-", 'a', 40, Some(40)),
        ("gitlab/gloas-", "gloas-", '_', 64, Some(64)),
        ("gitlab/glffct-", "glffct-", '-', 20, Some(20)),
        ("gitlab/glft-", "glft-", '_', 20, Some(20)),
        ("gitlab/glimt-", "glimt-", 'X', 25, Some(25)),
        ("gitlab/glagent-", "glagent-", '_', 50, Some(50)),
        ("gitlab/glsoat-", "glsoat-", '_', 20, Some(20)),
        ("gitlab/glcbt-", "glcbt-a_", '-', 20, Some(20)),
    ] {
        bounds(version, "", prefix, c, min, max, "");
    }
    for (rule, prefix) in [("gitlab-pat/suffix", "glpat-"), ("gitlab-runner/suffix", "glrt-t1_")] {
        bounds(rule, "", prefix, '_', 27, Some(300), ".abc123xyz");
        bounds(rule, "", &format!("{prefix}{}.", "A".repeat(27)), 'x', 9, Some(9), "");
    }
    bounds(
        "gitlab/glcbt-",
        "",
        "glcbt-",
        '8',
        1,
        Some(5),
        &format!("_{}", "A".repeat(20)),
    );
    for prefix in GL {
        let p = format!("{prefix}{}", "a".repeat(24));
        let url = "https://demo:";
        let version = format!("gitlab-url/{prefix}");
        for size in [15, 16, 300, 301] {
            let value = format!("{prefix}{}", "a".repeat(size));
            check(&version, url, &value, "@gitlab.com/", (16..=300).contains(&size));
        }
        check(&version, "", &p, "", false);
        check(&version, url, &p, "@gitlab.com.invalid/", false);
        bounds(
            &format!("gitlab-field/{prefix}"),
            concat!("GITLAB_TOKEN", "="),
            prefix,
            '-',
            16,
            Some(300),
            "",
        );
    }
}

#[test]
fn service_formats_segment_boundaries() {
    let telegram = concat!("TELEGRAM_BOT_TOKEN", "=");
    for (rule, field) in [
        ("telegram-field", telegram),
        ("telegram-url", "https://api.telegram.org/bot"),
    ] {
        bounds(rule, field, "123456:", '_', 35, Some(35), "");
        bounds(rule, field, "", '5', 6, Some(12), &format!(":{}", "a".repeat(35)));
    }
    bounds(
        "discord-url",
        "https://discord.com/api/v10/webhooks/12345678901234567/",
        "",
        '-',
        32,
        Some(128),
        "",
    );
    for n in [16, 17, 20, 21] {
        check(
            "discord-url",
            &format!("https://discordapp.com/api/webhooks/{}/", "9".repeat(n)),
            &"A".repeat(45),
            "",
            (17..=20).contains(&n),
        );
    }
    let sendgrid = concat!("SENDGRID_API_KEY", "=");
    bounds(
        "sendgrid-field",
        sendgrid,
        "SG.",
        '-',
        22,
        Some(22),
        &format!(".{}", "B".repeat(43)),
    );
    bounds(
        "sendgrid-field",
        sendgrid,
        &format!("SG.{}.", "B".repeat(22)),
        '_',
        43,
        Some(43),
        "",
    );
    bounds(
        "stripe-field",
        concat!("STRIPE_WEBHOOK_SECRET", "="),
        "whsec_",
        'a',
        16,
        Some(128),
        "",
    );
    bounds(
        "docker-field",
        concat!("DOCKER_TOKEN", "="),
        "dckr_pat_",
        '-',
        20,
        Some(64),
        "",
    );
    for n in [19, 20, 64, 65] {
        let value = format!("dckr_pat_{}", "A".repeat(n));
        check(
            "docker-url",
            "https://demo:",
            &value,
            "@hub.docker.com/",
            (20..=64).contains(&n),
        );
    }
    use base64::{Engine, engine::general_purpose::STANDARD};
    for n in [23, 24, 64, 65] {
        check(
            "webhook",
            "",
            &format!("whsec_{}", STANDARD.encode(vec![251; n])),
            "",
            (24..=64).contains(&n),
        );
    }
}

#[test]
fn ai_formats_segment_boundaries() {
    bounds(
        "groq-field",
        concat!("GROQ_API_KEY", "="),
        "gsk_",
        'a',
        32,
        Some(64),
        "",
    );
    bounds(
        "groq-url",
        "https://api.groq.com/ Authorization: Bearer ",
        "gsk_",
        'A',
        32,
        Some(64),
        "",
    );
    let field = concat!("GEMINI_API_KEY", "=");
    for (body, valid) in [("AQ.", false), ("AQ.z", true), ("AQ.a.b", true), ("AQ..b", false)] {
        check("gemini-field", field, body, "", valid);
    }
}
