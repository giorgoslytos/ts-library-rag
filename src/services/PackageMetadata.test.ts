import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverLibraryMetadata,
  resolveModuleImportPath,
} from "./PackageMetadata.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fs.rm(dir, { recursive: true, force: true }),
    ),
  );
});

describe("PackageMetadata", () => {
  it("discovers monorepo subpackages and resolves public module import paths", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "rag-pkg-meta-"));
    tempDirs.push(root);

    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "my-mono",
        version: "0.0.0",
        description: "Composable utilities",
        keywords: ["typescript", "fp"],
        workspaces: ["libs/*"],
      }),
      "utf8",
    );
    const subPkg = path.join(root, "packages", "core");
    await fs.mkdir(path.join(subPkg, "src"), { recursive: true });
    await fs.writeFile(
      path.join(subPkg, "package.json"),
      JSON.stringify({
        name: "@acme/core",
        version: "2.3.4",
        keywords: ["runtime"],
      }),
      "utf8",
    );
    const workspacePkg = path.join(root, "libs", "extra");
    await fs.mkdir(path.join(workspacePkg, "src"), { recursive: true });
    await fs.writeFile(
      path.join(workspacePkg, "package.json"),
      JSON.stringify({ name: "@acme/extra", version: "1.0.0" }),
      "utf8",
    );

    const metadata = await discoverLibraryMetadata(root);
    expect(metadata.libraryName).toBe("my-mono");
    expect(metadata.libraryVersion).toBe("0.0.0");
    expect(metadata.libraryDescription).toBe("Composable utilities");
    expect(metadata.libraryKeywords).toEqual(
      expect.arrayContaining(["typescript", "fp", "@acme/core", "@acme/extra", "runtime"]),
    );

    expect(
      resolveModuleImportPath(path.join(subPkg, "src", "Effect.ts"), metadata),
    ).toBe("@acme/core/Effect");
    expect(
      resolveModuleImportPath(path.join(subPkg, "src", "index.ts"), metadata),
    ).toBe("@acme/core");
    expect(
      resolveModuleImportPath(path.join(workspacePkg, "src", "helper.ts"), metadata),
    ).toBe("@acme/extra/helper");
  });
});
