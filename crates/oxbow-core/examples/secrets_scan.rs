//! cargo run --release -p oxbow-core --example secrets_scan -- --suite staged
//! Use --suite corpus for the matcher alone, or --suite staged --mib 32 for
//! /usr/bin/time -l on macOS. Generation and staging happen outside the timer.
//! For the source audit set OXBOW_SECRETS_CORPUS to a frozen tree with a
//! newline-separated "files" list of paths relative to that tree.

use std::env;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Instant;

use oxbow_core::Repo;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn git(dir: &Path) -> Command {
    let mut command = Command::new("git");
    command.current_dir(dir).args(["-c", "core.hooksPath=disabled-hooks"]);
    command
}

fn stage(dir: &Path) -> Result<u64> {
    if !git(dir).args(["add", "--", ":(literal)input.txt"]).status()?.success() {
        return Err("cannot stage fixture".into());
    }
    // Count the patch including its headers without buffering it in the reader.
    let mut diff = git(dir)
        .args([
            "-c",
            "core.quotePath=true",
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--full-index",
            "--no-renames",
            "--submodule=short",
            "--text",
            "-U0",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--",
        ])
        .stdout(Stdio::piped())
        .spawn()?;
    let bytes = io::copy(&mut diff.stdout.take().unwrap(), &mut io::sink())?;
    if !diff.wait()?.success() {
        return Err("cannot measure fixture".into());
    }
    Ok(bytes)
}

fn read(dir: &Path) -> Result<()> {
    let repo = Repo::open(dir)?;
    let start = Instant::now();
    let result = repo.staged_secret_report();
    let elapsed = start.elapsed();
    let findings = result.map_err(|_| "staged scan failed")?;
    println!(
        "read_us={} returned={} truncated={}",
        elapsed.as_micros(),
        findings.findings.len(),
        findings.truncated
    );
    Ok(())
}

fn corpus(dir: &Path) -> Result<()> {
    let output = Command::new(env!("CARGO"))
        // A saved baseline can be launched from the candidate's checkout.
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args([
            "test",
            "--release",
            "-p",
            "oxbow-core",
            "--lib",
            "secrets::corpus::rule_corpus",
            "--",
            "--exact",
            "--nocapture",
        ])
        .env("OXBOW_SECRETS_FIXTURES", dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .output()?;
    let report = String::from_utf8(output.stdout)?;
    print!("{report}");
    if !output.status.success() || !report.contains("rule_corpus_complete") {
        return Err("missing or failed corpus test".into());
    }
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (suite, mib) = match args.as_slice() {
        [flag, dir] if flag == "--read" => return read(Path::new(dir)),
        [flag, suite] if flag == "--suite" && matches!(suite.as_str(), "corpus" | "staged") => (suite, None),
        [flag, suite, size, n] if flag == "--suite" && suite == "staged" && size == "--mib" => {
            (suite, Some(n.parse::<usize>()?))
        }
        _ => return Err("expected --suite staged [--mib N] or --suite corpus".into()),
    };
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    if suite == "staged" {
        for name in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_COMMON_DIR",
        ] {
            if env::var_os(name).is_some() {
                return Err(format!("unset {name} before benchmarking").into());
            }
        }
        if !git(dir).args(["init", "-q", "--template="]).status()?.success() {
            return Err("cannot initialize fixture".into());
        }
    }
    println!("suite={suite} user_rules=0 index=default");
    let run = |case: &str, count: usize, row: &str, special: Option<(usize, &str)>| -> Result<()> {
        let path = dir.join(if suite == "staged" { "input.txt" } else { case });
        let mut writer = BufWriter::new(File::create(path)?);
        let mut max = 0;
        for i in 0..count {
            let text = match special {
                Some((at, value)) if i == at => value,
                _ => row,
            };
            max = max.max(text.len());
            writeln!(writer, "{text}")?;
        }
        writer.flush()?;
        if suite == "staged" {
            let bytes = stage(dir)?;
            println!("case={case} lines={count} max_bytes={max} patch_bytes={bytes}");
            if mib.is_some() {
                if !Command::new("/usr/bin/time")
                    .arg("-l")
                    .arg(env::current_exe()?)
                    .arg("--read")
                    .arg(dir)
                    .status()?
                    .success()
                {
                    return Err("timed scan failed".into());
                }
            } else {
                read(dir)?;
            }
        }
        Ok(())
    };

    if let Some(size) = mib {
        if !(1..=1024).contains(&size) {
            return Err("expected 1..1024 MiB".into());
        }
        let row = "a".repeat(1022); // 1024 patch bytes with '+' and LF.
        return run("rss", size * 1024, &row, None);
    }

    let code = "let my_item = self.file.read(index - 1);";
    let json = r#"{"my_key":"my-example","empty":false,"nested":{"a.b.c":42}}"#;
    assert_eq!((code.len(), json.len()), (40, 59));
    for n in [100, 1_000, 10_000, 50_000] {
        run(&format!("code-{n}"), n, code, None)?;
        run(&format!("json-{n}"), n, json, None)?;
    }
    let hit = format!("ghp_{}", "A".repeat(36));
    run("short", 250_000, "x", None)?;
    let minified = format!(r#"{{"value":"{}","extra":"{hit}"}}"#, "x".repeat(1 << 20));
    run("minified", 1, &minified, None)?;
    run("first", 50_000, code, Some((0, &hit)))?;
    run("last", 50_000, code, Some((49_999, &hit)))?;
    for n in [50, 51, 55] {
        run(&format!("limit-{n}"), n, &hit, None)?;
    }
    if suite == "corpus" {
        corpus(dir)?;
    }
    Ok(())
}
