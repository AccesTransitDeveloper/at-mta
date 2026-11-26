import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Orval 8 emits zod.int(), which is available in Zod 4 but not the
// package-root Zod 3 compatibility export used by this workspace.
const target = fileURLToPath(new URL("../api-zod/src/generated/api.ts", import.meta.url));
const generated = await readFile(target, "utf8");
const originalImport = "import * as zod from 'zod';";
if (!generated.includes(originalImport)) {
  throw new Error("Unexpected Orval output: Zod import was not found");
}
await writeFile(target, generated.replace(originalImport, "import * as zod from 'zod/v4';"));