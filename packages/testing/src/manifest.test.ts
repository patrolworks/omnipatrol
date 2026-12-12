/**
 * The module's own manifest, read with the contract the `patrol` deploy uses: if this file is wrong, the deploy refuses
 * to install the module, and the shell refuses to show it.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "../../../contract/module/manifest.ts";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const manifest = () => parseManifest(JSON.parse(read("patrol.module.json")));

describe("patrol.module.json", () => {
  test("is valid for the synchronized contract", () => {
    expect(manifest().id).toBe("omnipatrol");
  });

  test("declares the loopback port the API binds, and the service that binds it", () => {
    const declared = manifest();
    expect(declared.listen).toEqual({ port: 3204 });
    expect(declared.services.map((service) => service.name)).toEqual(["bridge", "api"]);
    expect(declared.services.map((service) => service.command)).toEqual([
      "deployment/service/run.sh run",
      "deployment/service/run.sh api",
    ]);
    // The API takes its address from the deploy and nothing else names one.
    const api = read("apps/api/src/server/address.ts");
    expect(api).toContain("PATROL_OMNIPATROL_HOST");
    expect(api).toContain("PATROL_OMNIPATROL_PORT");
  });

  test("declares one command per lifecycle step, each a script of this module", () => {
    const declared = manifest();
    const lifecycle = declared.lifecycle;
    expect(Object.keys(lifecycle).sort()).toEqual([
      "configure",
      "doctor",
      "drain",
      "install",
      "pending",
      "rollback",
      "setup",
      "upgrade",
      "verify",
    ]);
    for (const [action, command] of Object.entries(lifecycle)) {
      expect([action, command.startsWith("deployment/service/run.sh ")]).toEqual([action, true]);
    }
    expect(existsSync(join(ROOT, "scripts/configure.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "scripts/install/credentials.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "scripts/lifecycle.ts"))).toBe(true);
    // The deploy calls the drain command with exactly `on` or `off`.
    expect(read("scripts/lifecycle.ts")).toContain('if (mode === "on")');
    expect(read("scripts/lifecycle.ts")).toContain('else if (mode === "off")');
    expect(declared.uses).toEqual([
      { name: "context", secret: "CONTEXT_TOKEN" },
      { name: "telemetry", secret: "TRACEPATROL_TOKEN" },
    ]);
    // The secrets the operator provides: the GitHub App (created by the module's own setup), an optional Project token
    // and the review model. Nothing of the deploy generates them, and nothing pairs them.
    expect(declared.external).toEqual([
      "APP_ID",
      "APP_KEY_FILE",
      "APP_INSTALLATION",
      "APP_LOGIN",
      "PROJECT_TOKEN",
      "OCR_LLM_URL",
      "OCR_LLM_TOKEN",
      "OCR_LLM_MODEL",
    ]);
    for (const secret of ["CONTEXT_TOKEN", "TRACEPATROL_TOKEN", "OCR_LLM_URL", "OCR_LLM_TOKEN", "OCR_LLM_MODEL"]) {
      expect(declared.secrets).toContain(secret);
    }
  });

  test("declares the two credentials the deploy pairs with the shell", () => {
    const declared = manifest();
    expect(declared.credentials).toEqual([
      { secret: "READ_TOKEN", role: "read" },
      { secret: "OPERATOR_TOKEN", role: "operator" },
    ]);
    // A credential is a secret of this module, so the deploy writes it in the private file as PATROL_OMNIPATROL_<secret>.
    for (const entry of declared.credentials ?? [])
      expect([entry.secret, declared.secrets.includes(entry.secret)]).toEqual([entry.secret, true]);
    const api = read("apps/api/src/server/tokens.ts");
    expect(api).toContain("PATROL_OMNIPATROL_READ_TOKEN");
    expect(api).toContain("PATROL_OMNIPATROL_OPERATOR_TOKEN");
    // The credential is not a file the service writes: the deploy pairs it and the shell presents it.
    expect(existsSync(join(ROOT, "apps/api/src/server/auth.ts"))).toBe(false);
    expect(read("apps/api/src/server/main.ts")).not.toContain("api.token");
  });
});
