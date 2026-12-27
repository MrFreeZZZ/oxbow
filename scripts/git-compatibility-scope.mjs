import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

// A push can follow a failed or cancelled run. Its immediate parent alone
// cannot tell us whether the changes under test have already passed.
function lastSuccessfulPush(branch, api) {
  const workflow = branch === "preview" ? "preview.yml" : "ci.yml";
  const { workflow_runs: [run] } = api(`actions/workflows/${workflow}/runs?branch=${branch}&event=push&status=success&per_page=1`);
  if (!run || run.head_branch !== branch || run.event !== "push" || run.conclusion !== "success") return;
  // Preview may be disabled. An entirely skipped distribution is not a baseline.
  const { jobs } = api(`actions/runs/${run.id}/jobs?per_page=100`);
  if (jobs.some(job => job.conclusion === "success" && job.head_sha === run.head_sha &&
    job.name.endsWith("/ Check Git compatibility scope"))) return run.head_sha;
}

export function compatibilityRequired({ event, branch, revision, prBase, api, cwd }) {
  try {
    let base;
    if (event === "pull_request") base = prBase;
    else if (event === "push" && ["main", "preview"].includes(branch)) base = lastSuccessfulPush(branch, api);
    const oid = /^[0-9a-f]{40}$/;
    if (!oid.test(base) || !oid.test(revision) || base === revision) return true;
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("merge-base", "--is-ancestor", base, revision);
    // Include both paths of a rename. NUL separation keeps unusual filenames intact.
    const paths = git("diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", base, revision, "--");
    if (!paths.endsWith("\0")) return true;
    const frontendOrDocs = /^(?:app\/(?:src|public|assets|mockups)\/|app\/index\.html$|docs\/|(?:README|SECURITY)\.md$)/;
    return paths.slice(0, -1).split("\0").some(path => !frontendOrDocs.test(path));
  } catch {
    console.log("Could not verify the comparison base or changed paths. Running all Git checks.");
    return true;
  }
}

if (import.meta.main) {
  const env = process.env;
  const required = compatibilityRequired({
    event: env.GITHUB_EVENT_NAME, branch: env.GITHUB_REF_NAME, revision: env.REVISION, prBase: env.PR_BASE,
    api: path => JSON.parse(execFileSync("gh", ["api", `repos/${env.GITHUB_REPOSITORY}/${path}`], { encoding: "utf8" })),
  });
  console.log(required ? "Running the full Git matrix." : "Only frontend or documentation changes. Skipping the Git matrix.");
  appendFileSync(env.GITHUB_OUTPUT, `required=${required}\n`);
}
