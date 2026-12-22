// Synthetic values only. Keep the public result and the exact internal ranges in sync.
pub fn samples() -> Vec<(&'static str, &'static str, String)> {
    let a = |n| "Ax7".repeat(n).chars().take(n).collect::<String>();
    let mut cases = vec![
        (
            "Private key",
            "",
            concat!("-----BEGIN ", "OPENSSH PRIVATE KEY-----").to_owned(),
        ),
        ("AWS access key", "", format!("AKIA{}", "B".repeat(16))),
        ("GitHub token", "", format!("ghp_{}", a(36))),
        ("GitHub App token", "", format!("ghs_42_{}.{}.{}", a(8), a(13), a(29))),
        ("GitHub token", "", format!("github_pat_{}", a(82))),
        ("GitLab token", "", format!("glpat-{}", a(20))),
        ("GitLab token", "", format!("glpat-{}.123abc456", a(29))),
        ("GitLab deploy token", "", format!("gldt-{}", a(20))),
        ("GitLab runner token", "", format!("glrt-t1_{}.123abc456", a(35))),
        ("GitLab token", concat!("CI_JOB_TOKEN", "="), format!("glcbt-{}", a(33))),
        ("GitLab session", "Cookie: _gitlab_session=", a(32)),
        ("npm token", "", format!("npm_{}", a(36))),
        ("PyPI token", "", format!("pypi-{}", a(85))),
        ("Slack token", "", format!("xoxb-{}", a(29))),
        (
            "Slack webhook",
            "",
            format!("hooks.slack.com/services/T111/B222/{}", a(16)),
        ),
        ("Google API key", "", format!("AIza{}-", a(34))),
        ("Google API key", "", format!("AIza{}_", a(34))),
        ("Anthropic API key", "", format!("sk-ant-{}", a(32))),
        ("OpenAI API key", "", format!("sk-proj-{}", a(32))),
        ("OpenAI API key", "", format!("sk-svcacct-{}", a(32))),
        ("API key", "", format!("sk-{}", a(32))),
        ("Stripe key", "", format!("rk_test_{}", a(24))),
        ("Webhook signing secret", "", format!("whsec_{}", a(32))),
        (
            "Stripe webhook secret",
            concat!("endpointSecret", "="),
            format!("whsec_{}", a(17)),
        ),
        (
            "Telegram bot token",
            concat!("TELEGRAM_BOT_TOKEN", "="),
            format!("12345678:{}", a(35)),
        ),
        (
            "Discord webhook",
            "https://discord.com/api/v10/webhooks/123456789012345678/",
            a(45),
        ),
        (
            "Docker Hub token",
            concat!("DOCKER_TOKEN", "="),
            format!("dckr_pat_{}", a(27)),
        ),
        (
            "SendGrid API key",
            concat!("SENDGRID_API_KEY", "="),
            format!("SG.{}.{}", a(22), a(43)),
        ),
        ("Hugging Face token", "", format!("hf_{}", "Fx".repeat(17))),
        ("Groq API key", concat!("GROQ_API_KEY", "="), format!("gsk_{}", a(52))),
        (
            "Gemini API key",
            concat!("GEMINI_API_KEY", "="),
            format!("AQ.{}.{}", a(16), a(32)),
        ),
        ("xAI API key", concat!("XAI_API_KEY", "="), format!("xai-{}", a(32))),
    ];
    for prefix in ["gho_", "ghu_", "ghs_", "ghr_"] {
        cases.push(("GitHub token", "", format!("{prefix}{}", a(36))));
    }
    for prefix in ["dop_v1_", "doo_v1_", "dor_v1_"] {
        cases.push(("DigitalOcean token", "", format!("{prefix}{}", "3aB7".repeat(16))));
    }
    for prefix in ["shpat_", "shpca_", "shppa_", "shpss_"] {
        cases.push(("Shopify token", "", format!("{prefix}{}", "4Ac8".repeat(8))));
    }
    cases
}

/// Remaining catalog variants are a separate batch below the 50-line report limit.
pub fn additional() -> Vec<(&'static str, &'static str, String)> {
    let mut cases = vec![
        ("AWS access key", "", format!("ASIA{}", "D".repeat(16))),
        ("GitLab runner token", "", format!("glrt-{}", "A".repeat(20))),
        ("GitLab token", "", format!("glcbt-aB0_{}", "Y".repeat(20))),
        ("GitLab token", "", format!("glptt-{}", "a1".repeat(20))),
        ("GitLab token", "", format!("gloas-{}", "A".repeat(64))),
        ("GitLab token", "", format!("glffct-{}", "A".repeat(20))),
        ("GitLab token", "", format!("glft-{}", "A".repeat(20))),
        ("GitLab token", "", format!("glimt-{}", "A".repeat(25))),
        ("GitLab token", "", format!("glagent-{}", "A".repeat(50))),
        ("GitLab token", "", format!("glsoat-{}", "A".repeat(20))),
        (
            "Telegram bot token",
            "https://api.telegram.org/bot",
            format!("12345678:{}", "A".repeat(35)),
        ),
        (
            "Discord webhook",
            "https://discordapp.com/api/webhooks/123456789012345678/",
            "A".repeat(39),
        ),
        (
            "Groq API key",
            "https://api.groq.com/ Authorization: Bearer ",
            format!("gsk_{}", "A".repeat(48)),
        ),
        (
            "Gemini API key",
            concat!("x-goog-api-key", ": "),
            format!("AQ.{}", "A".repeat(32)),
        ),
    ];
    for prefix in ["glrtr-", "gljsrt-", "glwt-", "glhcat-"] {
        cases.push((
            "GitLab token",
            concat!("GITLAB_TOKEN", "="),
            format!("{prefix}{}", "Ax7".repeat(12)),
        ));
    }
    for prefix in ["xoxa-", "xoxp-", "xoxo-", "xoxs-", "xoxr-"] {
        cases.push(("Slack token", "", format!("{prefix}{}", "Ax7".repeat(10))));
    }
    for prefix in ["sk_live_", "sk_test_", "rk_live_"] {
        cases.push(("Stripe key", "", format!("{prefix}{}", "Ax7".repeat(8))));
    }
    cases
}
