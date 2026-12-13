<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/name-dark.png">
    <img src="docs/images/name-light.png" width="220" alt="Oxbow">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/code-dark.png">
    <img src="docs/images/code-light.png" width="640" alt="Your code is half the story. Oxbow tells the other half: commits, branches, history.">
  </picture>
</p>

<p align="center">
  A fast, modern desktop Git client.<br>
  Open changed files right in the commit graph, stage the lines you want, and see the Git command before a risky operation runs.
</p>

<p align="center"><a href="https://github.com/MrFreeZZZ/oxbow/releases/latest">Download Oxbow</a> for macOS, Linux and Windows</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/history-dark.png">
    <img src="docs/images/history-light.png" width="100%" alt="Oxbow History with an expanded commit file tree, its selected file’s diff, and branches that split from and merge back into main">
  </picture>
</p>

<p align="center"><sub>Open a commit’s file tree and click a file to see its diff beside the graph, with branch points and merges still in view.</sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/autumn-dark.png">
    <img src="docs/images/autumn-light.png" width="100%" alt="Oxbow with an expanded working copy file list above branch points and merges, beside the commit form and a staged diff over the Autumn background">
  </picture>
</p>

<p align="center"><sub>Keep staged, unstaged and untracked files in view while you review a diff and write your commit message. The Autumn background is available in Settings → Appearance.</sub></p>

Oxbow brings the commit graph, diffs, code review and recovery into one window. It reads commits and diffs in the app to keep large histories responsive. Fetch, push and rebase use your system Git, SSH and credentials. Oxbow’s trust and hook settings govern when repository hooks can run.

## Browse changed files right in History

Click a commit or **Uncommitted changes** to see its files right beneath it in the graph. Keep several lists open and jump from a file in one commit to a file in another with a click. The diff follows your selection. Click a pinned file list header to return to the start of the list and keep the selected file.

In **File List View**, choose **View as List** to scan filenames or **View as Tree** to browse collapsible folders. Use **Filter files** to narrow a long list by filename or path. File icons, change badges and line counts let you see what changed at a glance.

Stage or unstage files from their rows in **Uncommitted changes**. Use **Hide Diff** to give the graph and its file lists the whole width, or **Hide Graph** to focus on the diff. **Collapse All File Lists** folds every open list and keeps the selected diff in view.

Expand unchanged lines around a hunk when you need more context. Use **Show All** in a file’s diff header to reveal its hidden context and keep your place in the diff, or **Hide Unchanged** to fold that context again.

## What you can do

**Switch between repositories.** Open a recent or local repository in a tab, and drag tabs to reorder them. Ctrl+Tab goes to the next tab and Ctrl+Shift+Tab to the previous one. Change either in **Settings → Keyboard Shortcuts → Tabs**. Hold Command on macOS or Ctrl on Windows and Linux to see the numbers on the first nine visible repository tabs. Press that key with 1–9 to select a tab. The numbered shortcuts are fixed. When you switch back, Oxbow returns you to the same screen and place in History, with your commit draft. Closing Oxbow Home returns you to the last selected repository. Worktrees can open in their own windows. Turn off **Show repository tabs** in **Settings → General → Windows** to use one repository per window.

With reopening enabled, Oxbow restores the main window’s tab order and loads the selected repository first. A folder passed at launch takes priority and the saved tabs keep their order.

Right-click a repository tab to color its folder icon. Tags stay with each working folder, including linked worktrees. To edit the palette, choose **Customize Folder Tags…** from the tab menu.

**Group tabs into projects.** A project is a named run of neighboring repository tabs. Click its label to collapse or expand the group; the strip keeps its height, and an expanded group draws a colored line under its tabs. The color comes from the folder-tag palette, and folder tags stay on the tabs. Right-click the label to rename the project, pick a color, open a repository into it, ungroup the tabs, close it, or delete it. Add a tab from the tab’s menu, or drag it into the group; drag the label to move the whole project. **Close Project** keeps the saved group. Open it again from **Projects** in the repository menu. If it is already open, Oxbow shows the window that has it. Closing the last tab of an open project removes the saved group. One tab belongs to one project, and Oxbow Home stays outside projects.

**Follow the history.** The trunk of the graph is the production branch: `main` or `master`, unless you choose another in **Settings → This Repository → Branches**. The checked-out branch takes the left column down to the commit it forked from, and the trunk stays on the left when that branch is the one checked out. Every other branch keeps its own column and a stable color for as long as its line runs. Yellow is reserved for tags. A thin outer ring in the color of the commit's line marks a merge or a branch point. A commit that is both also has a small light center. Dashed lines show commits the remote does not have yet, with a thin hollow dot for ordinary commits. Compare branches and commits or search history and changed code. Back and Forward return you to the same place in History.

The **Branches** sidebar shows how far local branches are ahead of or behind their upstreams. Double-click a local branch to check it out.

**Trace a file.** Use **Browse Files at This Commit** to open the full tree at a revision, filter it by path and read files with syntax highlighting. Compare a file with the working copy or save a copy of that revision. In **File History**, use **Select for Compare** and **Compare with Selected** to compare two committed versions. **Blame** shows which commit last changed each line.

**Shape the commit.** Stage by file, hunk or line. Amend replaces the last commit. Changelists group files and runs of lines, then commit them from an index of their own. Start a message from Git’s `commit.template` and return to your draft when you reopen the working folder. Oxbow checks staged lines for secrets by default and runs the repository’s configured commit checks. View diffs side by side or in one column, see line endings when available, and copy selected code in one click. Oxbow remembers the History layout across tabs and restarts.

In **Uncommitted changes**, open the commit form with **Commit…** or its default shortcut, Command+Shift+Enter on macOS and Ctrl+Shift+Enter on Windows and Linux. Choose staged changes, a changelist or **Without Changes** from **What to commit**. In the full-width diff, review and stage changes by section.

**Step back.** A confirmation for a risky action explains the effect and shows the exact Git command. The Console and Activity show what ran. When a Git error offers **Open in Console**, it takes you to the corresponding entry. The Operation Log records supported local actions and can undo them, including commits, rebases, merges, deleted branches, dropped stashes, hard resets and discards. Lost commits and the other ways back are described below.

**Edit a stack.** Branches built one on another are rewritten together. Reorder, reword, edit, squash, fixup or drop commits, move a commit into another branch of the stack, split one commit into two, or move the stack onto the newest commit of the trunk. Before anything runs, Oxbow replays the plan and reports the first conflict, commits that would become empty, and which branches would need a force push. Every branch of the stack moves with its commits.

**Review on GitHub and GitLab.** Sign in to GitHub, or connect GitLab with a personal access token. A pull request and a merge request open on the same screen: the diff, comments, CI status and a draft review. Mark files viewed. Apply Suggestion puts the suggested lines in place of the ones the comment is on.

GitLab integration has automated tests against a local test server. Live GitLab validation is pending.

**Find the breaking commit.** Bisect starts from a commit that worked and one that is broken. Good and Bad narrow the remaining range; Skip moves past a commit you cannot test. Bisect finds the first bad commit, or reports several possible commits if skipped ones prevent a single answer. Git keeps the bisect, so one started in a terminal shows here too.

**Keep the rest in one window.** Merge, rebase, cherry-pick and revert, and resolve conflicts in a three-way editor. Pull, push and fetch, with an explanation when a remote refuses. Clone a repository or initialize one. Publish a branch, or the repository itself, to GitHub or GitLab. Create a worktree and open it on its own. Create, delete and push tags. Stash what is staged, or a hunk or selected lines of a file; everything else stays, and Stashes brings it back. Save commits as patch files, or apply them: a mailbox of patches becomes commits, and a plain diff goes into the files uncommitted. Git LFS files are shown as pointers and downloaded into place when git-lfs is available; a tracking rule is written into `.gitattributes`. A submodule can be cloned, opened, updated to the commit this repository records, or pulled to the latest commit of the branch it follows. Open a file from its diff, or open the current checkout in your editor using the code button in the repository toolbar. Enable the button in **Settings → General → Windows**. Open the repository in a terminal from the sidebar. Choose your editor and terminal in **Settings → External Tools**. Run your own commands with live output and a Stop button. A repository does not run its own programs until you trust it. Recent repositories are in the same app.

**Shared rules.** Protected branches, by default `main`, `master` and the production branch, are never force-pushed. Commits a remote already has are not rewritten on them: Amend, Edit Stack, rebase and reset leave those commits, and Revert undoes one. Commits not pushed yet stay editable. Change the list in **Settings → This Repository → Branches**. Shared files such as `.gitignore`, `.gitattributes`, `.mailmap` and `CODEOWNERS` are edited in Settings, checked as they are typed, and saved into the working copy so they show up in Changes.

## Why Oxbow

- Fast where you spend the time: history, the graph and diffs.
- Modern and calm: one window, a command palette, shortcuts, light and dark themes.
- Precise: a risky change shows your git command before it runs.
- Recoverable: lost commits stay findable, and a supported local mistake can be undone. The limit is stated.
- Careful: a repository does not run its own programs until you trust it.

## Make Oxbow yours

Open **Settings** and search for `font size` to find the controls for code and terminal text. Oxbow highlights matching words. Click a result heading to jump to that group, then use **Back** and **Forward** to return to your place in each section.

A dot marks a setting or group saved in `settings.json`, even if the file explicitly lists the default value. Select **Changed** to see just those settings. You can narrow the list further by typing in the search field.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-general-dark.png">
    <img src="docs/images/settings-general-light.png" width="940" alt="General settings with grouped sidebar navigation, the Changed filter and a dot beside Show Open in Editor button">
  </picture>
</p>

**General** covers startup, repository tabs, updates and Git tips. Under **Git & Accounts**, manage sign-ins, branch defaults, confirmations and recovery. **Tools** lets you choose an editor and terminal and add custom commands. Under **This Repository**, select the repository name to configure its production branch, protected branches and commit checks.

In **Appearance**, keep **Detect system color mode** on to remember a theme for each system mode. The defaults are Light 2026 and Dark 2026. Turn detection off to use one theme in both modes. Click **Preview** next to **Theme** to see a sample diff, or next to **Notifications** to try the current style and position. The swatches beside **Branch palette** reflect your theme and background. **Repository Tab Tags → Customize…** lets you rename tags and change their colors.

Choose the diff layout and code font in **Diff & Text**. Shiki applies the theme’s syntax colors in diffs, Browse Files, Blame and code editors. In **Keyboard Shortcuts**, search by command name or use **Record Keys** to find the command assigned to a key combination.

Open the gear menu beside an Oxbow setting or group to see its default. Choose **Reset Setting** to restore it. Oxbow asks before resetting a customized list such as branch prefixes or keyboard shortcuts.

If `settings.json` changes on disk while you edit it in Oxbow, **Save** reports the conflict and keeps your edits in the editor. **Save** stays off while the JSON has an error.

## Find a lost commit

Open **Operation Log → Git Reflog** to find commits left behind by a reset, rebase or deleted branch. **Show All Moves** includes repeated visits to a commit. Filter by action or by local logs of HEAD, local branches and remote-tracking branches. You can also search by SHA, author or message. A remote-tracking log can only show updates this copy of the repository observed.

Select a lost commit to inspect its changes, compare it with HEAD or cherry-pick it. **Create Branch…** keeps the original commit and its ancestors without moving HEAD. The estimated expiry date uses the earlier of the two Git retention limits for that log entry, including any branch-specific rules. Git can expire entries and prune unreachable objects at different times. Recover important work before running cleanup.

If the logs have no record of the work, choose **Operation Log → Deep Recovery → Scan**. The scan runs on demand and can be stopped. It searches local Git objects without modifying your files or branches.

- **Commits** lets you preview a commit and create a branch at it.
- **Stashes** lists likely deleted stashes. **Restore Stash…** puts one back in the stash list. Review it there before applying it.
- **Files** can find content you staged but never committed. Git may have kept the bytes without the original name. Preview and copy small UTF-8 files or use **Save As…** to export the original bytes.

**Fix a Mistake** links to recovery views for lost commits, deleted branches and stashes, missing uncommitted changes and force-pushed branches. It also walks you through these fixes with the Git commands visible before they run.

- I committed to the wrong branch
- I forgot a file in the last commit
- Undo the last commit, and keep its changes
- Undo a commit that is already pushed, by adding a commit that reverses it
- Save work from a detached HEAD, including commits no branch has any more

If the damage is a file rather than a commit, **Local History** keeps eligible saves from any editor while the repository is open. A version from between commits can be compared and restored. If a merge, rebase, cherry-pick or revert stops, finish it in the conflict editor or abort it. Undo is not available while that operation is still in progress. After it, the Operation Log can still bring the repository back, within the limits below.

## Recovery, with the details visible

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/confirm-dark.png">
    <img src="docs/images/confirm-light.png" width="720" alt="Oxbow explaining a hard reset and showing the exact Git command before confirmation">
  </picture>
</p>

<p align="center"><sub>Before a hard reset, Oxbow shows what will be discarded and the command it plans to run.</sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/undo-dark.png">
    <img src="docs/images/undo-light.png" width="720" alt="Oxbow explaining how it will undo a supported hard reset and showing the restore commands">
  </picture>
</p>

<p align="center"><sub>For a supported action, Undo shows how the local repository will be restored.</sub></p>

Before a hard reset, rebase, stack rewrite or deletion of a branch with unique commits, you can select **Create a backup branch**. It keeps the original branch tip, including the top of a stack for stack edits. Save uncommitted changes separately. Oxbow recognizes backup branches by their generated names and excludes them from automatic stack updates. When a rebase could move a backup, Oxbow turns off Git’s automatic ref updates for that rebase.

Force pushes from Oxbow check the expected remote commit for each branch, even if a background fetch has run since the preview. Pushing several branches of a stack together requires a server that supports atomic pushes. If any branch is rejected, none of them change.

Undo covers supported local actions, not remote changes or arbitrary custom scripts. Conflict
resolution cannot be undone as a conflict: snapshots do not preserve unmerged index stages,
operation metadata or Git's shared rerere cache. The Operation Log can still expose saved file
copies through **Compare with Now → Browse Saved Files → Save As**. Save a copy before replacing
current files. Undo and Restore are unavailable while a Git operation is in progress.

Undo history is kept for 30 days by default. Git can expire the objects sooner. Files Oxbow moves aside stay for 30 days. Local History keeps eligible files up to 1 MiB for seven days by default, with a 256 MiB limit per worktree. Both history retention periods are configurable. Local History captures saves only while the repository is open.

## Downloads and updates

Choose a package from the [latest Release](https://github.com/MrFreeZZZ/oxbow/releases/latest).

- **macOS:** `.zip` for Apple Silicon (`aarch64`) or Intel (`x86_64`). The app uses ad-hoc signing and ships without notarization.
- **Linux x64:** `.AppImage` or `.deb`.
- **Windows x64:** `-setup.exe`. The installer ships without an Authenticode signature.

Update packages carry a separate signature. In **Settings → General → Updates**, **Check Now** offers newer builds. The macOS app, Linux AppImage and Windows installer support in-app updates. For a Linux `.deb` installation, use the release page to get the new package.

On macOS Apple Silicon, choose Release or Preview in **Update channel**. **Switch to Release** or **Switch to Preview** installs the latest build from the selected channel after confirmation, even when its version is older than the installed one.

## Security

Report vulnerabilities privately using the process in the [security policy](SECURITY.md).

## Development and releases

Development branches start from `preview` and target it with pull requests. `main` is reserved
for releases. Merge a validated `preview`, `release/*` or `hotfix/*` branch through a pull
request. Run `git fetch origin` and check out the merged commit. Authenticate the GitHub CLI (`gh`)
and run `node scripts/release.mjs prepare planned` or `node scripts/release.mjs prepare hotfix`
to calculate the next `vYYYY.N.P` tag from the latest published Release. Tag the merged commit
with the calculated version.
The version calculation treats the last `v0.1.N` release, `v0.1.750`, as `2026.8.0`.
Urgent `hotfix/*` branches start from `main`. Merge their fixes back into `preview` as well.
Keep release merges as merge commits so both long-lived branches retain their shared history.
The English release notes and changelog require approval before publication. The approved text
goes in both the GitHub release body and `latest.json`’s `notes` field.

CI checks pull requests and pushes to `main` on Linux. A manual run also builds packages for all
four release targets and runs the macOS tests. Pushes to `preview` run Preview, which checks Linux
and tests macOS before building and publishing a signed macOS Apple Silicon update.
A `vYYYY.N.P` tag runs a separate release workflow that checks the tagged commit, builds macOS
Apple Silicon and Intel, Linux x64 and Windows x64, and prepares a draft release for review.
Release commits must belong to `main`.

## Build from source

You need Rust 1.100.1 (pinned in `rust-toolchain.toml`), Node.js 26.15.0 or newer, npm 12.2.3 or newer, a system `git` and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your system.

```sh
cd app
npm ci
npm run tauri dev -- -- /path/to/repo   # omit the path to use the saved startup preference
```

From `app/`, run `npm run tauri build` to build the application bundle. On macOS, use `npm run tauri build -- --bundles app` to build just the `.app`.

From the repository root, create a demo repository in a fresh temporary directory or run the checks. The full check requires `actionlint`.

```sh
demo_dir=$(mktemp -d) && scripts/make-demo-repo.sh "$demo_dir/oxbow-demo"
scripts/check.sh      # checks applicable to changes since preview
scripts/check.sh all  # formatting, lint, type, unit and distribution checks
```

## Architecture

- `crates/oxbow-core/` — UI-independent Rust library for Git operations
- `app/src-tauri/` — Tauri 2 desktop shell, native windows and system integration
- `app/src/` — Svelte 5 and TypeScript interface
- `app/tests/` and `app/e2e/` — frontend unit tests and application acceptance scenarios

History and diffs use [gitoxide](https://github.com/GitoxideLabs/gitoxide). Oxbow uses the system
Git CLI for operations such as commit, merge and rebase. Personal commands run only when invoked
and show live output in a resizable native window that remembers its size and position.

Third-party credits are in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

Copyright (c) 2026 Alexander Marin. All rights reserved.
