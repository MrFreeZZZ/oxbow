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

## Why Oxbow

Oxbow reads history and diffs directly to keep large repositories responsive. Fetch, push and rebase use your system Git, SSH and credentials. When a repository has hooks or settings that run programs, **Open Restricted** lets you work with those disabled.

By default, you see the exact Git command before a risky operation runs. If a reset takes a branch back too far, you can inspect the old tip and keep it on a new branch without disturbing your checkout.

## Browse changed files right in History

Click a commit or **Uncommitted changes** to expand its files in the graph. You can keep several commits open. Select a file to see its diff, or choose **Open Changes** on the commit to review all its files together. Click a pinned header to return to the top of a file list without losing your selection.

Use ↑ and ↓ to move through commits and files. Press → to expand a commit and → again to enter its file list. Press **Space** on a file to open its diff. Press ← to return to the commit, then ← again to collapse it. **Page Up** and **Page Down** move through longer histories.

### Find a file

Open **File List View** to switch between **View as List** and **View as Tree**. The list puts filenames first, with the folder beside each name. The tree groups files in collapsible folders. Oxbow remembers this choice across History, Changes, Compare and Stashes.

**Filter files** appears automatically when a list contains five or more distinct files. In shorter lists, click the magnifying glass in the header. A partially staged file counts once in **Uncommitted changes**. The field stays visible when it shares a row with other tools, as in **Stashes** and **Quick Open**.

For the commit shown in History above, enter `tests/` to see just `retry.test.ts`. The filter ignores case and matches both the old and new paths of a renamed file. Use **File Filters** beside the field to combine that path with **Modified** and `.ts`. Select more extensions to include any of them. Option-click (Alt-click on Windows and Linux) to keep just one choice in a section.

As you scroll through a long list in History, the pinned title shows how many **File Filters** options are active. The count excludes the text in **Filter files**. Click the title to return to the start of the list without losing your selected file. The **New Changelist** button beside **Uncommitted changes** also stays available when the title is pinned.

**Show** uses recognized source filenames, supported image formats and confirmed binary files. An image can also be binary. **Exclude** removes known lock files or generated files such as minified JavaScript and source maps. Available choices depend on the list. Counts show distinct paths before filtering. A selected type that disappears stays checked with a count of zero.

**Esc** closes the menu. In the field, **Esc** clears the text, then the remaining filters, then closes a field opened with the magnifying glass. **Reset All Filters** clears this list in one step. Deep Recovery uses object IDs and its own size filter.

### Review the diff

Stage or unstage files from their rows in **Uncommitted changes**. Use **Hide Diff** to give the graph and its file lists the whole width, or **Hide Graph** to focus on the diff. **Collapse All File Lists** folds every open list and keeps the selected diff in view.

Drag the divider between the graph and the diff to give either pane more room. When you resize the pinned sidebar, the panes keep their proportions until one reaches its minimum width. Oxbow remembers the layout across tabs.

Each file’s diff header stays visible as you scroll through its changes. Expand unchanged lines around a hunk or choose **Show All** to see the entire file without losing your place. **Hide Unchanged** folds the context again. Added and deleted files use the full width of the diff pane in History and Stashes.

In History, Compare and File History, open **Text** to compare committed versions. **Normalize JSON** sorts object keys in documents and JSON Lines while preserving array order and exact numbers. **Normalize Embedded JSON** handles objects and arrays within a log line. Ignore timestamps or UUIDs, or add patterns under **Settings → Diff & Text → Custom Filters**. Choose **Original** to see what the filters hid. Files, patches and Git statistics stay unchanged.

The selection applies to this repository tab. **Save as Default** starts new tabs with these filters. **Disable All Filters** turns them off in this tab, and **Reset to Defaults** restores the saved selection. **Clear Default Filters** leaves open tabs alone. Under **Text → Whitespace**, **Ignore Whitespace** changes the comparison and **Show Invisible Characters** marks spaces, tabs and line endings. On very long lines or lines with many spaces or tabs, only the line ending is marked. Both count toward the active filters in this tab. The space button in Stashes and other comparisons shares the same **Ignore Whitespace** choice. Changes always shows whitespace edits, and Blame has its own setting. Choose **Save as Default** to include them in new tabs.

## Compare branches and commits

Open **Custom Comparison** next to **New Branch** in the toolbar. In a narrow window, use the menu. Choose a branch, tag or commit on each side, then click **Compare**. Search commits by message, author, email or SHA. The search covers the full history, including commits outside the graph’s current filter.

Choose **Working Copy** on the right to compare the base with tracked files on disk (**All Changes**) or the index (**Staged Only**). A base other than HEAD includes committed differences too. All Changes includes conflict markers on disk. Staged Only lists unresolved paths separately and excludes them from the diff.

Comparisons with a branch or **Working Copy** update automatically. Use **Pause Updates** beside the right picker to keep reading the current diff. A dot on the refresh button indicates that changes are available. Click it or reload the repository (⌘R on macOS, F5 elsewhere) to update once while paused. **Resume Updates** shows the latest changes and turns automatic updates back on. Two fixed commits have no update controls.

**Recent Comparisons** keeps the last five successful comparisons for this working directory across restarts. Select a row to rerun it with current branch tips and working files. Commits stay pinned to their SHA.

Right-click a recent comparison or press Shift+F10 on its row. **Edit Comparison** fills in the form without running it. **Reverse Comparison** runs the same comparison with the sides swapped. This action is unavailable for Working Copy. **Remove from Recent** forgets just that entry. **Clear** removes the entire list for this working directory. Both changes apply to all windows and leave the current comparison open.

In **History**, select the starting commit, then right-click a different commit and choose **Compare with… → Selected Commit**. The first commit becomes **Base** and the one you right-clicked becomes **Compare**.

To pick a branch or tag by name, choose **Compare with… → Branch, Tag or Commit…**. You can combine words from the commit message, the author’s name or email and a SHA prefix in one search. Click **Base** or **Compare** to change either side, or use the arrows between them to swap sides.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/compare-dark.png">
    <img src="docs/images/compare-light.png" width="100%" alt="Tip to Tip comparison from notes to main, with both commits expanded and the retry.ts diff open">
  </picture>
</p>

<p align="center"><sub>The commit on <code>notes</code> added <code>notes.ts</code>. The comparison shows a deletion because it runs from <code>notes</code> to <code>main</code>, where the file doesn’t exist.</sub></p>

- **Tip to Tip**, the default, compares the two snapshots directly. Here, **File changes** lists three files, including `notes.ts`.
- **From Common Ancestor** shows what the **Compare** side changed since the branches split. Here, only `retry.ts` and `retry.test.ts` remain in **File changes**.

Expand a commit under **Only on main** or **Only on notes** to inspect its own files alongside the combined list. Click a file to see its diff. Press **Esc** to return to the graph. If a picker or filter is active, **Esc** dismisses it first.

Two shortcuts use the branch you have checked out. **Remote** compares the commit you right-clicked with the locally stored upstream tip. Fetch first to update it. **Merge Base** uses the remote base branch Oxbow detects for your checkout and opens **From Common Ancestor**. If a shortcut is unavailable, the menu explains why.

## What you can do

**Switch between repositories.** Drag tabs to reorder them. Hover over a tab to see its full name, path and current branch when loaded. Use Ctrl+Tab and Ctrl+Shift+Tab to cycle through tabs, or jump to one of the first nine visible tabs with ⌘1–⌘9 on macOS or Ctrl+1–Ctrl+9 on Windows and Linux.

In **Settings → General → Windows → Tab shortcut hints**, choose **Compact** or show hints only while holding Command or Ctrl. On narrow tabs, holding the key replaces folder icons with numbers. You can change the cycling shortcuts in **Settings → Keyboard Shortcuts → Tabs**. The numbered shortcuts are fixed.

Oxbow remembers your place in History and your commit draft for each working folder. With reopening enabled, it restores the main window’s tab order and loads the selected repository first. A folder passed at launch takes priority. To use one repository per window, turn off **Show repository tabs** in **Settings → General → Windows**.

**Group tabs into projects.** In the screenshots above, the Payments project keeps the API and worker together. The active project has a stronger tint. Click its label to collapse the group and see the tab count. Drag a tab into a group or drag the label to move the whole project.

Right-click the label to rename the project, change its color or add a repository. **Close Project** saves the group for later. Reopen it from **Projects** in the repository menu. Closing the last tab individually removes the saved group.

Right-click a tab to color its folder icon. Each working folder, including a linked worktree, keeps its own tag. Choose **Customize Folder Tags…** to edit the palette.

**Read the graph.** The checked-out branch runs down the left to its fork point. The production branch is the trunk, usually `main` or `master`. Each branch keeps its color along its line. Yellow marks tags, rings mark merges and forks, and dashed lines show commits the remote doesn’t have yet. The **Branches** sidebar shows how far each local branch is ahead of or behind its upstream. Click a branch to locate its tip or double-click to check it out.

Search commit messages or changed code. Use **Back** and **Forward** to revisit earlier selections.

**Trace a file.** Right-click a commit and choose **Browse Files at This Commit**. Switch from **Files** to **Content** to search the snapshot for text. In the example above, search for `canRetry`, then click the magnifying glass and enter `tests/` in **Filter files** to see only matches in the tests. The path filter applies to the results loaded so far.

Compare a file with your working copy or save a copy of that revision. In **File History**, use **Select for Compare** and **Compare with Selected** to compare two versions. **Blame** shows which commit last changed each line.

**Shape a commit.** Stage by file, hunk or line. You can also stash staged changes, a hunk or selected lines. Changelists group files and runs of lines and use a separate index when you commit them. Start a message from Git’s `commit.template`, amend the last commit or return to a saved draft. Oxbow checks staged lines for secrets by default and runs configured commit checks.

In **Uncommitted changes**, click **Commit…** or press Command+Shift+Enter on macOS or Ctrl+Shift+Enter on Windows and Linux. Choose staged changes, a changelist or **Without Changes**. The form remembers whether you left it open in this working copy. Use **Stage Selected** for checked files or **Stage Shown** for filtered files. If the filter hides files in the commit, **Show All** clears it for review.

**Commit & Push…** creates a local commit and opens the Push or Publish confirmation. Review the outgoing changes before sending them. Cancel to keep the commit local.

**Read a diff.** Choose **Unified** for a single column or **Side by Side** for two. In History, Compare and File History, the two-column view aligns similar lines between committed versions and highlights the parts that changed. Hatched space marks lines with no counterpart on the other side. The **+** and **−** markers are on by default and repeat on each wrapped line. To hide them, turn off **Show + and − markers** in **Settings → Diff & Text → Diff display**.

**Edit a stack.** Reorder, reword, edit, squash, fix up or drop commits across branches built on one another. Move a commit to another branch in the stack, split it in two or move the stack onto the latest trunk commit. Oxbow previews the rewrite and reports the first conflict, commits that would become empty and branches that would need a force push.

**Review on GitHub and GitLab.** Sign in to GitHub or connect GitLab with a personal access token. If your GitLab server uses a path prefix, include the full address with a trailing slash, such as `https://git.example.com/forge/`. Review a pull request or merge request alongside its diff, comments and CI status. Mark files as viewed, draft a review or use **Apply Suggestion** to replace the lines a comment refers to.

**GitHub Actions and GitLab Pipelines.** Open **Actions** or **Pipelines** in the sidebar. The count shows running workflows or pipelines across the project. Select it to filter the list. **Latest failures** checks the newest run for each ref in the loaded history, separately for each GitHub workflow.

Inspect jobs, search the log, open a source line at the run’s commit or save an artifact. Start, cancel or retry a run where supported. GitLab also supports manual jobs and deployment decisions when the server provides the necessary details. Check the project and ref before confirming. Avoid entering secrets in workflow inputs or pipeline variables.

The provider integrations have automated tests against local servers. Validation of the CI actions with live accounts is pending.

**Find the breaking commit.** Start Bisect with a known good commit and a bad one. Mark each revision **Good** or **Bad**, or **Skip** one you can’t test. Git narrows the range to the first bad commit or, if you skipped revisions, a set of candidates. You can continue a bisect started in the terminal.

### Work with repositories

On Windows and Linux, press **F10** or click **⋮** beside **Settings** to open the **Main Menu** on Home or in a repository. In narrow windows, look there for actions that no longer fit in the toolbar. On macOS, use the system menu bar and the toolbar’s **More** menu.

- Clone or initialize a repository, publish it on GitHub or GitLab, and fetch, pull or push. Create worktrees and open them in separate windows. Create, delete and push tags.
- Merge, rebase, cherry-pick or revert. If Git stops for conflicts, resolve them in the three-way editor or abort the operation. Click the conflict counter to revisit a decision, or use **Search file** to find text in one column or all three. Open **Base** to compare either side with the common ancestor. Inspect **History** or **Blame** for the selected lines, or choose **Use Base** to restore those lines in Result.
  - Check individual lines and use the side arrow to add them to Result. Click **Mark Block Resolved** below the code to finish that block. If you take both sides in full, **Swap Order** reverses them.
  - Use **All unresolved** to apply a choice across the file. If you have started a block, the menu reads **Untouched blocks** and skips your partial selection. The number shows how many blocks the choice affects.
  - For independent edits on the same line, click **Combine changes** beside **CONFLICT** to preview the merged line before applying it.
  - Open **Review Result** to compare the live draft with either side or the common ancestor. Follow the line markers to check where changes came from, then return to the editor or choose **Save and Stage**.
- Right-click a commit and choose **Patches → Save as Patch…**. To export a series, select the first commit and right-click the last one on the same line of history. The **Patches** menu shows the commit count and both endpoints. **Apply Patches…** imports a series as commits or applies a plain diff to the working copy.
- Inspect Git LFS pointers, download files with `git-lfs` and add tracking rules to `.gitattributes`. Clone and open submodules, check out their recorded commits or pull from the branches they follow.
- Open a file from its diff or enable **Show Open in Editor button** in **Settings → General → Windows** to open the checkout from the toolbar. Open a terminal from the sidebar. Choose both apps in **Settings → External Tools**.
- Run custom commands with live output and a **Stop** button. Search the **Console** by command or output, filter errors and copy selected operations. **Open in Console** on a Git error takes you to the matching entry.

**Shared rules.** Oxbow protects `main`, `master` and the production branch by default. It blocks force pushes and rewrites of pushed commits on those branches. Use **Revert** to reverse a published change. You can still edit unpublished commits. Configure protected branches under **Branches** in the repository’s settings. Edit shared files such as `.gitignore`, `.gitattributes`, `.mailmap` and `CODEOWNERS` in **Repository Files**. Oxbow checks them as you type and saves them to the working copy for review.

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

Finish or abort any Git operation and resolve index conflicts before renaming a stash, applying or removing selected files, or taking a stashed version.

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

**Backup branches** are also available before a rebase, a stack rewrite or deletion of a branch with unique commits. For a stack, the backup keeps the top branch’s tip. Oxbow recognizes generated backup names and keeps those branches out of automatic stack updates. When a rebase could move a backup, Oxbow turns off Git’s automatic ref updates for that rebase.

**Force pushes** check the expected remote commit for each branch, even if a background fetch has run since the preview. Pushing several branches of a stack together requires a server that supports atomic pushes. If the server rejects one branch, none of them change.

### What Undo can recover

Undo covers supported local actions, including merges, rebases, discarded changes, deleted branches and dropped stashes. It can’t reverse remote changes or arbitrary scripts. Snapshots exclude ignored files and untracked files over 50 MiB. Finish or abort an in-progress Git operation before using Undo or Restore. Snapshots can’t recreate conflict stages, operation metadata or Git’s shared rerere cache. You can still open **Saved Files** and use **Save As…** to recover an available copy.

Undo history defaults to 30 days. Git can remove objects sooner. Files Oxbow moves aside stay for 30 days. **Local History** records eligible saves from any editor while the repository is open. It keeps files up to 1 MiB for seven days by default, with a 256 MiB limit per worktree. Adjust both history periods in **Settings → Safety & Recovery**.

## Find a lost commit

A hard reset moved `feature/retries` back three commits, from `aa16edd` to `1829fc1`. Open **Operation Log** in the sidebar. Use [Git Reflog](#keep-the-commits-with-git-reflog) to keep the commits on a new branch, or [Oxbow](#review-a-step-in-oxbow) to review and reverse a local action. If neither log has the work, try [Deep Recovery](#search-local-objects-with-deep-recovery).

### Keep the commits with Git Reflog

**Git Reflog** also shows moves made in a terminal or another Git client. Start with **Lost only**. In this example, one entry at the tip of the lost chain lets you recover all three commits. Turn the filter off to see each move, as shown below.

1. Search by SHA, author or message. Narrow the results by source, action or date. The sources are HEAD, local branches and remote-tracking branches. Remote entries cover only updates this local repository observed.
2. Expand a row and check **Changes**. Return to **Overview** to see how many commits you can keep. For a comparison with HEAD or a cherry-pick, open **Show in History** and choose **Compare** or **Cherry-Pick…**.
3. To keep the original commits, choose **Create Branch…** on the newest lost commit in the chain. Enter a name and leave **Switch to the new branch** off to stay on your current branch.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/reflog-dark.png">
    <img src="docs/images/reflog-light.png" width="100%" alt="Git Reflog filtered to today’s local branch moves, with three lost commits and Create Branch at aa16edd">
  </picture>
</p>

<p align="center"><sub>Creating <code>feature/recovered-retries</code> at <code>aa16edd</code> keeps all three commits. The checked-out branch stays at <code>1829fc1</code>.</sub></p>

The expiry date is an estimate based on Git’s retention rules for that entry. Git can expire the log entry and prune the commit at different times. Recover important work before running cleanup.

### Review a step in Oxbow

On the **Oxbow** tab, search by operation, branch or SHA. Filter by action, branch or date, or turn on **Only risky** or **Failed**. Expand a row to see where HEAD moved and whether the staging area changed.

- **Overview** shows the recovery point. **Undo…** returns to the state *before* the latest step. **Redo…** is available when the latest step is an undo. For an older step, **Restore to Here…** returns to the state *after* that step and undoes every later step, including those hidden by filters. If a step saved only the stash list and a later step saved files, you can’t restore to that earlier step.
- **Changes** shows what the selected step did. For a commit, that’s the committed diff. For Stage or Unstage, it’s the change to the index.
- **Compare with Now** compares the recovery point with your current working files and flags differences in the index.
- **Saved Files** lets you browse the snapshot and save individual files without restoring the whole repository.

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

**Fix a Mistake** links to these recovery tools and guides you through moving a commit to the right branch, adding a forgotten file, undoing the last commit while keeping its changes, reverting a pushed commit or saving work from a detached HEAD.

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

### Color themes

Open **Settings → Appearance → Theme** or run **Color Theme** from the command palette. The shortcut is Command+K then Command+T on macOS or Ctrl+K then Ctrl+T on Windows and Linux. Search the 20 built-in VS Code themes and your installed themes by name. Use the arrow keys to preview a theme across open windows. Press Enter to apply it or Escape to return to your saved colors.

Choose **Browse Additional Color Themes…** to search [Open VSX](https://open-vsx.org/) and preview individual variants before installing a package. **Import Theme…** accepts a VSIX package, a JSON or JSONC theme file, or an installed VS Code extension. Oxbow copies the theme data without running extension code. If a theme defines borders for insertions or deletions, Oxbow draws them around changed lines and text fragments.

Click the gear beside an installed theme. For an Open VSX package, choose **Check for Updates**. If a newer stable version is available, choose **Update…** to preview it before confirming. For a local package, choose **Reimport…**. If a change removes a theme you use, Oxbow shows which theme will replace it. **Uninstall…** removes only Oxbow’s copy.

Keep **Detect system color mode** on to remember a theme for each system mode. The defaults are Light 2026 and Dark 2026. Turn detection off to use one theme in both modes. Click **Preview** next to **Theme** to see a sample diff, or next to **Notifications** to try the current style and position. The swatches beside **Branch palette** reflect your theme and background. **Repository Tab Tags → Customize…** lets you rename tags and change their colors.

### Backgrounds

In **Settings → Appearance → Background**, choose **Horizon**, **Oxbow**, **Dunes**, **Contours**, **Aurora** or **Prism**. Each design takes its colors from your theme and varies slightly by repository. **Echo repository & tab tag** blends in the color of the tab or project. If you previously selected a built-in seasonal photo, Oxbow switches to Horizon.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-appearance-dark.png">
    <img src="docs/images/settings-appearance-light.png" width="940" alt="Appearance settings with Horizon selected, six background previews, repository tag colors and separate intensity and sidebar transparency sliders">
  </picture>
</p>

Use **Intensity** to adjust the background across the window and **Sidebar transparency** to control how much shows through the sidebar. Select **Choose Image…** to use your own JPEG, PNG or WebP file, or **None** for a plain window.

### Editing preferences

Choose the diff layout and code font in **Diff & Text**. Diffs, Browse Files, Blame and code editors use your theme’s syntax colors. In **Keyboard Shortcuts**, search by command name or use **Record Keys** to find the command assigned to a key combination.

Open the gear menu beside an Oxbow setting or group to see its default. Choose **Reset Setting** to restore it. Oxbow asks before resetting a customized list such as branch prefixes or keyboard shortcuts.

If `settings.json` changes on disk while you edit it in Oxbow, **Save** reports the conflict and keeps your edits in the editor. **Save** stays off while the JSON has an error.

## Downloads and updates

Choose a package from the **Download** table in the [latest Release](https://github.com/MrFreeZZZ/oxbow/releases/latest).

- **macOS:** `.zip` for Apple Silicon (`aarch64`) or Intel (`x86_64`). The app uses ad-hoc signing and ships without notarization.
- **Linux x64:** `.AppImage` or `.deb`.
- **Windows x64:** `-setup.exe`. The installer ships without an Authenticode signature.

In **Settings → General → Updates**, select **Check Now**. If the update includes **Release Notes**, expand them to see what changed. The **Download** table links to packages for each platform.

On macOS and Windows, or if you use the Linux AppImage, choose **Download Update** to update in the app. Oxbow verifies the download against the signature in `latest.json`. For a Linux `.deb` installation, download the new package from the release page.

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
Keep the generated **Download** table at the top when editing the draft. The English release notes
and changelog require approval before publication. The full approved text, including the table,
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
scripts/check.sh       # checks for changes since preview, excluding documentation
scripts/check.sh docs  # Markdown links, tool versions and dependency pins
scripts/check.sh all   # documentation, formatting, lint, type, unit, mockup and distribution checks
```

## Architecture

- `crates/oxbow-core/` — UI-independent Rust library for Git operations
- `app/src-tauri/` — Tauri 2 desktop shell, native windows and system integration
- `app/src/` — Svelte 5 and TypeScript interface
- `app/mockups/` — interactive previews built from Oxbow components. Run `node scripts/mockups.mjs --help` from the repository root.
- `app/tests/` and `app/e2e/` — frontend unit tests and application acceptance scenarios

History and diffs use [gitoxide](https://github.com/GitoxideLabs/gitoxide). Oxbow uses the system
Git CLI to read refs in reftable repositories and to run operations such as commit, merge and rebase.
Custom commands run only when invoked and show live output in a resizable native window that
remembers its size and position.

Third-party credits are in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

Copyright (c) 2026 Alexander Marin. All rights reserved.
