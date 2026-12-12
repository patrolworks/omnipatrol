import { expect, test } from "bun:test";
import { bankId } from "./scope.ts";

test("two repositories never share a scope", async () => {
  const repos = [
    "acme-tools/engine",
    "acme/tools-engine",
    "o/my.app",
    "o/my-app",
    "o/my_app",
    "o/my__app",
    "o/my_dapp",
    "o/.github",
    "o/_dgithub",
    "o/app-",
    "o/app",
  ];
  const scopes = repos.map((repo) => bankId(repo));
  expect(scopes).not.toContain(null);
  expect(new Set(scopes).size).toBe(repos.length);
  for (const scope of scopes) expect(scope).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
});

test("the scope reads as the repository, whatever its case", async () => {
  expect(bankId("Shiborgi/omnipatrol-sandbox")).toBe("patrol-shiborgi_omnipatrol-sandbox");
});

test("what cannot be told apart has no scope", async () => {
  // `_` separates owner from repository, and GitHub gives no owner one.
  expect(bankId("a_b/c")).toBeNull();
  expect(bankId("o/a b")).toBeNull();
  expect(bankId("no-slash")).toBeNull();
  expect(bankId(`${"a".repeat(70)}/repo`)).toBeNull();
});
