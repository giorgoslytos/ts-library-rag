import * as fs from "node:fs/promises";
import * as path from "node:path";
import fg from "fast-glob";

export interface PackageInfo {
  readonly rootDir: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly keywords?: readonly string[];
}

export interface LibraryMetadata {
  readonly libraryName: string;
  readonly libraryVersion: string;
  readonly libraryDescription: string;
  readonly libraryKeywords: readonly string[];
  readonly packages: readonly PackageInfo[];
}

interface ParsedPackageJson {
  readonly info: PackageInfo;
  readonly workspaces: readonly string[];
}

const parseWorkspacePatterns = (rawWorkspaces: unknown): readonly string[] => {
  const list = Array.isArray(rawWorkspaces)
    ? rawWorkspaces
    : rawWorkspaces &&
        typeof rawWorkspaces === "object" &&
        Array.isArray((rawWorkspaces as { packages?: unknown }).packages)
      ? (rawWorkspaces as { packages: unknown[] }).packages
      : [];

  return list
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().replace(/\\/g, "/").replace(/\/+$/, ""))
    .filter((item) => item.length > 0 && !item.startsWith("!"));
};

const readPackageJson = async (
  packageJsonPath: string,
): Promise<ParsedPackageJson | null> => {
  try {
    const raw = await fs.readFile(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw) as {
      name?: unknown;
      version?: unknown;
      description?: unknown;
      keywords?: unknown;
      workspaces?: unknown;
    };
    const rootDir = path.resolve(path.dirname(packageJsonPath));
    const name =
      typeof parsed.name === "string" && parsed.name.trim().length > 0
        ? parsed.name.trim()
        : path.basename(rootDir);
    const version =
      typeof parsed.version === "string" && parsed.version.trim().length > 0
        ? parsed.version.trim()
        : "current";
    const description =
      typeof parsed.description === "string" &&
      parsed.description.trim().length > 0
        ? parsed.description.trim()
        : undefined;
    const keywords = Array.isArray(parsed.keywords)
      ? [
          ...new Set(
            parsed.keywords
              .filter((kw): kw is string => typeof kw === "string")
              .map((kw) => kw.trim())
              .filter((kw) => kw.length > 0),
          ),
        ]
      : undefined;

    return {
      info: {
        rootDir,
        name,
        version,
        ...(description ? { description } : {}),
        ...(keywords && keywords.length > 0 ? { keywords } : {}),
      },
      workspaces: parseWorkspacePatterns(parsed.workspaces),
    };
  } catch {
    return null;
  }
};

export const discoverLibraryMetadata = async (
  knowledgeDir: string,
): Promise<LibraryMetadata> => {
  const resolvedRoot = path.resolve(knowledgeDir);
  const packagesByDir = new Map<string, PackageInfo>();

  const rootParsed = await readPackageJson(
    path.join(resolvedRoot, "package.json"),
  );
  const rootPkg = rootParsed?.info;
  if (rootPkg) {
    packagesByDir.set(rootPkg.rootDir.toLowerCase(), rootPkg);
  }

  const workspaceGlobs = new Set<string>([
    "packages/*/package.json",
    "apps/*/package.json",
    ...(rootParsed?.workspaces ?? []).map((pattern) => `${pattern}/package.json`),
  ]);

  try {
    const subPackageJsonPaths = await fg([...workspaceGlobs], {
      cwd: resolvedRoot,
      absolute: true,
      onlyFiles: true,
      ignore: ["**/node_modules/**", "**/.git/**"],
    });
    const parsedSubs = await Promise.all(
      subPackageJsonPaths.map((pkgPath) => readPackageJson(pkgPath)),
    );
    for (const sub of parsedSubs) {
      if (!sub) continue;
      const key = sub.info.rootDir.toLowerCase();
      if (!packagesByDir.has(key)) {
        packagesByDir.set(key, sub.info);
      }
    }
  } catch {
    // Ignore glob errors for directories without workspace packages
  }

  const packages = [...packagesByDir.values()];
  // Sort longest rootDir first so monorepo subpackages match before root
  packages.sort((a, b) => b.rootDir.length - a.rootDir.length);

  const primary = rootPkg ?? packages[0];
  const libraryDescription =
    primary?.description ??
    packages.find((pkg) => pkg.description)?.description ??
    "";

  const keywordSet = new Set<string>();
  for (const kw of primary?.keywords ?? []) {
    keywordSet.add(kw);
  }
  for (const pkg of packages) {
    if (pkg.name && pkg.name !== primary?.name) {
      keywordSet.add(pkg.name);
    }
    for (const kw of pkg.keywords ?? []) {
      keywordSet.add(kw);
      if (keywordSet.size >= 25) break;
    }
    if (keywordSet.size >= 25) break;
  }

  return {
    libraryName: primary?.name ?? path.basename(resolvedRoot),
    libraryVersion: primary?.version ?? "current",
    libraryDescription,
    libraryKeywords: [...keywordSet],
    packages,
  };
};
export const resolveModuleImportPath = (
  filePath: string,
  metadata?: LibraryMetadata,
): string => {
  if (!metadata || metadata.packages.length === 0) {
    return path.basename(filePath, path.extname(filePath));
  }

  const resolvedFile = path.resolve(filePath);
  const normalizedResolved = resolvedFile.toLowerCase();
  const matchedPkg = metadata.packages.find((pkg) => {
    const pkgPrefix = `${pkg.rootDir.toLowerCase()}${path.sep}`;
    return normalizedResolved.startsWith(pkgPrefix);
  });
  if (!matchedPkg) {
    return path.basename(filePath, path.extname(filePath));
  }

  const relative = path
    .relative(matchedPkg.rootDir, resolvedFile)
    .replace(/\\/g, "/");
  const stripped = relative
    .replace(/\.(?:d\.[cm]?ts|[cm]?[jt]sx?)$/i, "")
    .replace(/^(?:src|source|dist|build|lib|types)\//, "")
    .replace(/\/index$/, "");

  if (stripped === "index" || stripped.length === 0) {
    return matchedPkg.name;
  }
  return `${matchedPkg.name}/${stripped}`;
};
