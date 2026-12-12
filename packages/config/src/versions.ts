/** Pinned upstream versions (`deployment/versions.lock.yaml`). */

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const RELEASE = /^\d+\.\d+\.\d+$/;

export class VersionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VersionsError";
  }
}

const versionsSchema = z
  .strictObject({
    openshell: z.string().regex(RELEASE, "must be an exact release"),
    image: z.string(),
    /** The architecture the pinned binaries need; a machine of another one cannot build the image. */
    architecture: z.enum(["arm64", "x64"]),
    image_base: z.string().regex(/@sha256:[0-9a-f]{64}$/, "image_base must be pinned by digest"),
    harness: z.record(z.string(), z.string()),
    toolchain: z.record(z.string(), z.string()).default({}),
    ocr: z.string().regex(RELEASE, "must be an exact release").optional(),
  })
  .superRefine((data, ctx) => {
    for (const key of ["harness", "toolchain"] as const) {
      const floating = Object.entries(data[key])
        .filter(([, version]) => !RELEASE.test(version))
        .map(([name]) => name);
      if (floating.length > 0) {
        ctx.addIssue({ code: "custom", message: `${key} versions must be exact releases: ${floating.join(", ")}` });
      }
    }
  });

export type Versions = z.infer<typeof versionsSchema>;

export function loadVersions(path: string): Versions {
  try {
    const parsed = versionsSchema.safeParse(parseYaml(readFileSync(path, "utf8")));
    if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join("; "));
    return parsed.data;
  } catch (exc) {
    if (exc instanceof VersionsError) throw exc;
    throw new VersionsError(exc instanceof Error ? exc.message : String(exc));
  }
}
