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
  A desktop Git client for macOS, Linux and Windows.<br>
  Review changes in the commit graph, compare branches, stage individual lines and recover lost commits.
</p>

<p align="center"><a href="https://github.com/MrFreeZZZ/oxbow/releases/latest">Download Oxbow</a> · <a href="#compare-branches-and-commits">Compare branches</a> · <a href="#work-with-individual-files-in-a-stash">Work with stashes</a> · <a href="#find-a-lost-commit">Find a lost commit</a> · <a href="#make-oxbow-yours">Make Oxbow yours</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/history-dark.png">
    <img src="docs/images/history-light.png" width="100%" alt="History in the Payments project with the retry.ts diff beside an expanded commit and two merges into main">
  </picture>
</p>

<p align="center"><sub>The highlighted commit adds retries for HTTP 429 responses. Select <code>retry.test.ts</code> in the same tree to see the test.</sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/horizon-dark.png">
    <img src="docs/images/horizon-light.png" width="100%" alt="Oxbow showing the working copy file list, commit graph, commit form and staged diff over the Horizon background">
  </picture>
</p>

<p align="center"><sub>Only <code>retry.ts</code> is staged. The server change and the new playbook stay out of this commit. The background is <a href="#backgrounds">Horizon</a>.</sub></p>

## Browse changed files right in History

Click a commit or **Uncommitted changes** to expand its files in the graph. Keep several commits open to follow a change across revisions. Select a file to see its diff, or choose **Open Changes** to review all the files together.

Use **File List View** to switch between a list and a folder tree. In the example above, enter `tests/` in **Filter files** to find `retry.test.ts`. If the field is hidden, click the magnifying glass. **File Filters** narrows the list by change type or extension and can hide generated files and lock files.

### Review the diff

Choose **Unified** for one column or **Side by Side** for two. Expand the lines around a change or click **Show All** to read the whole file. **Hide Unchanged** folds the extra lines again.

In History, Compare and File History, use **Text** to ignore whitespace, timestamps or UUIDs when comparing committed versions. **Normalize JSON** makes it easier to spot changes when keys move. Select **Original** to see what the filters hid. These filters leave your files and patches unchanged.

### Trace a change

Right-click a commit and choose **Browse Files at This Commit**. Switch to **Content** to find text such as `canRetry` in that revision. Use **File History** to compare versions of a file and **Blame** to see who last changed a line.

If you know when a bug was absent and when it appeared, start **Bisect** with those two commits. Mark each revision **Good** or **Bad**, or **Skip** one you can’t test.

## Compare branches and commits

Open **Custom Comparison** next to **New Branch**. Choose a branch, tag or commit for **Base** and **Compare**, then click **Compare**. Search by message, author, email or SHA. **Recent Comparisons** lets you reopen the last five comparisons for this working directory.

To compare two commits in **History**, select the starting commit, then right-click the other and choose **Compare with… → Selected Commit**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/compare-dark.png">
    <img src="docs/images/compare-light.png" width="100%" alt="Tip to Tip comparison from notes to main, with both commits expanded and the retry.ts diff open">
  </picture>
</p>

<p align="center"><sub>The commit on <code>notes</code> added <code>notes.ts</code>. The comparison shows a deletion because it runs from <code>notes</code> to <code>main</code>, where the file doesn’t exist.</sub></p>

- **Tip to Tip**, the default, compares the two snapshots directly. Here, **File changes** lists three files, including `notes.ts`.
- **From Common Ancestor** shows what the **Compare** side changed since the branches split. Here, only `retry.ts` and `retry.test.ts` remain in **File changes**.

Expand a commit under **Only on main** or **Only on notes** to inspect its files alongside the combined list. Press **Esc** to return to the graph.

Choose **Working Copy** on the right to compare the base with tracked files on disk (**All Changes**) or the staged versions (**Staged Only**). If the base differs from HEAD, both views can also include committed changes. All Changes includes conflict markers. Staged Only lists unresolved paths separately and excludes them from the diff.

Comparisons that include a branch or the working copy update automatically. Use **Pause Updates** to hold the current diff while you read. Refresh once to see new changes or choose **Resume Updates**.

## Work with repositories

Clone or create repositories, publish them on GitHub or GitLab, and open worktrees in separate windows. Group related tabs into projects like **Payments** above. Use Ctrl+Tab to switch tabs or ⌘1–⌘9 on macOS and Ctrl+1–Ctrl+9 on Windows and Linux to jump to a tab.

Click a branch in the sidebar to locate its tip. Double-click to check it out. Oxbow protects `main`, `master` and the production branch by default. Use **Revert** to undo a published change on a protected branch.

### Prepare a commit

Stage a file, a hunk or individual lines. Use changelists to group related edits. Oxbow checks staged lines for secrets by default.

In **Uncommitted changes**, click **Commit…** or press Command+Shift+Enter on macOS or Ctrl+Shift+Enter on Windows and Linux. **Stage Selected** stages checked files. **Stage Shown** stages files that match your filter. Use **Show All** to review anything the filter hides before committing.

**Commit & Push…** creates a local commit and opens the Push or Publish confirmation. Review the outgoing changes before sending them. Cancel to keep the commit local.

### Resolve conflicts

If Git stops for conflicts during a merge, rebase, cherry-pick or revert, choose **Resolve Conflicts**. For text files, use a side arrow to take a whole block. To keep only certain lines, check them before clicking the arrow, then choose **Mark Block Resolved**. Open **Base** to compare either side with the common ancestor.

Use **Review Result** to check your draft. Once you’ve resolved every block in the file, choose **Save and Stage**. For binary files, choose a whole version. Finish the operation when all files are resolved, or abort it.

### Share changes and review code

- Export a commit with **Patches → Save as Patch…** or use **Apply Patches…** to bring changes into your repository.
- Reorder, split or squash commits across a stack of branches. Preview conflicts and check which branches would need a force push before rewriting them.
- Review GitHub pull requests and GitLab merge requests alongside diffs, comments and CI status. Mark files as viewed, draft a review or use **Apply Suggestion**.
- Open **Actions** or **Pipelines** to inspect jobs, search logs and download artifacts. Before starting, retrying or canceling a run, check the project and branch or tag. Avoid entering secrets in workflow inputs or pipeline variables.

## Work with individual files in a stash

Open **Stashes** and search by message, branch or filename. Expand a stash and use **Filter files** to narrow just that stash by path, file type or change type. Click a file for its diff or use **Open Changes** on the stash to review everything together.

Use the checkboxes or **Shift+Space** to select files for **Stash Actions**. Checked files stay selected even when a filter hides them. Clear the filter to review the full selection before applying it.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/stashes-dark.png">
    <img src="docs/images/stashes-light.png" width="100%" alt="Stashes with retry.ts and retry.test.ts checked, server.ts unchecked and the retry.ts diff open">
  </picture>
</p>

Choose **Apply 2 Selected Files…** to bring back the retry logic for HTTP 502 responses and its test. Both changes must apply cleanly. The full stash, your staged changes and `server.ts` stay as they are. **Export 2 Selected Files as Patch…** saves the same selection in one patch.

Right-click a modified file and choose **Compare with Working Copy** to check your local edits first. **Take Stashed Version…** replaces the entire file and overwrites unstaged edits to it.

You can also rename a stash or remove selected files from it. Undoing either of those edits in **Operation Log** changes only the stash list.

Finish or abort any Git operation and resolve conflicts before applying or removing selected files, renaming a stash or taking a stashed version.

## Before and after a hard reset

Before a hard reset, the confirmation shows how many commits will leave the branch and warns about uncommitted files. Review the Git command and select **Create a backup branch** to keep the original tip. Save uncommitted changes separately.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/confirm-dark.png">
    <img src="docs/images/confirm-light.png" width="720" alt="Hard reset confirmation for feature/retries with three commits at risk, one uncommitted file and an optional backup branch">
  </picture>
</p>

If the reset was a mistake, **Undo** in the notification or **Operation Log** lets you review the commands that will restore the branch, staging area and working files.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/undo-dark.png">
    <img src="docs/images/undo-light.png" width="720" alt="Undo preview showing how Oxbow will return feature/retries to aa16edd and restore the index and working files">
  </picture>
</p>

You can also create a backup branch before a rebase, a stack rewrite or the deletion of a branch with unique commits. A backup of a stack keeps the tip of its top branch.

### What Undo can recover

Undo can recover discarded changes, deleted branches and dropped stashes, and reverse supported local merges and rebases. It can’t reverse remote changes or arbitrary scripts. Finish or abort an operation before using **Undo** or **Restore**.

Undo excludes all ignored files and any untracked file over 50 MiB. It can’t reopen a stopped operation, recreate unresolved conflicts or restore Git’s record of past conflict resolutions. Open **Saved Files** and use **Save As…** to recover an available copy.

Undo history defaults to 30 days. Git can remove objects sooner. **Local History** also records eligible saves from other editors while the repository is open. By default, it keeps files up to 1 MiB for seven days, with a 256 MiB limit per worktree. Adjust both history periods in **Settings → Safety & Recovery**.

## Find a lost commit

A hard reset moved `feature/retries` back three commits, from `aa16edd` to `1829fc1`. Open **Operation Log** in the sidebar. Use [Git Reflog](#keep-the-commits-with-git-reflog) to keep the commits on a new branch, or [Oxbow](#review-a-step-in-oxbow) to review and reverse a local action. If neither log has the work, try [Deep Recovery](#search-local-objects-with-deep-recovery).

### Keep the commits with Git Reflog

**Git Reflog** also shows moves made in a terminal or another Git client. Start with **Lost only** to find the newest lost commit in a chain. Turn the filter off to see each move, as shown below.

Expand a row and inspect **Changes**. To keep all three commits, choose **Create Branch…** on `aa16edd`. Enter a name and leave **Switch to the new branch** off to stay on your current branch.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/reflog-dark.png">
    <img src="docs/images/reflog-light.png" width="100%" alt="Git Reflog filtered to today’s local branch moves, with three lost commits and Create Branch at aa16edd">
  </picture>
</p>

<p align="center"><sub>Creating <code>feature/recovered-retries</code> at <code>aa16edd</code> keeps all three commits. The checked-out branch stays at <code>1829fc1</code>.</sub></p>

The expiry date is an estimate. Recover important work before running Git cleanup.

### Review a step in Oxbow

On the **Oxbow** tab, expand an operation to see what changed. **Undo…** returns to the state before the latest step. **Restore to Here…** returns to the state after an older step and undoes every later step, including those hidden by filters.

Use **Compare with Now** to check what would change, or open **Saved Files** to recover individual files without restoring the whole repository.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/operation-log-dark.png">
    <img src="docs/images/operation-log-light.png" width="100%" alt="Operation Log at commit aa16edd showing three later steps that Restore to Here would undo">
  </picture>
</p>

<p align="center"><sub>Restoring to <code>aa16edd</code> would undo three steps, including the creation of <code>feature/recovered-retries</code>. To recover just the staged test, open <strong>Saved Files</strong> on the Stage row.</sub></p>

### Search local objects with Deep Recovery

If the logs don’t contain the work, choose **Deep Recovery → Scan**. The scan runs on demand, can be stopped and leaves your files and branches untouched. It can only find objects Git still stores locally.

- **Commits** lets you preview a commit and create a branch at it.
- **Stashes** lists likely deleted stashes. **Restore Stash…** puts one back in the stash list so you can review it before applying it.
- **Files** can find content you staged but never committed. Narrow the results by size or type part of a Git object ID. **View as Tree** groups objects by the first two characters of their IDs. Preview and copy small UTF-8 files or use **Save As…** to export the original bytes.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/deep-recovery-dark.png">
    <img src="docs/images/deep-recovery-light.png" width="100%" alt="Deep Recovery preview of an unnamed test file under the d3 object ID prefix, with Copy Contents and Save As">
  </picture>
</p>

<p align="center"><sub>Git kept the test code without its filename. The <code>d3</code> folder comes from the object ID. Check the preview and choose a name when you save the file.</sub></p>

## Make Oxbow yours

Open **Settings → Appearance → Fonts & Spacing** or search for `font size` to adjust code and terminal text. Choose **Diff → Text Filters** to manage custom filters. Choose **Changed** to see settings you’ve saved. Use the gear beside a setting to check its default or choose **Reset Setting**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-general-dark.png">
    <img src="docs/images/settings-general-light.png" width="940" alt="General settings with grouped sidebar navigation, the Changed filter, startup options and repository tabs">
  </picture>
</p>

### Color themes

Open **Settings → Appearance → Theme** or run **Color Theme** from the command palette. Use the arrow keys to preview a theme, Enter to apply it or Escape to cancel. **Detect system color mode** lets you choose separate light and dark themes.

Choose **Browse Additional Color Themes…** to find themes on [Open VSX](https://open-vsx.org/). **Import Theme…** accepts a VSIX package, a JSON or JSONC theme file, or an installed VS Code extension. Oxbow imports colors without running extension code.

### Backgrounds

In **Settings → Appearance → Background**, choose a design or use **Choose Image…** for your own JPEG, PNG or WebP file. Adjust **Intensity** and **Sidebar transparency**, or select **None** for a plain window.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-appearance-dark.png">
    <img src="docs/images/settings-appearance-light.png" width="940" alt="Appearance settings with Horizon selected, six background previews, repository tag colors and separate intensity and sidebar transparency sliders">
  </picture>
</p>

## Downloads and updates

Install Git and choose a package from the **Download** table in the [latest release](https://github.com/MrFreeZZZ/oxbow/releases/latest). Oxbow uses your existing Git credentials and SSH setup.

- **macOS:** `.zip` for Apple Silicon (`aarch64`) or Intel (`x86_64`). The app uses ad-hoc signing and ships without notarization.
- **Linux x64:** `.AppImage` or `.deb`.
- **Windows x64:** `-setup.exe`. The installer ships without an Authenticode signature.

In **Settings → General → Updates**, select **Check Now**. On macOS and Windows, or if you use the Linux AppImage, choose **Download Update** to update in the app. For a Linux `.deb` installation, download the new package from the release page.

On macOS Apple Silicon, **Update channel** lets you switch between Release and Preview. Confirming a switch installs the latest build from that channel, even if it’s older than your current version.

## Security

For an unfamiliar repository, choose **Open Restricted** to disable hooks and settings that run programs. By default, Oxbow shows the Git command before a risky operation so you can review it before confirming.

Report vulnerabilities privately using the process in the [security policy](SECURITY.md).

Third-party credits are in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

Copyright (c) 2026 Alexander Marin. All rights reserved.
