import { isRecord } from "./util.js";

/**
 * Narrowing a `dry_run` report so it fits a client's response limit without
 * any server-side storage (ADR-0014). Pure functions over Renovate's report
 * shape (`repositories[name].packageFiles[manager][].deps[]`, plus
 * `branches[].upgrades[]` on a remote run); unknown keys are copied as they are.
 */

export const REPORT_SCOPES = ["all", "updates"] as const;
export type ReportScope = (typeof REPORT_SCOPES)[number];

export interface ReportSelection {
  scope: ReportScope;
  /** Exact package file paths, or directory prefixes ending in `/`. */
  packageFiles?: string[];
}

/** How many package files an omitted report's index lists at most. */
export const INDEX_MAX_PACKAGE_FILES = 100;

export function matchesPackageFile(file: unknown, selectors: string[] | undefined): boolean {
  if (!selectors || selectors.length === 0) return true;
  if (typeof file !== "string") return false;
  return selectors.some((s) => (s.endsWith("/") ? file.startsWith(s) : file === s));
}

const nonEmpty = (v: unknown) => Array.isArray(v) && v.length > 0;

/** A dep the `updates` scope keeps: it has an update, or a lookup warning (often an auth failure). */
function keepsDep(dep: unknown): boolean {
  return isRecord(dep) && (nonEmpty(dep.updates) || nonEmpty(dep.warnings));
}

/** True when the selection changes nothing, so the report can be returned as it is. */
export function selectsAll(sel: ReportSelection): boolean {
  return sel.scope === "all" && !sel.packageFiles?.length;
}

/**
 * The part of `report` the selection asks for. `packageFiles` keeps the matching
 * package files and, on a remote run, the branch upgrades from them (a branch left
 * without upgrades is dropped). `updates` keeps the deps with an update or a
 * warning and drops package files left without deps; branches are updates by
 * nature and are kept. Repository-level `problems` and every other key stay.
 */
export function selectReport(report: unknown, sel: ReportSelection): unknown {
  if (selectsAll(sel) || !isRecord(report) || !isRecord(report.repositories)) return report;
  const repositories: Record<string, unknown> = {};
  for (const [name, repo] of Object.entries(report.repositories)) {
    if (!isRecord(repo)) {
      repositories[name] = repo;
      continue;
    }
    const out: Record<string, unknown> = { ...repo };
    if (isRecord(repo.packageFiles)) {
      const packageFiles: Record<string, unknown> = {};
      for (const [manager, files] of Object.entries(repo.packageFiles)) {
        if (!Array.isArray(files)) continue;
        const kept: unknown[] = [];
        for (const file of files) {
          if (!isRecord(file) || !matchesPackageFile(file.packageFile, sel.packageFiles)) continue;
          if (sel.scope === "all" || !Array.isArray(file.deps)) {
            kept.push(file);
            continue;
          }
          const deps = file.deps.filter(keepsDep);
          if (deps.length > 0) kept.push({ ...file, deps });
        }
        if (kept.length > 0) packageFiles[manager] = kept;
      }
      out.packageFiles = packageFiles;
    }
    if (Array.isArray(repo.branches) && sel.packageFiles?.length) {
      out.branches = repo.branches.flatMap((branch) => {
        if (!isRecord(branch) || !Array.isArray(branch.upgrades)) return [];
        const upgrades = branch.upgrades.filter((u) => isRecord(u) && matchesPackageFile(u.packageFile, sel.packageFiles));
        return upgrades.length > 0 ? [{ ...branch, upgrades }] : [];
      });
    }
    repositories[name] = out;
  }
  return { ...report, repositories };
}

export interface PackageFileEntry {
  manager: string;
  packageFile: string;
  deps: number;
  updates: number;
}

/**
 * What stands in for a report that does not fit: counts, and the package files
 * with the most updates first, so the caller can pick `packageFiles` for the
 * next run. `omitted: true` marks it; the report-reading tools refuse it.
 */
export function omittedReport(report: unknown, bytes: number, maxBytes: number): Record<string, unknown> {
  const entries: PackageFileEntry[] = [];
  let repoCount = 0;
  const repositories = isRecord(report) && isRecord(report.repositories) ? report.repositories : {};
  for (const repo of Object.values(repositories)) {
    repoCount++;
    if (!isRecord(repo) || !isRecord(repo.packageFiles)) continue;
    for (const [manager, files] of Object.entries(repo.packageFiles)) {
      if (!Array.isArray(files)) continue;
      for (const file of files) {
        if (!isRecord(file)) continue;
        const deps = Array.isArray(file.deps) ? file.deps : [];
        const updates = deps.reduce<number>(
          (n, d) => n + (isRecord(d) && Array.isArray(d.updates) ? d.updates.length : 0),
          0,
        );
        entries.push({ manager, packageFile: String(file.packageFile), deps: deps.length, updates });
      }
    }
  }
  entries.sort((a, b) => b.updates - a.updates || a.packageFile.localeCompare(b.packageFile));
  return {
    omitted: true,
    bytes,
    maxBytes,
    repoCount,
    depCount: entries.reduce((n, e) => n + e.deps, 0),
    updateCount: entries.reduce((n, e) => n + e.updates, 0),
    packageFileCount: entries.length,
    packageFiles: entries.slice(0, INDEX_MAX_PACKAGE_FILES),
  };
}

/** True for the stand-in `omittedReport` returns (bare, or under a `dry_run` summary's `report`). */
export function isOmittedReport(input: unknown): boolean {
  const report = isRecord(input) && isRecord(input.report) ? input.report : input;
  return isRecord(report) && report.omitted === true && !("repositories" in report);
}

export const OMITTED_REPORT_ERROR =
  "This is not a report: dry_run left the report out because it was over the service's size limit, and returned an index of package files instead. Run dry_run again with `packageFiles` (and `reportScope: \"updates\"`) set to the files you need, and pass that report.";
