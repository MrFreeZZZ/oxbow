import { git, read, repo, write } from "./fixtures.mjs";

// A repository without remotes. Substitute the provider at IPC, keeping comparison and diff local.
async function reviewFiles(page, lab, base, head) {
  const author = { login: "developer", avatarUrl: "" };
  const time = 1797200000;
  const pr = {
    number: 42, nodeId: "local-42", title: "Improve retries", state: "open", draft: false, head: "topic", headSha: head,
    headOwner: null, base: "main", baseSha: base, htmlUrl: "", body: "", author, created: time, updated: time,
    requested: [], loadIssues: [], additions: 2, deletions: 0, changedFiles: 2, commitCount: 1, commitsComplete: true,
    mergeable: true, mergeableState: "clean", mergedAt: null, mergeCommit: null, mergedBy: null, autoMerge: null,
    commits: [{ sha: head, summary: "Review", message: "Review", author: "Fixture", time, additions: 2, deletions: 0 }],
    reviews: [], checks: [], requiredApprovals: null,
    timeline: [{ kind: "thread", id: 12, node: null, path: "src/f1.txt", line: 21, startLine: null, side: "RIGHT",
      hunk: [], comments: [{ author, body: "Local comment", time }], resolved: false, outdated: false, time }],
    settings: { mergeCommit: true, squash: true, rebase: true, autoMerge: false, deleteBranchOnMerge: false, defaultBranch: "main", canPush: false },
    gitlab: lab ? { mergeStatus: "mergeable", mergeMethod: "merge", squashOption: "never", squash: false, removeSourceBranch: false,
      behind: 0, pipeline: null, diff: { baseSha: base, startSha: base, headSha: head }, lineCounts: true, reviewerIds: [] } : null,
  };
  const list = { items: [pr], issues: [] };
  const project = { remote: "origin", host: "local.invalid", path: "demo/api", webUrl: "" };
  const viewing = { viewed: ["z/last.txt", "obsolete"], dismissed: ["src/f1.txt"], pending: null };
  const responses = {
    github_repo: lab ? null : { owner: "demo", name: "api", remote: "origin" }, gitlab_projects: lab ? [project] : [],
    github_account: { login: "reviewer" }, gitlab_accounts: [{ host: project.host, username: "reviewer", version: null }],
    github_pull_statuses: [], gitlab_statuses: [], github_pulls: list, gitlab_merge_requests: { project, mergeRequests: list },
    github_pull: pr, gitlab_merge_request: pr, gitlab_fetch: { tips: { base, head }, stale: null }, pull_fetch: { tips: { base, head }, stale: null },
    github_viewing: viewing, gitlab_viewing: viewing, review_drafts: {},
  };
  let tick;
  function reply(cmd, args) {
    if (cmd === (lab ? "gitlab_set_viewed" : "github_send")) {
      tick = lab ? args : args.call;
      return null;
    }
    if (!Object.hasOwn(responses, cmd)) throw Error("Unexpected provider call " + cmd);
    return responses[cmd];
  }
  const provider = cmd => /^(github_|gitlab_|pull_fetch|review_drafts)/.test(cmd);
  const tauri = window.__TAURI_INTERNALS__;
  const port = window.webkit?.messageHandlers?.ipc;
  const post = port?.postMessage;
  const fetch = window.fetch;
  try {
    window.fetch = (input, init) => {
      const cmd = String(input).split("/").at(-1);
      if (!provider(cmd)) return fetch.call(window, input, init);
      return Promise.resolve(new Response(JSON.stringify(reply(cmd, JSON.parse(init.body))), {
        headers: { "Tauri-Response": "ok", "Content-Type": "application/json" },
      }));
    };
    if (port) port.postMessage = data => {
      const message = typeof data === "string" ? JSON.parse(data) : data;
      if (!provider(message.cmd)) return post.call(port, data);
      const result = reply(message.cmd, message.payload);
      queueMicrotask(() => tauri.runCallback(message.callback, result));
    };
    await tauri.invoke("plugin:event|emit", { event: "account-changed", payload: null });
    (await page.until(() => page.all("button.item", lab ? "Merge Request" : "Pull Request")[0], "local review")).click();
    await page.click("Files");
    const find = selector => document.querySelector('[data-file-list="pull"] ' + selector);
    const file = () => find('[data-path="src/f1.txt"]');
    await page.until(() => file()?.querySelector(".changed") && file().querySelector(".talk") &&
      page.all(".viewed-count", "1 of 2 viewed").length, "changed file, comment and full progress");
    find('[aria-label="Show file filter"]').click();
    const input = await page.until(() => find("input"));
    const trigger = find('button[aria-label="File Filters"]');
    trigger.click();
    (await page.until(() => page.all('[role=menuitemcheckbox]', "Modified")[0], "modified files")).click();
    await page.until(() => file() && !find('[data-path="z/last.txt"]'), "modified file only");
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await page.until(() => document.activeElement === trigger, "file filter focus");
    input.value = " F1.TXT ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await page.paint();
    find('[aria-label="File list view"]').click();
    await page.click("View as Tree");
    if (find('[data-path="z/last.txt"]') || !find(".progress").textContent.includes("1 of 2")) throw Error("Filtering altered review progress");
    const key = (node, key, shiftKey = false) => {
      node.focus();
      node.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    };
    key(find(".folder-name"), "ArrowDown");
    await page.until(() => document.activeElement === file(), "focus in filtered tree");
    key(file(), " ");
    await page.until(() => page.all('.files-tab .diff section[data-path="src/f1.txt"]', "Local comment").length, "thread on local diff");
    key(file(), " ", true);
    await page.until(() => tick && !find(".changed") && find(".progress").textContent.includes("2 of 2"), "mark viewed");
    if (tick.path !== "src/f1.txt" || !tick.viewed || (!lab && tick.kind !== "viewed")) throw Error("Wrong Viewed action");
    key(input, "Escape");
    await page.until(() => !input.value && !find('[data-path="z/last.txt"]') && trigger.innerText === "1", "status remains");
    key(input, "Escape");
    find('[aria-label="File list view"]').click();
    await page.click("View as List");
    await page.until(() => file()?.ariaCurrent === "true" && find('[data-path="z/last.txt"]') &&
      page.all(".viewed-count", "2 of 2 viewed").length, "full list with the same selection and progress");
  } finally {
    window.fetch = fetch;
    if (port) port.postMessage = post;
  }
}

export const reviewFileScenarios = [false, true].map(lab => ({
  name: `review files on ${lab ? "GitLab" : "GitHub"} retain Viewed progress and comments`,
  async run(ctx) {
    const dir = repo(`${ctx.dir}/review-${lab ? "mr" : "pr"}`, 1);
    git(dir, "switch", "-qc", "topic");
    write(dir, "src/f1.txt", read(dir, "src/f1.txt") + "review me\n");
    write(dir, "z/last.txt", "last\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Review");
    const app = await ctx.start(dir);
    await app.js(reviewFiles, lab, git(dir, "rev-parse", "HEAD~1"), git(dir, "rev-parse", "HEAD"));
  },
}));
