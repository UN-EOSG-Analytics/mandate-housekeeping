// Loads the application's TypeScript modules for offline runs, as the other
// verify scripts do: each module is transpiled with the TypeScript compiler and
// its imports resolved by hand. Stubs replace named modules (the database
// driver, Next.js runtime helpers); any other import outside the source tree
// must be on the package allowlist, so an unexpected dependency fails loudly.
//
// With `revision`, source files (and files read through fs/promises inside the
// repository) are read from that git revision instead of the working tree, so
// two versions of the export can be run side by side without a checkout.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";

const ALLOWED_PACKAGES = new Set([
  "fs",
  "fs/promises",
  "path",
  "node:fs",
  "node:fs/promises",
  "node:path",
  "jszip",
]);

const EXTENSIONS = [".ts", ".tsx", "/index.ts", "/index.tsx"];

export function createAppLoader({ repoRoot, stubs = {}, revision = null }) {
  const requireFromRepo = createRequire(path.join(repoRoot, "package.json"));
  const cache = new Map();
  const revisionFiles = new Map();

  function gitShow(relPath, encoding) {
    const key = `${encoding}:${relPath}`;
    if (!revisionFiles.has(key)) {
      const out = execFileSync(
        "git",
        ["show", `${revision}:${relPath.split(path.sep).join("/")}`],
        { cwd: repoRoot, encoding: encoding ?? "buffer", maxBuffer: 1 << 28 },
      );
      revisionFiles.set(key, out);
    }
    return revisionFiles.get(key);
  }

  function revisionHas(relPath) {
    try {
      execFileSync(
        "git",
        ["cat-file", "-e", `${revision}:${relPath.split(path.sep).join("/")}`],
        { cwd: repoRoot, stdio: "ignore" },
      );
      return true;
    } catch {
      return false;
    }
  }

  function fileExists(absPath) {
    if (!revision) return existsSync(absPath);
    return revisionHas(path.relative(repoRoot, absPath));
  }

  function readSource(absPath) {
    if (!revision) return readFileSync(absPath, "utf8");
    return gitShow(path.relative(repoRoot, absPath), "utf8");
  }

  function resolveAppPath(specifier, fromFile) {
    let base;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
    else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier);
    else return null;
    for (const ext of EXTENSIONS) {
      const candidate = base + ext;
      if (fileExists(candidate)) return candidate;
    }
    throw new Error(`Cannot resolve ${specifier} from ${path.relative(repoRoot, fromFile)}`);
  }

  // fs/promises with repository reads redirected to the revision, so a run of
  // an older revision also uses that revision's template.
  const realFsPromises = requireFromRepo("fs/promises");
  const fsPromises = revision
    ? {
        ...realFsPromises,
        readFile: async (file, options) => {
          const abs = path.resolve(String(file));
          const rel = path.relative(repoRoot, abs);
          if (rel.startsWith("..") || path.isAbsolute(rel))
            return realFsPromises.readFile(file, options);
          const buf = gitShow(rel, null);
          const encoding = typeof options === "string" ? options : options?.encoding;
          return encoding ? buf.toString(encoding) : buf;
        },
      }
    : realFsPromises;

  function load(absPath, chain = []) {
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const rel = path.relative(repoRoot, absPath).split(path.sep).join("/");
    const record = { exports: {} };
    cache.set(absPath, record);
    const code = ts.transpileModule(readSource(absPath), {
      fileName: absPath,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const localRequire = (specifier) => {
      const nextChain = [...chain, rel];
      if (Object.hasOwn(stubs, specifier)) return stubs[specifier];
      const appPath = resolveAppPath(specifier, absPath);
      if (appPath) {
        const appRel = path.relative(repoRoot, appPath).split(path.sep).join("/");
        if (Object.hasOwn(stubs, appRel)) return stubs[appRel];
        return load(appPath, nextChain);
      }
      if (specifier === "fs/promises" || specifier === "node:fs/promises") return fsPromises;
      if (ALLOWED_PACKAGES.has(specifier)) return requireFromRepo(specifier);
      throw new Error(
        `Unexpected import "${specifier}" via ${nextChain.join(" -> ")}; add a stub or allow it explicitly`,
      );
    };
    new Function("exports", "require", "module", "__filename", "__dirname", code)(
      record.exports,
      localRequire,
      record,
      absPath,
      path.dirname(absPath),
    );
    return record.exports;
  }

  return {
    loadApp(relPath) {
      return load(path.join(repoRoot, relPath));
    },
    revision,
  };
}

/** Passthrough for next/cache: the bench has no request cache. */
export const nextCacheStub = {
  unstable_cache: (fn) => fn,
};
