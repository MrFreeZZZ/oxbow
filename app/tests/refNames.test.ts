import { refNamePart, sharedLeads } from "../src/lib/refNames.ts";
import assert from "node:assert/strict";

// The two truncation boxes can split the name before, at or after the first slash.
{
  const names = ["feature/auth_email", "feature/auth_code", "feature/login", "tochka_card", "tochka_pay",
    "shared-team/ui", "shared-tools", "fix/ui/menu", "cleanup/test", "main"];
  const leads = sharedLeads(names);
  for (const name of names) {
    const cut = leads.get(name)!;
    const left = refNamePart(name, 0, cut);
    const right = refNamePart(name, cut, name.length);
    assert.equal(left.prefix + left.text + right.prefix + right.text, name);
    assert.equal(left.prefix + right.prefix, name.match(/^[^/]+\//)?.[0] ?? "", name);
  }
  assert.equal(leads.get("feature/auth_code"), "feature/auth_".length);
  assert.equal(leads.get("tochka_pay"), "tochka_".length);
  assert.equal(leads.get("shared-team/ui"), "shared-".length);
}

// Names with one long start give it way, cut after its last separator.
{
  const leads = sharedLeads(["claude/project-thread-rg2vy4", "claude/project-thread-97s3lf", "main", "release/0.9.2"]);
  assert.equal(leads.get("claude/project-thread-rg2vy4"), "claude/project-thread-".length);
  assert.equal(leads.get("claude/project-thread-97s3lf"), "claude/project-thread-".length);
  assert.equal(leads.get("main"), 0);
  assert.equal(leads.get("release/0.9.2"), 0);
}

// Only the part shared with the nearest name, and never the whole name.
{
  const leads = sharedLeads(["feature/login", "feature/login-form", "fix/a"]);
  assert.equal(leads.get("feature/login"), "feature/".length);
  // The shared "feature/login" ends inside a word: only "feature/" goes.
  assert.equal(leads.get("feature/login-form"), "feature/".length);
  // "f" alone is too short to be worth hiding.
  assert.equal(leads.get("fix/a"), 0);
}
