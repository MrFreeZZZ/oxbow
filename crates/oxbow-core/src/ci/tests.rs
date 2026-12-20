use super::{transport::Client, *};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, atomic::AtomicBool};
use std::thread;

fn server(
    provider: CiProvider,
    answers: Vec<(&'static str, &'static str, &'static str)>,
) -> (Client, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let host = listener.local_addr().unwrap();
    let lab = provider == CiProvider::Gitlab;
    let target = CiTarget {
        provider,
        host: if lab { host.to_string() } else { "github.com".into() },
        web_url: None,
        project_id: "34".into(),
        path: "demo/app".into(),
        account: "sam".into(),
        session: "1".into(),
    };
    let mut client = Client::new(
        target,
        &format!("http://{host}"),
        "test-only".into(),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let graph = answers.iter().any(|(path, _, _)| *path == "/api/graphql");
    client.base = if graph {
        format!("http://{host}/api/v4/projects/34")
    } else {
        format!("http://{host}")
    };
    client.guard_writes(|| Ok(()));
    let thread = thread::spawn(move || {
        for (request, extra, body) in answers {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&stream);
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                headers.push_str(&line);
            }
            let expected = if request.starts_with("POST ") {
                request.to_owned()
            } else {
                format!("GET {request}")
            };
            if request == "/api/graphql" {
                assert!(headers.starts_with("GET /api/graphql?query="));
                assert!(headers.contains("schedulingType") && headers.contains("needs") && headers.contains("retried"));
            } else {
                if graph {
                    headers = headers.replacen("/api/v4/projects/34", if request == "/" { "/" } else { "" }, 1);
                }
                assert!(headers.starts_with(&format!("{expected} HTTP/1.1")), "{headers}");
            }
            if extra == "unchanged" {
                assert!(headers.to_ascii_lowercase().contains("if-none-match: \"v1\""));
                write!(stream, "HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n").unwrap();
                continue;
            }
            if request.starts_with("POST ") {
                let n = headers
                    .to_ascii_lowercase()
                    .lines()
                    .find_map(|s| s.strip_prefix("content-length: ").and_then(|n| n.parse::<usize>().ok()))
                    .unwrap();
                let mut buf = vec![0; n];
                reader.read_exact(&mut buf).unwrap();
                let input: serde_json::Value = serde_json::from_slice(&buf).unwrap();
                if request == "POST /pipeline" {
                    assert_eq!(
                        input,
                        serde_json::json!({"ref":"v1.1.0","variables":[{"key":"DEMO","value":"value"}]})
                    );
                }
                if extra == "disconnect" {
                    continue;
                }
            }
            assert!(headers.to_ascii_lowercase().contains(if lab {
                "private-token: test-only"
            } else {
                "authorization: bearer test-only"
            }));
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\n{extra}Content-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    (client, thread)
}

#[test]
fn running_on_page_two() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            (
                "/pipelines?status=running&per_page=100&page=1",
                "X-Next-Page: 2\r\n",
                r#"[{"id":10}]"#,
            ),
            (
                "/pipelines?status=running&per_page=100&page=2",
                "",
                r#"[{"id":10},{"id":11}]"#,
            ),
        ],
    );
    assert_eq!(client.summary().unwrap().running, Some(2));
    thread.join().unwrap();
}

#[test]
fn queued_only() {
    let (client, thread) = server(
        CiProvider::Github,
        vec![
            (
                "/actions/runs?status=in_progress&per_page=100&page=1",
                "",
                r#"{"total_count":0,"workflow_runs":[]}"#,
            ),
            (
                "/actions/runs?status=queued&per_page=1",
                "",
                r#"{"workflow_runs":[{"id":42}]}"#,
            ),
        ],
    );
    let summary = client.summary().unwrap();
    assert_eq!(summary.running, Some(0));
    assert!(summary.queued);
    thread.join().unwrap();
}

#[test]
fn attempt_1_retains_its_jobs() {
    let (client, thread) = server(
        CiProvider::Github,
        vec![
            (
                "/actions/runs/9091/attempts/1",
                "",
                r#"{"id":9091,"run_number":637,"run_attempt":1,"status":"completed","conclusion":"failure","name":"CI","workflow_id":52,"pull_requests":[{"number":42}]}"#,
            ),
            (
                "/actions/runs/9091/attempts/1/jobs?per_page=100&page=1",
                "",
                r#"{"jobs":[{"run_id":9091,"id":888,"name":"Integration tests","status":"completed","conclusion":"failure"}]}"#,
            ),
        ],
    );
    let detail = client.detail("9091", Some(1)).unwrap();
    assert_eq!(detail.summary.number, "637");
    assert_eq!(detail.summary.reviews, ["42"]);
    assert_eq!(detail.jobs[0].key.id, "888");
    assert_eq!(detail.jobs[0].key.attempt, Some(1));
    assert!(detail.jobs[0].actions.is_empty() && detail.actions.is_empty());
    assert_eq!(client.detail("../workflows", None), Err(CiError::Stale));
    thread.join().unwrap();
}

#[test]
fn allowed_failure_does_not_fail_pipeline() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            (
                "/pipelines/2842",
                "",
                r#"{"id":2842,"iid":2,"status":"success","ref":"main","source":"push"}"#,
            ),
            (
                "/pipelines/2842/jobs?include_retried=false&per_page=100&page=1",
                "",
                r#"[{"id":90,"name":"security-audit","stage":"test","allow_failure":true,"status":"failed","pipeline":{"id":2842}}]"#,
            ),
        ],
    );
    let detail = client.detail("2842", None).unwrap();
    assert_eq!(detail.summary.status, CiStatus::Warning);
    assert_eq!(detail.jobs[0].status, CiStatus::Warning);
    assert_eq!(detail.jobs[0].key.attempt, None);
    thread.join().unwrap();
}

const REPO: &str = r#"{"id":34,"full_name":"demo/app","path_with_namespace":"demo/app"}"#;
const RUN: &str = r#"{"id":9091,"run_number":637,"run_attempt":2,"head_sha":"c4a71de","status":"completed","conclusion":"failure","name":"CI","workflow_id":52}"#;
const JOBS: &str =
    r#"{"jobs":[{"run_id":9091,"id":888,"name":"Integration tests","status":"completed","conclusion":"failure"}]}"#;
fn retry(attempt: u32) -> CiIntent {
    CiIntent::Run {
        run: "9091".into(),
        sha: "c4a71de".into(),
        attempt: Some(attempt),
        action: CiAction::RerunFailed,
        reference: None,
    }
}

#[test]
fn stale_attempt_no_post() {
    let (client, thread) = server(
        CiProvider::Github,
        vec![
            ("/", "", REPO),
            ("/actions/runs/9091", "", RUN),
            ("/actions/runs/9091/attempts/2/jobs?per_page=100&page=1", "", JOBS),
        ],
    );
    assert_eq!(client.execute(retry(1)).err(), Some(CiError::Stale));
    thread.join().unwrap();
}

#[test]
fn retry_exact_run_id_and_never_repeat_after_disconnect() {
    for extra in ["", "disconnect"] {
        let (client, thread) = server(
            CiProvider::Github,
            vec![
                ("/", "", REPO),
                ("/actions/runs/9091", "", RUN),
                ("/actions/runs/9091/attempts/2/jobs?per_page=100&page=1", "", JOBS),
                ("POST /actions/runs/9091/rerun-failed-jobs", extra, ""),
            ],
        );
        let outcome = client.execute(retry(2));
        if extra.is_empty() {
            assert_eq!(outcome.unwrap().run.as_deref(), Some("9091"))
        } else {
            assert_eq!(outcome.err(), Some(CiError::UnknownOutcome));
        }
        thread.join().unwrap();
    }
}

#[test]
fn gitlab_run_tag_without_loading_history() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            ("/", "", REPO),
            (
                "/repository/branches?per_page=100&page=1",
                "",
                r#"[{"name":"main","commit":{"id":"4fc23ae"}}]"#,
            ),
            (
                "/repository/tags?per_page=100&page=1",
                "",
                r#"[{"name":"v1.1.0","commit":{"id":"54a8e19"}}]"#,
            ),
            ("POST /pipeline", "", r#"{"id":2847,"sha":"54a8e19","ref":"v1.1.0"}"#),
        ],
    );
    let result = client
        .execute(CiIntent::Start {
            reference: CiRef {
                name: "v1.1.0".into(),
                kind: CiRefType::Tag,
                sha: "54a8e19".into(),
            },
            workflow: None,
            fields: std::collections::BTreeMap::from([("DEMO".to_owned(), "value".to_owned())]),
        })
        .unwrap();
    assert_eq!(result.run.as_deref(), Some("2847"));
    thread.join().unwrap();
}

#[test]
fn timezone_offsets_applied_once() {
    let data = serde_json::json!({"z":"2026-10-08T15:22:22Z","o":"2026-10-08T17:22:22+02:00","ms":"2026-10-08T17:22:22.450+02:00"});
    assert_eq!(pages::time(&data, "z"), pages::time(&data, "o"));
    assert_eq!(pages::time(&data, "z"), pages::time(&data, "ms"));
}

#[test]
fn same_path_recreated_project_stops_before_post() {
    let (client, thread) = server(
        CiProvider::Github,
        vec![("/", "", r#"{"id":35,"full_name":"demo/app"}"#)],
    );
    assert_eq!(client.execute(retry(2)).err(), Some(CiError::Stale));
    thread.join().unwrap();
}

#[test]
fn related_mr_excludes_fork_pipelines() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![(
            "/merge_requests/8/pipelines?per_page=30",
            "",
            r#"[{"id":78,"project_id":35},{"id":79,"project_id":34}]"#,
        )],
    );
    let result = client.related(String::new(), Some("8".into())).unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].key.id, "79");
    assert_eq!(result[0].reviews, ["8"]);
    thread.join().unwrap();
}

#[test]
fn previous_jobs_are_read_only_and_matched_by_id() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            (
                "/pipelines/20/jobs?include_retried=true&per_page=100&page=1",
                "",
                r#"[{"id":11,"name":"test","status":"failed"},{"id":12,"name":"test","status":"success"}]"#,
            ),
            (
                "/pipelines/20/jobs?include_retried=false&per_page=100&page=1",
                "",
                r#"[{"id":12,"name":"test","status":"success"}]"#,
            ),
        ],
    );
    let previous = client
        .previous_jobs(&RunKey {
            target: client.target.clone(),
            id: "20".into(),
        })
        .unwrap();
    assert_eq!(previous.len(), 1);
    assert_eq!(previous[0].key.id, "11");
    assert!(previous[0].retried && previous[0].actions.is_empty());
    thread.join().unwrap();
}

#[test]
fn missing_project_in_mr_requires_matching_pipeline_and_sha() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            (
                "/merge_requests/8/pipelines?per_page=30",
                "",
                r#"[{"id":79,"sha":"abc"}]"#,
            ),
            ("/pipelines/79", "", r#"{"id":79,"project_id":34,"sha":"abc"}"#),
        ],
    );
    let result = client.related(String::new(), Some("8".into())).unwrap();
    assert_eq!(result[0].reviews, ["8"]);
    thread.join().unwrap();
}

#[test]
fn rejected_deployment_blocks_both_retry_routes() {
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            (
                "/pipelines/20",
                "",
                "{\"id\":20,\"status\":\"failed\",\"sha\":\"abc\",\"ref\":\"main\",\"created_at\":\"2026-12-18T12:34:56Z\"}",
            ),
            (
                "/pipelines/20/jobs?include_retried=false&per_page=100&page=1",
                "",
                r#"[{"id":11,"name":"deploy","stage":"test","status":"failed"}]"#,
            ),
            (
                "/deployments?order_by=updated_at&sort=desc&updated_after=2026-12-18T12%3A34%3A56Z&per_page=100&page=1",
                "",
                r#"[{"id":9,"deployable":{"id":11},"sha":"abc","ref":"main","status":"failed"}]"#,
            ),
            (
                "/deployments/9",
                "",
                r#"{"id":9,"deployable":{"id":11,"pipeline":{"id":20}},"sha":"abc","ref":"main","environment":{"name":"prod"},"approvals":[{"status":"rejected"}],"pending_approval_count":0}"#,
            ),
        ],
    );
    let detail = client.detail("20", None).unwrap();
    assert!(detail.jobs[0].deployment.as_ref().unwrap().rejected);
    assert!(detail.jobs[0].actions.is_empty());
    assert!(detail.actions.is_empty());
    thread.join().unwrap();
}

#[test]
fn conditional_page_keeps_etag_on_304() {
    let (client, thread) = server(
        CiProvider::Github,
        vec![("/actions/runs?per_page=30&page=1", "unchanged", "")],
    );
    let result = client
        .runs_if_changed(&CiQuery::default(), None, Some("\"v1\""))
        .unwrap();
    assert!(result.unchanged);
    assert_eq!(result.etag.as_deref(), Some("\"v1\""));
    thread.join().unwrap();
}

#[test]
fn approval_does_not_play_replacement_deployment() {
    let pipeline = (
        "/pipelines/20",
        "",
        r#"{"id":20,"iid":2,"ref":"main","sha":"abc","status":"manual"}"#,
    );
    let graph = (
        "/api/graphql",
        "",
        r#"{"data":{"project":{"pipeline":{"id":"gid://gitlab/Ci::Pipeline/20",
        "stages":{"nodes":[{"name":"prod"}],"pageInfo":{"hasNextPage":false}},
        "jobs":{"nodes":[{"id":"gid://gitlab/Ci::Build/11","schedulingType":"stage"}],"pageInfo":{"hasNextPage":false}}}}}}"#,
    );
    let jobs = (
        "/pipelines/20/jobs?include_retried=false&per_page=100&page=1",
        "",
        r#"[{"id":11,"stage":"prod","status":"manual"}]"#,
    );
    let list = "/deployments?order_by=updated_at&sort=desc&per_page=100&page=1";
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            ("/", "", REPO),
            pipeline,
            jobs,
            (
                list,
                "",
                r#"[{"id":9,"deployable":{"id":11},"sha":"abc","ref":"main"}]"#,
            ),
            (
                "/deployments/9",
                "",
                r#"{"id":9,"deployable":{"id":11,"pipeline":{"id":20}},"sha":"abc","ref":"main","environment":{"name":"prod"},"pending_approval_count":1}"#,
            ),
            graph,
            ("POST /deployments/9/approval", "", "{}"),
            pipeline,
            jobs,
            (
                list,
                "",
                r#"[{"id":10,"deployable":{"id":11},"sha":"abc","ref":"main"}]"#,
            ),
            (
                "/deployments/10",
                "",
                r#"{"id":10,"deployable":{"id":11,"pipeline":{"id":20}},"sha":"abc","ref":"main","environment":{"name":"prod"},"pending_approval_count":0}"#,
            ),
            graph,
        ],
    );
    let result = client
        .execute(CiIntent::Deployment {
            run: "20".into(),
            sha: "abc".into(),
            job: "11".into(),
            deployment: "9".into(),
            environment: "prod".into(),
            approve: true,
            play: true,
            comment: String::new(),
        })
        .unwrap();
    assert!(result.approved_only);
    assert!(!result.uncertain);
    thread.join().unwrap();
}

#[test]
fn partial_manual_stage_stops_on_stale_job() {
    let pipeline = (
        "/pipelines/20",
        "",
        r#"{"id":20,"iid":2,"ref":"main","sha":"abc","status":"manual"}"#,
    );
    let graph = (
        "/api/graphql",
        "",
        r#"{"data":{"project":{"pipeline":{"id":"gid://gitlab/Ci::Pipeline/20",
        "stages":{"nodes":[{"name":"build"}],"pageInfo":{"hasNextPage":false}},
        "jobs":{"nodes":[{"id":"gid://gitlab/Ci::Build/11","schedulingType":"stage"},
          {"id":"gid://gitlab/Ci::Build/12","schedulingType":"stage"},{"id":"gid://gitlab/Ci::Build/13","schedulingType":"stage"}],
          "pageInfo":{"hasNextPage":false}}}}}}"#,
    );
    let jobs = "/pipelines/20/jobs?include_retried=false&per_page=100&page=1";
    let list = (
        "/deployments?order_by=updated_at&sort=desc&per_page=100&page=1",
        "",
        "[]",
    );
    let (client, thread) = server(
        CiProvider::Gitlab,
        vec![
            ("/", "", REPO),
            pipeline,
            (
                jobs,
                "",
                r#"[{"id":11,"stage":"build","status":"manual"},{"id":12,"stage":"build","status":"manual"},{"id":13,"stage":"build","status":"manual"}]"#,
            ),
            list,
            graph,
            ("POST /jobs/11/play", "", "{}"),
            pipeline,
            (
                jobs,
                "",
                r#"[{"id":11,"stage":"build","status":"running"},{"id":12,"stage":"build","status":"success"},{"id":13,"stage":"build","status":"manual"}]"#,
            ),
            list,
            graph,
        ],
    );
    let result = client
        .execute(CiIntent::Stage {
            run: "20".into(),
            sha: "abc".into(),
            stage: "build".into(),
            jobs: vec!["11".into(), "12".into(), "13".into()],
            fields: Default::default(),
        })
        .unwrap();
    assert_eq!(result.started, ["11"]);
    assert_eq!(result.stopped.as_deref(), Some("12"));
    thread.join().unwrap();
}

#[test]
fn same_stage_need_and_incomplete_graph_prevent_manual_post() {
    for graph in [
        r#"{"data":{"project":{"pipeline":{"id":"gid://gitlab/Ci::Pipeline/20",
        "stages":{"nodes":[{"name":"prod"}],"pageInfo":{"hasNextPage":false}},
        "jobs":{"nodes":[{"id":"gid://gitlab/Ci::Build/11","schedulingType":"dag",
        "needs":{"nodes":[{"name":"smoke"}],"pageInfo":{"hasNextPage":false}}},
        {"id":"gid://gitlab/Ci::Build/12","schedulingType":"stage"}],"pageInfo":{"hasNextPage":false}}}}}}"#,
        r#"{"errors":[{"message":"Not available"}]}"#,
    ] {
        let (client, thread) = server(
            CiProvider::Gitlab,
            vec![
                ("/", "", REPO),
                (
                    "/pipelines/20",
                    "",
                    r#"{"id":20,"iid":2,"ref":"main","sha":"abc","status":"manual"}"#,
                ),
                (
                    "/pipelines/20/jobs?include_retried=false&per_page=100&page=1",
                    "",
                    r#"[{"id":11,"name":"deploy","stage":"prod","status":"manual"},{"id":12,"name":"smoke","stage":"prod","status":"running"}]"#,
                ),
                (
                    "/deployments?order_by=updated_at&sort=desc&per_page=100&page=1",
                    "",
                    "[]",
                ),
                ("/api/graphql", "", graph),
            ],
        );
        let result = client.execute(CiIntent::Job {
            run: "20".into(),
            sha: "abc".into(),
            attempt: None,
            job: "11".into(),
            status: CiStatus::Manual,
            action: CiAction::PlayJob,
            fields: Default::default(),
        });
        assert!(matches!(result, Err(CiError::Stale)));
        thread.join().unwrap();
    }
}
