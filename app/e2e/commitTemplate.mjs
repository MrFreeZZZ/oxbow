import assert from "node:assert/strict";
import { git, repo, write } from "./fixtures.mjs";

export const commitTemplateScenarios = [
  {
    name: "commit template needs an edit, remembers a cleared draft and reloads after commit",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-template`, 1);
      git(dir, "config", "user.name", "Fixture");
      git(dir, "config", "user.email", "fixture@example.com");
      git(dir, "config", "commit.template", ".git/message-template");
      git(dir, "config", "core.commentChar", ";");
      write(dir, ".git/message-template", "; guidance\nDescribe the change\n\nExplain why.\n");
      write(dir, "src/f1.txt", "Changed port\n");
      git(dir, "add", "src/f1.txt");
      write(dir, "src/other.txt", "Another change to commit later\n");
      const app = await ctx.start(dir);

      await app.js(async (page) => {
        const summary = () => document.querySelector('[aria-label="Commit summary"]');
        const description = () => document.querySelector('[aria-label="Commit description"]');
        const go = () => document.querySelector(".commit button.go");
        const input = (field, value) => {
          field.value = value;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        await page.click("Changes");
        await page.click("Commit…");
        await page.until(() => summary()?.value === "Describe the change", "the template summary");
        if (description().value !== "Explain why." || !go()?.disabled) throw new Error("An untouched template can commit");
        if (document.activeElement !== summary()) throw new Error("Filling the template moved keyboard focus");
        await page.until(() => page.words(document.body).includes("Edit the template to write your commit message."), "the disabled Commit explanation");

        input(summary(), "");
        input(description(), "");
        await page.click("Collapse");
        await page.click("Commit…");
        await page.paint();
        if (summary().value || description().value) throw new Error("Reopening the form restored a cleared template");
      });
      // The form stays open and reads the next template as soon as the commit succeeds.
      write(dir, ".git/message-template", "Updated template\n");
      await app.js(async (page) => {
        const input = (field, value) => {
          field.value = value;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const go = () => document.querySelector(".commit button.go");
        input(document.querySelector('[aria-label="Commit summary"]'), "Use the configured server port");
        input(document.querySelector('[aria-label="Commit description"]'), "Read the port from runtime configuration.");
        (await page.until(() => !go()?.disabled && go(), "Commit to enable after editing")).click();
        const confirm = page.all('[role="alertdialog"] button').find((button) => page.words(button) === "Commit" && !button.disabled);
        confirm?.click();
        await page.until(() => page.all('[aria-label="Commits"] [role="treeitem"]', "Use the configured server port").length, "the new commit");
      });
      assert.equal(git(dir, "log", "-1", "--format=%B"), "Use the configured server port\n\nRead the port from runtime configuration.");

      await app.js(async (page) => {
        await page.until(() => document.querySelector('[aria-label="Commit summary"]')?.value === "Updated template", "the new draft's current template");
      });
    },
  },
  {
    name: "editing a commit template still requires Git author identity",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-template-identity`, 1);
      const head = git(dir, "rev-parse", "HEAD");
      git(dir, "config", "user.name", "");
      git(dir, "config", "commit.template", ".git/message-template");
      write(dir, ".git/message-template", "Describe the change\n");
      write(dir, "src/f1.txt", "Something to commit\n");
      git(dir, "add", "src/f1.txt");
      const app = await ctx.start(dir);

      await app.js(async (page) => {
        await page.click("Changes");
        await page.click("Commit…");
        const summary = await page.until(() => {
          const field = document.querySelector('[aria-label="Commit summary"]');
          return field?.value === "Describe the change" && field;
        }, "the template summary");
        summary.value = "A change without an author";
        summary.dispatchEvent(new Event("input", { bubbles: true }));
        (await page.until(() => document.querySelector(".commit button.go:not(:disabled)"), "Commit to enable after editing")).click();
        const confirm = page.all('[role="alertdialog"] button').find((button) => page.words(button) === "Commit" && !button.disabled);
        confirm?.click();
        await page.until(() => page.button("Open Git Settings…") && page.words(document.body).includes("Set your Git identity"), "the existing Git identity recovery");
      });
      assert.equal(git(dir, "rev-parse", "HEAD"), head);
      assert.equal(git(dir, "diff", "--cached", "--name-only"), "src/f1.txt");
    },
  },
  {
    name: "Amend uses the HEAD message when it matches the commit template",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-template-amend`, 1);
      git(dir, "commit", "--amend", "-qm", "Commit 1", "-m", "The original description.");
      git(dir, "config", "commit.template", ".git/message-template");
      write(dir, ".git/message-template", "Commit 1\n\nThe original description.\n");
      write(dir, "src/f1.txt", "Edit to include in Amend\n");
      git(dir, "add", "src/f1.txt");
      const app = await ctx.start(dir);

      await app.js(async (page) => {
        const summary = () => document.querySelector('[aria-label="Commit summary"]')?.value;
        const description = () => document.querySelector('[aria-label="Commit description"]')?.value;
        const go = () => document.querySelector(".commit button.go");
        await page.click("Changes");
        await page.click("Commit…");
        await page.until(() => summary() === "Commit 1" && description() === "The original description.", "the untouched template");
        await page.until(() => go()?.disabled && page.words(document.body).includes("Edit the template to write your commit message."), "the untouched-template guard");
        await page.click("Amend");
        await page.until(() => summary() === "Commit 1" && description() === "The original description." &&
          go() && !go().disabled && page.words(go()).startsWith("Amend"), "Amend enabled with the actual HEAD message", 3500);
      });
    },
  },
  {
    name: "Changelist uses its name when it matches the commit template",
    async run(ctx) {
      const dir = repo(`${ctx.dir}/commit-template-changelist`, 2);
      git(dir, "config", "commit.template", ".git/message-template");
      write(dir, ".git/message-template", "Health checks\n");
      write(dir, "src/f1.txt", "An edit for the changelist\n");
      write(dir, "src/f2.txt", "Another edit to keep staged\n");
      git(dir, "add", "src/f2.txt");
      const app = await ctx.start(dir);

      await app.js(async (page) => {
        const summary = () => document.querySelector('[aria-label="Commit summary"]')?.value;
        const go = () => document.querySelector(".commit button.go");
        const target = () => page.button("What to commit")?.textContent?.trim();
        await page.click("Changes");
        const row = await page.until(() => page.all('.file[data-group="unstaged"]', "f1.txt")[0], "the unstaged file");
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 8 }));
        await page.click("Move to Changelist");
        (await page.until(() => page.all('.submenu [role="menuitem"]', "New Changelist")[0], "New Changelist…")).click();
        const name = await page.until(() => document.querySelector('[role="alertdialog"] input.text'), "the changelist name");
        name.value = "Health checks";
        name.dispatchEvent(new Event("input", { bubbles: true }));
        await page.answer("Create");
        await page.until(() => page.all(".gtitle", "Health checks")[0], "the changelist");

        (await page.until(() => page.all(".commit-bar button.open-commit")[0], "the ordinary commit form")).click();
        await page.until(() => target() === "Staged" && summary() === "Health checks", "the untouched template for staged changes");
        await page.until(() => go()?.disabled && page.words(document.body).includes("Edit the template to write your commit message."), "the untouched-template guard");
        await page.click("What to commit");
        (await page.until(() => page.all('[role="menu"][aria-label="What to commit"] [role="menuitem"]', "Health checks")[0], "the changelist target")).click();
        await page.until(() => target() === "Health checks" && summary() === "Health checks" &&
          go() && !go().disabled, "Commit enabled with the selected changelist name", 3500);
      });
    },
  },
];
