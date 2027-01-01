<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/code-dark.png">
    <img src="docs/images/code-light.png" width="640" alt="Oxbow. Your code is half the story. Oxbow tells the other half: commits, branches, history.">
  </picture>
</p>

<p align="center">
  <strong>Oxbow — a free Git client for macOS, Windows and Linux.</strong><br>
  Review every change. Understand your history. Recover from mistakes.
</p>

<p align="center"><a href="https://github.com/MrFreeZZZ/oxbow/releases/latest">Download Oxbow</a> · <a href="#compare-branches-and-commits">Compare branches</a> · <a href="#resolve-conflicts">Resolve conflicts</a> · <a href="#find-a-lost-commit">Find a lost commit</a> · <a href="#work-with-individual-files-in-a-stash">Work with stashes</a> · <a href="#make-oxbow-yours">Make Oxbow yours</a></p>

<p align="center">
  <img src="docs/images/history.png" width="100%" alt="History in the Payments project with the retry.ts diff beside an expanded commit and two merges into main">
</p>

<p align="center"><sub>The highlighted commit adds retries for HTTP 429 responses. Select <code>retry.test.ts</code> in the same tree to see the test.</sub></p>

## Browse changed files right in History

Click a commit or **Uncommitted changes** to expand its files in the graph. Keep several commits open to follow a change across revisions. Select a file to see its diff, or choose **Open Changes** to review all the files together.

Use **File List View** to switch between a list and a folder tree. In the History example, enter `tests/` in **Filter files** to find `retry.test.ts`. If the field is hidden, click the magnifying glass. **File Filters** narrows the list by change type or extension and can hide generated files and lock files.

<p align="center">
  <img src="docs/images/file-filters.png" width="100%" alt="History filtered to tests/ with File Filters open and the new HTTP 429 test highlighted in retry.test.ts">
</p>

### Review the diff

Choose **Unified** for one column or **Side by Side** for two. Expand the lines around a change or click **Show All** to read the whole file. **Hide Unchanged** folds the extra lines again.

In History, Compare and File History, use **Text** to ignore whitespace, timestamps or UUIDs when comparing committed versions. **Normalize JSON** makes it easier to spot changes when keys move. Select **Original** to see what the filters hid. These filters leave your files and patches unchanged.

<p align="center">
  <img src="docs/images/review-diff.png" width="100%" alt="Side by Side diff of retry.ts and retry.test.ts with the Text menu open to JSON, timestamp, UUID and whitespace filters">
</p>

### Trace a change

Right-click a commit and choose **Browse Files at This Commit**. Switch to **Content** to find text such as `canRetry` in that revision. Use **File History** to compare versions of a file and **Blame** to see who last changed a line.

<p align="center">
  <img src="docs/images/trace-change.png" width="100%" alt="Content search at commit 5c797c1 finds canRetry in retry.ts and four matches in retry.test.ts">
</p>

If you know when a bug was absent and when it appeared, start **Bisect** with those two commits. Mark each revision **Good** or **Bad**, or **Skip** one you can’t test.

### Save commits, branches and files

Click the star beside a commit, branch or file in a commit to save it. Choose **Add note…** in the notification, or open **Favorites** under **Workspace** to search your notes and review changes. Use **Add** there to pick a file from the current branch.

Linked worktrees share favorites. A separate clone has its own list. Oxbow stores your notes locally on this device, outside Git, without encrypting them. Removing a repository from Recents keeps its favorites. Use **Clear Favorites…** to remove them from all linked worktrees.

If a branch disappears, a path is missing from the current branch or a commit leaves the history, the note stays in **Favorites**. Select **Unavailable** to find the entry. Use **Relink** to choose a replacement and keep the note and original date. A favorite does not prevent Git from pruning an unreachable commit.

## Security

If Oxbow asks whether you trust a repository, choose **Open Restricted** to disable the listed hooks and settings. Your own Git settings still apply. By default, Oxbow shows the Git command before a risky operation so you can review it before confirming.

<p align="center">
  <img src="docs/images/security.png" width="100%" alt="Repository trust dialog for checkout-tools showing core.hooksPath and the Open Restricted option">
</p>

Report vulnerabilities privately using the process in the [security policy](SECURITY.md).

### Check for secrets before committing

By default, Oxbow checks added lines for tokens, private keys and passwords before committing. If it finds a possible secret, it stops the commit and shows the file, line number and type of secret. The warning masks the values.

<p align="center">
  <img src="docs/images/secrets-check.png" width="100%" alt="Oxbow stopped the commit after flagging a Stripe key and a webhook signing secret on lines 2 and 3 of config/payments.env">
</p>

Choose **Unstage File** to leave `config/payments.env` out of this commit. Your edits and commit message are kept, and `retry.ts` stays staged. Remove any real secrets before staging the file again.

Review the diff too. The check can miss secrets and does not scan existing history. While the check is enabled, an added line over 8 MiB blocks the commit.

Add your own patterns in **Settings → Safety & Recovery → Secrets Check**. You can add up to 256 patterns of 2,048 UTF-8 bytes each, with up to 64 wildcards per name pattern.

## Work with repositories

Clone or create repositories, publish them on GitHub or GitLab, and open worktrees in separate windows.

Group related tabs into projects alongside individual tabs. Above, **Payments** and **Store** each contain two repositories, and **atlas-web** is a separate tab. Use Ctrl+Tab to switch tabs or ⌘1–⌘9 on macOS and Ctrl+1–Ctrl+9 on Windows and Linux to jump to a tab.

Click a branch in the sidebar to locate its tip. Double-click a local branch to check it out.

Double-click a branch under **Remotes** to work on it locally. Expand **Tracked locally** to see branches that already have a local tracking branch. Oxbow switches to that branch, even if its name differs. If several branches track it, choose one from the menu.

If no branch tracks it, Oxbow looks for a local branch with the same name and warns you if it tracks a different upstream. If there’s no local match, choose **Create and Switch** to create a tracking branch and check it out.

<p align="center">
  <img src="docs/images/repositories.png" width="100%" alt="Tracked locally expanded under origin and a preview of the command to create feature/retries from origin/feature/retries">
</p>

Oxbow protects `main`, `master` and the production branch by default. Use **Revert** to undo a published change on a protected branch.

### Prepare a commit

Stage a file, a hunk or individual lines. Use changelists to group related edits.

In **Uncommitted changes**, click **Commit…** or press Command+Shift+Enter on macOS or Ctrl+Shift+Enter on Windows and Linux. **Stage Selected** stages the visible files you checked. **Stage Shown** stages every visible file in the group.

A filter can hide staged changes without removing them from the commit. Choose **Show All** to reveal them. Click the file names at the bottom of the commit form to review the diff.

<p align="center">
  <img src="docs/images/prepare-commit.png" width="100%" alt="Commit form with retry.ts and retry.test.ts staged for the HTTP 502 change and server.ts unstaged">
</p>

If Oxbow flags a possible secret, [review the warning](#check-for-secrets-before-committing) before trying again.

**Commit & Push…** creates a local commit and opens the Push or Publish confirmation. Review the outgoing changes before sending them. Cancel to keep the commit local.

### Share changes and review code

- Export a commit with **Patches → Save as Patch…** or use **Apply Patches…** to bring changes into your repository.
- Reorder, split or squash commits across a stack of branches. Preview conflicts and check which branches would need a force push before rewriting them.
- Review GitHub pull requests and GitLab merge requests alongside diffs, comments and CI status. Mark files as viewed, draft a review or use **Apply Suggestion**.
- Open **Actions** or **Pipelines** to inspect jobs, search logs and download artifacts. Before starting, retrying or canceling a run, check the project and branch or tag. Avoid entering secrets in workflow inputs or pipeline variables.

<p align="center">
  <img src="docs/images/patches.png" width="100%" alt="The Patches submenu for commit 5c797c1 offers Save as Patch and Apply Patches">
</p>

## Compare branches and commits

Open **Custom Comparison** next to **New Branch**. Choose a branch, tag or commit for **Base** and **Compare**, then click **Compare**. Search by message, author, email or SHA. **Recent Comparisons** lets you reopen the last five comparisons for this working directory.

<p align="center">
  <img src="docs/images/custom-comparison.png" width="100%" alt="Custom Comparison with notes as Base, main as Compare and five entries under Recent Comparisons">
</p>

To compare two commits in **History**, select the starting commit, then right-click the other and choose **Compare with… → Selected Commit**.

<p align="center">
  <img src="docs/images/compare.png" width="100%" alt="Tip to Tip comparison from notes to main, with both commits expanded and the retry.ts diff open">
</p>

<p align="center"><sub>The commit on <code>notes</code> added <code>notes.ts</code>. The comparison shows a deletion because it runs from <code>notes</code> to <code>main</code>, where the file doesn’t exist.</sub></p>

- **Tip to Tip**, the default, compares the two snapshots directly. Here, **File changes** lists three files, including `notes.ts`.
- **From Common Ancestor** shows what the **Compare** side changed since the branches split. Here, only `retry.ts` and `retry.test.ts` remain in **File changes**.

Expand a commit under **Only on main** or **Only on notes** to inspect its files alongside the combined list. Press **Esc** to return to the graph.

Choose **Working Copy** on the right to compare the base with tracked files on disk (**All Changes**) or the staged versions (**Staged Only**). If the base differs from HEAD, both views can also include committed changes. All Changes includes conflict markers. Staged Only lists unresolved paths separately and excludes them from the diff.

Comparisons that include a branch or the working copy update automatically. Use **Pause Updates** to hold the current diff while you read. Refresh once to see new changes or choose **Resume Updates**.

## Resolve conflicts

When Git stops for conflicts during a merge, rebase, cherry-pick or revert, open **Resolve Conflicts**. If the file opens with conflict markers, click **Choose from Sides** to see both versions alongside **Result**.

Click an arrow to take a whole block. To keep only certain lines, check them before clicking the arrow, then choose **Mark Block Resolved**. Open **Base** to compare either side with the common ancestor.

<p align="center">
  <img src="docs/images/conflicts.png" width="100%" alt="Resolve Conflicts in retry.ts with main on the left, the result in the middle and feature/backoff on the right">
</p>

<p align="center"><sub>The result already includes the retry policy from <code>feature/backoff</code>. In the next conflict, only <code>main</code> retries HTTP 429 responses.</sub></p>

Use **Review Result** to check your draft. Once you’ve resolved every block in the file, choose **Save and Stage**. For binary files, choose a whole version. Finish the operation when all files are resolved, or abort it.

## Before and after a hard reset

Before a hard reset, the confirmation shows how many commits will leave the branch and warns about uncommitted files. Review the Git command and select **Create a backup branch** to keep the original tip. Save uncommitted changes separately.

<p align="center">
  <img src="docs/images/confirm.png" width="100%" alt="Hard reset confirmation for feature/retries with three commits at risk, one uncommitted file and an optional backup branch">
</p>

If the reset was a mistake, **Undo** in the notification or **Operation Log** lets you review the commands that will restore the branch, staging area and working files.

<p align="center">
  <img src="docs/images/undo.png" width="100%" alt="Undo preview showing how Oxbow will return feature/retries to 03a89fa and restore the index and working files">
</p>

You can also create a backup branch before a rebase, a stack rewrite or the deletion of a branch with unique commits. A backup of a stack keeps the tip of its top branch.

### What Undo can recover

Undo can recover discarded changes, deleted branches and dropped stashes, and reverse supported local merges and rebases. It can’t reverse remote changes or arbitrary scripts. Finish or abort an operation before using **Undo** or **Restore**.

Undo excludes all ignored files and any untracked file over 50 MiB. It can’t reopen a stopped operation, recreate unresolved conflicts or restore Git’s record of past conflict resolutions. Open **Saved Files** and use **Save As…** to recover an available copy.

<p align="center">
  <img src="docs/images/saved-files.png" width="100%" alt="Saved Files before the hard reset with tests/delay.test.ts open and Save As available">
</p>

Undo history defaults to 30 days. Git can remove objects sooner. **Local History** also records eligible saves from other editors while the repository is open. By default, it keeps files up to 1 MiB for seven days, with a 256 MiB limit per worktree. Adjust both history periods in **Settings → Safety & Recovery**.

## Find a lost commit

A hard reset moved `feature/retries` back three commits, from `03a89fa` to `5c797c1`. Open **Operation Log** in the sidebar. Use [Git Reflog](#keep-the-commits-with-git-reflog) to keep the commits on a new branch, or [Oxbow](#review-a-step-in-oxbow) to review and reverse a local action. If neither log has the work, try [Deep Recovery](#search-local-objects-with-deep-recovery).

<p align="center">
  <img src="docs/images/lost-commit.png" width="100%" alt="Operation Log shows that the hard reset moved feature/retries from 03a89fa to 5c797c1">
</p>

### Keep the commits with Git Reflog

**Git Reflog** also shows moves made in a terminal or another Git client. Start with **Lost only** to find the newest lost commit in a chain. Turn the filter off to see each move, as shown below.

Expand a row and inspect **Changes**. To keep all three commits, choose **Create Branch…** on `03a89fa`. Enter a name and leave **Switch to the new branch** off to stay on your current branch.

<p align="center">
  <img src="docs/images/reflog.png" width="100%" alt="Git Reflog filtered to today’s local branch moves, with three lost commits and Create Branch at 03a89fa">
</p>

<p align="center"><sub>Creating <code>feature/recovered-retries</code> at <code>03a89fa</code> keeps all three commits. The checked-out branch stays at <code>5c797c1</code>.</sub></p>

The expiry date is an estimate. Recover important work before running Git cleanup.

### Review a step in Oxbow

On the **Oxbow** tab, expand an operation to see what changed. **Undo…** returns to the state before the latest step. **Restore to Here…** returns to the state after an older step and undoes every later step, including those hidden by filters.

Use **Compare with Now** to check what would change, or open **Saved Files** to recover individual files without restoring the whole repository.

<p align="center">
  <img src="docs/images/operation-log.png" width="100%" alt="Operation Log at commit 03a89fa showing three later steps that Restore to Here would undo">
</p>

<p align="center"><sub>Restoring to <code>03a89fa</code> would undo three steps, including the creation of <code>feature/recovered-retries</code>. To recover just the staged test, open <strong>Saved Files</strong> on the Stage row.</sub></p>

### Search local objects with Deep Recovery

If the logs don’t contain the work, choose **Deep Recovery → Scan**. The scan runs on demand, can be stopped and leaves your files and branches untouched. It can only find objects Git still stores locally.

- **Commits** lets you preview a commit and create a branch at it.
- **Stashes** lists likely deleted stashes. **Restore Stash…** puts one back in the stash list so you can review it before applying it.
- **Files** can find content you staged but never committed. Narrow the results by size or type part of a Git object ID. **View as Tree** groups objects by the first two characters of their IDs. Preview and copy small UTF-8 files or use **Save As…** to export the original bytes.

<p align="center">
  <img src="docs/images/deep-recovery.png" width="100%" alt="Deep Recovery preview of an unnamed test file under the 2d object ID prefix, with Copy Contents and Save As">
</p>

<p align="center"><sub>Git kept the test code without its filename. The <code>2d</code> folder comes from the object ID. Check the preview and choose a name when you save the file.</sub></p>

## Work with individual files in a stash

Open **Stashes** and search by message, branch or filename. Expand a stash and use **Filter files** to narrow just that stash by path, file type or change type. Click a file for its diff or use **Open Changes** on the stash to review everything together.

Use the checkboxes or **Shift+Space** to select files for **Stash Actions**. Checked files stay selected even when a filter hides them. Clear the filter to review the full selection before applying it.

<p align="center">
  <img src="docs/images/stashes.png" width="100%" alt="Stash Actions offers Apply and Export for retry.ts and retry.test.ts while server.ts stays unchecked">
</p>

Choose **Apply 2 Selected Files…** to bring back the retry logic for HTTP 502 responses and its test. Both changes must apply cleanly. The full stash, your staged changes and `server.ts` stay as they are. **Export 2 Selected Files as Patch…** saves the same selection in one patch.

Right-click a modified file and choose **Compare with Working Copy** to check your local edits first. **Take Stashed Version…** replaces the entire file and overwrites unstaged edits to it.

You can also rename a stash or remove selected files from it. Undoing either of those edits in **Operation Log** changes only the stash list.

Finish or abort any Git operation and resolve conflicts before applying or removing selected files, renaming a stash or taking a stashed version.

## Make Oxbow yours

Open **Settings → Appearance → Fonts & Spacing** or search for `font size` to adjust code and terminal text. Choose **Diff → Text Filters** to manage custom filters. Choose **Changed** to see settings you’ve saved. Use the gear beside a setting to check its default or choose **Reset Setting**.

<p align="center">
  <img src="docs/images/settings-general.png" width="940" alt="General settings with grouped sidebar navigation, the Changed filter, startup options and repository tabs">
</p>

### Color themes and backgrounds

Choose a theme and background in **Settings → Appearance**. The screenshot below shows **WebStorm Darker** with the **Horizon** background.

- Open **Theme** or run **Color Theme** from the command palette. Use the arrow keys to preview themes, then press Enter to apply one or Escape to cancel. Turn on **Detect system color mode** to choose separate light and dark themes.
- Choose **Browse Additional Color Themes…** to search [Open VSX](https://open-vsx.org/). **Import Theme…** accepts a VSIX package, a JSON or JSONC file, or an installed VS Code extension. Oxbow imports colors without running extension code.
- Under **Background**, pick one of six designs, select **None** for a plain window or use **Choose Image…** for your own JPEG, PNG or WebP file. Adjust **Intensity** and **Sidebar transparency** independently.

<p align="center">
  <img src="docs/images/settings-appearance.png" width="940" alt="Appearance settings with WebStorm Darker and Horizon selected, six background previews, repository tag colors and separate intensity and sidebar transparency sliders">
</p>

## Downloads and updates

Install Git and choose a package from the **Download** table in the [latest release](https://github.com/MrFreeZZZ/oxbow/releases/latest). Oxbow uses your existing Git credentials and SSH setup.

- **macOS:** Open the `.dmg` for Apple Silicon (`aarch64`) or Intel (`x86_64`) and drag Oxbow to Applications. The app is signed with Developer ID and notarized by Apple. ZIP archives are also available under Assets.
- **Linux x64:** `.AppImage` or `.deb`.
- **Windows x64:** `-setup.exe`. Oxbow requires Git for Windows 2.34 or later. The installer ships without an Authenticode signature.

In **Settings → General → Updates**, select **Check Now**. On macOS and Windows, or if you use the Linux AppImage, choose **Download Update** to update in the app. For a Linux `.deb` installation, download the new package from the release page.

On macOS Apple Silicon, **Update channel** lets you switch between Release and Preview. Confirming a switch installs the latest build from that channel, even if it’s older than your current version.

<p align="center">
  <img src="docs/images/settings-updates.png" width="940" alt="Updates settings on Apple Silicon with Check Now, automatic checks and the Preview update channel">
</p>

Oxbow includes `THIRD-PARTY-NOTICES.txt` with [third-party credits](THIRD-PARTY-NOTICES.txt), dependency licenses and links to source archives.

Copyright (c) 2026 Alexander Marin. All rights reserved.
