#!/usr/bin/env node
/**
 * Release gate for the Changesets packages (`@openma/cli`, `@openma/core`,
 * `@openma/sdk`, and `@openma/server`).
 *
 * Pull requests:
 * - Print a non-blocking `::notice::` for each pull request merged to the base
 *   branch since that package's previous `@openma/<name>@*` tag whose commit
 *   changed files that ship in the npm package. Those notices do not fail CI.
 * - Fail when those shipped files change and the PR adds neither a changeset
 *   for the package nor an empty changeset (`pnpm changeset --empty`).
 *   Test-only edits and devDependency bumps do not need a changeset.
 * - Fail when a changeset or a version bump is minor or major and the PR does
 *   not have `release:minor` or `release:major`. A patch bump needs no label.
 * - When `package.json` version changes (the Version Packages PR), fail unless
 *   the new CHANGELOG entry covers every such pull request since the previous
 *   tag, the heading matches the version, and `.changeset/pre.json` agrees
 *   with the npm dist-tag changesets will publish (`latest`, or the pre tag).
 * - Fail when the version already has a tag at a commit that is not part of
 *   HEAD's history. A tag at HEAD, or at an ancestor of HEAD, is accepted:
 *   GitHub checks out `pull/<n>/merge`, so a post-publish sync pull request
 *   runs against an ephemeral merge commit whose history contains the release
 *   tip the tag points at.
 *
 * `node scripts/release-check.mjs --publish` is the same coverage check at
 * publish time (version ahead of the previous tag). It does not read labels.
 * The publish path keeps the stricter rule: the tag it publishes must point at
 * the exact commit that is published.
 *
 * `node scripts/release-check.mjs --check-cut [--base-ref HEAD] [--release-ref origin/release]`
 * blocks cutting `release` from `main` when `origin/release` still carries a
 * published package version ahead of `main` (unsynced release).
 *
 * `node scripts/release-check.mjs --pack-check` runs `npm pack --dry-run --json`
 * on every public package after build, validating package visibility, OIDC
 * repository metadata, packed entrypoints, and absence of secret files.
 *
 * `node scripts/release-check.mjs --publish-plan [--write-github-output]`
 * checks npm to list unpublished public package versions and fails loudly when
 * a Version Packages commit has nothing unpublished to ship.
 *
 * `node scripts/release-check.mjs --verify-published` verifies after
 * `changesets/action` that every expected package version is live on npm with
 * the expected dist-tag, SLSA OIDC provenance attestation, and remote git tag.
 *
 * `node scripts/release-check.mjs --audit` reports historical tags. It always
 * exits 0. `--registry` also compares npm dist-tags.
 *
 * This does not bump versions, publish, or create tags.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const TAG_RE = /^(@openma\/[^@]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const CHANGESET_FILE_RE = /^\.changeset\/[^/]+\.md$/;
const PUBLISH_JSON_KEYS = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
  "bin",
  "files",
  "main",
  "types",
  "exports",
  "engines",
];
const FORBIDDEN_PACK_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.dev\.vars(?:\..+)?|credentials(?:\.[^/]+)?\.json)$|\.(?:pem|key|p12|pfx)$/i;
const GITHUB_REPO_URL_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+$/i;
const RUNTIME_DEP_SECTIONS = ["dependencies", "peerDependencies", "optionalDependencies"];

function normalizeRepoUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  return rawUrl.trim().replace(/^git\+/, "").replace(/\.git$/, "").replace(/\/+$/, "");
}

function normalizePackPath(rawPath) {
  return String(rawPath).replace(/^\.\//, "").replaceAll("\\", "/");
}

function collectExportPaths(value, out) {
  if (typeof value === "string") {
    if (value.startsWith("./") || !value.startsWith("#")) out.add(normalizePackPath(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportPaths(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) collectExportPaths(child, out);
  }
}

export function requiredPackEntrypoints(manifest) {
  const required = new Set(["package.json"]);
  if (Array.isArray(manifest.files) && manifest.files.includes("README.md")) {
    required.add("README.md");
  }
  if (typeof manifest.bin === "string" && manifest.bin.trim()) {
    required.add(normalizePackPath(manifest.bin));
  } else if (manifest.bin && typeof manifest.bin === "object") {
    for (const target of Object.values(manifest.bin)) {
      if (typeof target === "string" && target.trim()) required.add(normalizePackPath(target));
    }
  }
  if (typeof manifest.main === "string" && manifest.main.trim()) {
    required.add(normalizePackPath(manifest.main));
  }
  if (typeof manifest.types === "string" && manifest.types.trim()) {
    required.add(normalizePackPath(manifest.types));
  }
  if (manifest.exports) collectExportPaths(manifest.exports, required);
  return [...required].sort();
}

export function validatePublishManifest(manifest, pkgDir, { expectedRepoUrl } = {}) {
  const name = typeof manifest?.name === "string" ? manifest.name : pkgDir;
  const errors = [];
  if (manifest?.private === true) {
    errors.push(`${name}: public package must not set private: true`);
  }
  if (manifest?.publishConfig?.access !== "public") {
    errors.push(`${name}: publishConfig.access must be "public" for scoped npm publishing`);
  }
  const repoUrl = normalizeRepoUrl(
    typeof manifest?.repository === "string" ? manifest.repository : manifest?.repository?.url,
  );
  if (!GITHUB_REPO_URL_RE.test(repoUrl)) {
    errors.push(`${name}: repository.url must be a canonical https://github.com/<owner>/<repo> URL for npm OIDC provenance`);
  } else if (expectedRepoUrl && repoUrl.toLowerCase() !== normalizeRepoUrl(expectedRepoUrl).toLowerCase()) {
    errors.push(`${name}: repository.url is ${repoUrl}, expected ${normalizeRepoUrl(expectedRepoUrl)}`);
  }
  const repoDir = typeof manifest?.repository === "object" && manifest.repository ? manifest.repository.directory : null;
  if (repoDir !== pkgDir) {
    errors.push(`${name}: repository.directory must be ${JSON.stringify(pkgDir)} for npm OIDC provenance (got ${JSON.stringify(repoDir ?? null)})`);
  }
  if (!Array.isArray(manifest?.files) || !manifest.files.includes("dist")) {
    errors.push(`${name}: files must include "dist"`);
  }
  for (const section of RUNTIME_DEP_SECTIONS) {
    const deps = manifest?.[section];
    if (!deps || typeof deps !== "object") continue;
    for (const [depName, spec] of Object.entries(deps)) {
      if (depName.startsWith("@open-managed-agents/")) {
        errors.push(`${name}: ${section}.${depName} depends on private internal package ${depName}; bundle private internals instead of publishing a dependency on them`);
      }
      if (typeof spec === "string" && spec.trim().startsWith("workspace:")) {
        errors.push(`${name}: ${section}.${depName} uses ${JSON.stringify(spec)}; publishable packages cannot ship workspace: specifiers`);
      }
    }
  }
  return errors;
}

export function validatePackResult(pkg, manifest, packEntry) {
  const errors = [];
  const files = Array.isArray(packEntry?.files)
    ? packEntry.files.map((entry) => normalizePackPath(entry?.path ?? "")).filter(Boolean)
    : null;
  if (!files || files.length === 0) {
    return [`${pkg.name}: npm pack --dry-run returned no files`];
  }
  const fileSet = new Set(files);
  for (const requiredPath of requiredPackEntrypoints(manifest)) {
    if (!fileSet.has(requiredPath)) {
      errors.push(`${pkg.name}: packed tarball is missing declared entrypoint ${requiredPath} (did build run?)`);
    }
  }
  for (const file of files) {
    if (FORBIDDEN_PACK_FILE_RE.test(file)) {
      errors.push(`${pkg.name}: packed tarball includes forbidden secret/config file ${file}`);
    }
  }
  return errors;
}

export function expectedDistTag(version, preState) {
  const parsed = parseVersion(version);
  if (parsed.prerelease) {
    return preState?.mode === "pre" && typeof preState.tag === "string"
      ? preState.tag
      : parsed.prerelease.split(".")[0];
  }
  return preState?.mode === "pre" && typeof preState.tag === "string" ? preState.tag : "latest";
}

export function evaluatePublishPlan(packages, registryVersionsByName, { isVersionCommit = false } = {}) {
  const unpublished = [];
  const alreadyPublished = [];
  for (const pkg of packages) {
    const published = new Set(registryVersionsByName[pkg.name] ?? []);
    if (published.has(pkg.version)) {
      alreadyPublished.push({ name: pkg.name, version: pkg.version });
    } else {
      unpublished.push({ name: pkg.name, version: pkg.version, distTag: pkg.distTag });
    }
  }
  const errors = [];
  if (unpublished.length === 0 && isVersionCommit) {
    const summary = alreadyPublished.map((entry) => `${entry.name}@${entry.version}`).join(", ") || "(none)";
    errors.push(
      `HEAD is a version commit on release but every public package version is already published on npm (${summary}); refusing silent no-op publish`,
    );
  }
  return {
    shouldPublish: unpublished.length > 0,
    unpublished,
    alreadyPublished,
    errors,
  };
}

export function evaluatePublishedPackageState(expected, { publishedOutput, registryByName, remoteTags } = {}) {
  const errors = [];
  if (!Array.isArray(expected) || expected.length === 0) {
    return {
      errors: ["no expected packages were provided for post-publish verification"],
      rows: [],
    };
  }
  if (publishedOutput !== "true") {
    const list = expected.map((entry) => `${entry.name}@${entry.version}`).join(", ");
    errors.push(`changesets/action reported published=${JSON.stringify(publishedOutput ?? "")} when ${expected.length} package(s) were expected to publish (${list})`);
  }
  const rows = [];
  for (const item of expected) {
    const info = registryByName?.[item.name] ?? null;
    const tag = `${item.name}@${item.version}`;
    const tagPresent = Boolean(remoteTags?.[tag]);
    const liveVersionOk = info?.version === item.version;
    const distTagOk = info?.distTags?.[item.distTag] === item.version;
    const provenanceOk = Boolean(info?.hasProvenance);
    if (!liveVersionOk) {
      errors.push(`${tag}: not found on npm registry (observed ${JSON.stringify(info?.version ?? null)})`);
    }
    if (!distTagOk) {
      errors.push(`${tag}: npm dist-tag ${JSON.stringify(item.distTag)} points to ${JSON.stringify(info?.distTags?.[item.distTag] ?? null)}, expected ${JSON.stringify(item.version)}`);
    }
    if (!provenanceOk) {
      errors.push(`${tag}: npm registry metadata is missing OIDC SLSA provenance attestation`);
    }
    if (!tagPresent) {
      errors.push(`${tag}: expected git tag is missing on origin`);
    }
    rows.push({
      name: item.name,
      version: item.version,
      distTag: item.distTag,
      liveVersionOk,
      distTagOk,
      provenanceOk,
      tagPresent,
    });
  }
  return { errors, rows };
}

export function parseVersion(version) {
  const match = VERSION_RE.exec(version);
  if (!match) {
    throw new Error(`Version must be x.y.z or x.y.z-prerelease, got ${JSON.stringify(version)}`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    raw: version,
  };
}

/** @returns {"major" | "minor" | "patch" | "prerelease" | "promotion" | "same" | "downgrade"} */
export function classifyBump(previous, next) {
  if (next.major !== previous.major) return next.major > previous.major ? "major" : "downgrade";
  if (next.minor !== previous.minor) return next.minor > previous.minor ? "minor" : "downgrade";
  if (next.patch !== previous.patch) return next.patch > previous.patch ? "patch" : "downgrade";
  if (previous.prerelease && !next.prerelease) return "promotion";
  if (!previous.prerelease && next.prerelease) return "downgrade";
  if (previous.prerelease && next.prerelease && previous.prerelease !== next.prerelease) {
    return "prerelease";
  }
  return "same";
}

/**
 * Label required by a package.json version change.
 * `promotion` compares the stable x.y.z with the previous stable release
 * (or 0.0.0 when this package has never had a stable tag).
 * @returns {"major" | "minor" | "downgrade" | null}
 */
export function versionBumpLabel(previous, next, previousStable) {
  const kind = classifyBump(previous, next);
  if (kind === "major" || kind === "minor" || kind === "downgrade") return kind;
  if (kind !== "promotion") return null;
  const baseline = previousStable ?? parseVersion("0.0.0");
  const promoted = classifyBump(baseline, { ...next, prerelease: null, raw: stripPrerelease(next.raw) });
  if (promoted === "major" || promoted === "minor" || promoted === "downgrade") return promoted;
  return null;
}

function stripPrerelease(version) {
  return version.split("-")[0];
}

export function parseReleaseTag(tag) {
  const match = TAG_RE.exec(tag);
  if (!match) return null;
  return { name: match[1], version: match[2], tag };
}

export function parseChangeset(markdown) {
  const normalized = markdown.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---")) return { empty: false, releases: [] };
  const close = normalized.indexOf("\n---", 3);
  if (close === -1) return { empty: false, releases: [] };
  const body = normalized.slice(normalized.indexOf("\n") + 1, close).trim();
  if (!body) return { empty: true, releases: [] };
  const releases = [];
  for (const line of body.split(/\r?\n/)) {
    const parsed = /^["']?(@?[^"']+?)["']?\s*:\s*(patch|minor|major)\s*$/.exec(line.trim());
    if (parsed) releases.push({ name: parsed[1], type: parsed[2] });
  }
  return { empty: releases.length === 0, releases };
}

export function isChangesetPath(file) {
  return CHANGESET_FILE_RE.test(file) && file !== ".changeset/README.md";
}

/** Pull request numbers from GitHub squash subjects. `(#10)` only. */
export function extractPrNumbers(message) {
  const numbers = [];
  for (const match of message.matchAll(/\(#(\d+)\)/g)) numbers.push(Number(match[1]));
  return numbers;
}

export function mentionsPr(notes, number) {
  return new RegExp(`(^|[^0-9])#${number}(?![0-9])`).test(notes);
}

/** Accept a 7+ hex token that is a prefix of `sha`, or the full sha. */
export function mentionsSha(notes, sha) {
  const full = sha.toLowerCase();
  for (const match of notes.matchAll(/(?:^|[^0-9a-f])([0-9a-f]{7,})/gi)) {
    const token = match[1].toLowerCase();
    if (full.startsWith(token) || token.startsWith(full)) return true;
  }
  return false;
}

export function changelogHasHeading(markdown, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^##\\s+v?${escaped}(?:\\s|$)`, "m").test(markdown);
}

export function changelogVersions(markdown) {
  const versions = [];
  for (const match of markdown.matchAll(/^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/gm)) {
    versions.push(match[1]);
  }
  return versions;
}

/**
 * @param {"major" | "minor" | "downgrade" | null} kind
 * @param {readonly string[]} labels
 */
export function versionLabelErrors(kind, labels, previous, next) {
  if (kind == null) return [];
  const present = new Set(labels);
  if (kind === "minor") {
    if (present.has("release:minor")) return [];
    return [`version ${previous} -> ${next} is a minor bump; add the release:minor label or keep the bump to a patch`];
  }
  if (kind === "major") {
    if (present.has("release:major")) return [];
    return [`version ${previous} -> ${next} is a major bump; add the release:major label or keep the bump to a patch`];
  }
  return [`version ${previous} -> ${next} does not increase the version`];
}

export function changesetLabelErrors(changesets, labels) {
  const present = new Set(labels);
  const errors = [];
  const needs = new Set();
  for (const changeset of changesets) {
    for (const release of changeset.releases) {
      if (release.type === "minor" || release.type === "major") needs.add(release.type);
    }
  }
  if (needs.has("minor") && !present.has("release:minor")) {
    errors.push("a changeset requests a minor bump; add the release:minor label or change it to a patch");
  }
  if (needs.has("major") && !present.has("release:major")) {
    errors.push("a changeset requests a major bump; add the release:major label or change it to a patch");
  }
  return errors;
}

export function distIntentErrors(version, preState) {
  let parsed;
  try {
    parsed = parseVersion(version);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  if (parsed.prerelease) {
    const ident = parsed.prerelease.split(".")[0];
    if (!preState || preState.mode !== "pre") {
      return [`version ${version} is a prerelease but .changeset/pre.json is not in pre mode, so changesets would not publish the ${ident} dist-tag`];
    }
    if (preState.tag !== ident) {
      return [`version ${version} uses prerelease ${ident} but .changeset/pre.json tag is ${JSON.stringify(preState.tag)}`];
    }
    return [];
  }
  if (preState?.mode === "pre") {
    return [`version ${version} is stable but .changeset/pre.json is in pre mode, so changesets would publish dist-tag ${JSON.stringify(preState.tag)} instead of latest`];
  }
  return [];
}

export function compareVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (!left.prerelease && !right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  const a = left.prerelease.split(".");
  const b = right.prerelease.split(".");
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] === undefined) return -1;
    if (b[index] === undefined) return 1;
    const aNum = /^\d+$/.test(a[index]) ? Number(a[index]) : null;
    const bNum = /^\d+$/.test(b[index]) ? Number(b[index]) : null;
    if (aNum != null && bNum != null && aNum !== bNum) return aNum - bNum;
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function registryDistTagErrors(packageName, versions, distTags) {
  const parsed = [];
  for (const version of versions) {
    try {
      parsed.push(parseVersion(version));
    } catch {
      // Ignore non-semver rows from the registry.
    }
  }
  const errors = [];
  const stables = parsed.filter((version) => !version.prerelease);
  const highestStable = maxVersion(stables);
  if (highestStable && distTags.latest !== highestStable.raw) {
    errors.push(`${packageName} latest dist-tag is ${distTags.latest ?? "(missing)"}, expected ${highestStable.raw}`);
  }
  const idents = new Set(
    parsed.filter((version) => version.prerelease).map((version) => version.prerelease.split(".")[0]),
  );
  for (const ident of [...idents].sort()) {
    const group = parsed.filter((version) => version.prerelease?.split(".")[0] === ident);
    const highest = maxVersion(group);
    if (highest && distTags[ident] !== highest.raw) {
      errors.push(`${packageName} ${ident} dist-tag is ${distTags[ident] ?? "(missing)"}, expected ${highest.raw}`);
    }
  }
  return errors;
}

function maxVersion(versions) {
  return versions.reduce((best, version) => (best == null || compareVersions(version, best) > 0 ? version : best), null);
}

export function packageJsonAffectsPublish(beforeText, afterText) {
  if (afterText == null) return beforeText != null;
  let after;
  let before;
  try {
    after = JSON.parse(afterText);
  } catch {
    return true;
  }
  try {
    before = beforeText ? JSON.parse(beforeText) : {};
  } catch {
    before = {};
  }
  return PUBLISH_JSON_KEYS.some((key) => JSON.stringify(after[key] ?? null) !== JSON.stringify(before[key] ?? null));
}

export function isPublishableRelativePath(relativePath) {
  if (relativePath === "CHANGELOG.md") return false;
  if (relativePath.startsWith("test/") || relativePath.includes("/test/")) return false;
  if (/(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relativePath)) return false;
  return relativePath.startsWith("src/") || relativePath === "README.md" || relativePath === "package.json";
}

/**
 * @param {readonly { sha: string, subject: string, publishable: boolean, optOut: boolean }[]} commits
 * @param {ReadonlySet<string>} consumedCommits feature commits whose changeset was released into this changelog
 */
export function coverageErrors(packageName, version, notes, commits, consumedCommits) {
  const errors = [];
  for (const commit of commits) {
    if (!commit.publishable || commit.optOut) continue;
    if (consumedCommits.has(commit.sha)) continue;
    const numbers = extractPrNumbers(commit.subject);
    const covered = (numbers.length > 0 && numbers.every((number) => mentionsPr(notes, number)))
      || mentionsSha(notes, commit.sha);
    if (covered) continue;
    const label = numbers.length > 0 ? numbers.map((number) => `#${number}`).join(", ") : commit.sha.slice(0, 7);
    errors.push(`${packageName}@${version} changelog does not cover ${label} (${commit.subject})`);
  }
  return errors;
}

export function unreleasedNotices(packageName, previousTag, baseName, commits) {
  if (!previousTag) {
    return [`::notice::No previous ${packageName}@* tag is reachable from ${baseName}; unreleased pull requests were not listed.`];
  }
  const notices = [];
  const seen = new Set();
  for (const commit of commits) {
    if (!commit.publishable || commit.optOut) continue;
    const numbers = extractPrNumbers(commit.subject);
    if (numbers.length === 0) {
      notices.push(`::notice::Unreleased ${packageName} commit ${commit.sha.slice(0, 7)} on ${baseName} since ${previousTag} has no (#N): ${commit.subject}`);
      continue;
    }
    for (const number of numbers) {
      if (seen.has(number)) continue;
      seen.add(number);
      notices.push(`::notice::Unreleased ${packageName} PR #${number} on ${baseName} since ${previousTag}: ${commit.subject}`);
    }
  }
  return notices;
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\n$/, "");
}

function gitOk(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

function resolveBase(cwd, env) {
  const name = [env.BASE_REF, env.GITHUB_BASE_REF, "main"].find((value) => value && value.length > 0) ?? "main";
  for (const ref of [`origin/${name}`, name]) {
    if (gitOk(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) != null) {
      return { name, ref };
    }
  }
  throw new Error(`Cannot resolve base ref ${name}`);
}

function readJsonText(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Cannot parse ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function loadPublishedPackages(cwd) {
  const configPath = path.join(cwd, ".changeset", "config.json");
  const config = existsSync(configPath) ? readJsonText(readFileSync(configPath, "utf8"), configPath) : {};
  const ignore = new Set(config.ignore ?? []);
  const packages = [];
  for (const parent of ["packages", "apps"]) {
    const directory = path.join(cwd, parent);
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      const manifestPath = path.join(directory, name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = readJsonText(readFileSync(manifestPath, "utf8"), manifestPath);
      if (manifest.private === true) continue;
      if (typeof manifest.name !== "string" || ignore.has(manifest.name)) continue;
      packages.push({
        name: manifest.name,
        dir: path.posix.join(parent, name),
      });
    }
  }
  return packages.sort((left, right) => left.name.localeCompare(right.name));
}

function packageTags(cwd, packageName) {
  const listed = gitOk(cwd, ["tag", "--list", `${packageName}@*`]) ?? "";
  const tags = [];
  for (const tag of listed.split("\n").filter(Boolean)) {
    const parsed = parseReleaseTag(tag);
    if (!parsed || parsed.name !== packageName) continue;
    const sha = gitOk(cwd, ["rev-parse", `${tag}^{commit}`]);
    if (!sha) continue;
    const date = gitOk(cwd, ["log", "-1", "--format=%cI", sha]) ?? "";
    tags.push({ ...parsed, sha, date });
  }
  return tags;
}

function execStatus(cwd, args) {
  try {
    execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    return 0;
  } catch (error) {
    return typeof error === "object" && error && "status" in error ? error.status ?? 1 : 1;
  }
}

export function closestAncestorTag(cwd, tags, sha) {
  const ancestors = tags.filter((tag) => tag.sha !== sha && execStatus(cwd, ["merge-base", "--is-ancestor", tag.sha, sha]) === 0);
  const tips = ancestors.filter((tag) => !ancestors.some((other) => other.sha !== tag.sha
    && execStatus(cwd, ["merge-base", "--is-ancestor", tag.sha, other.sha]) === 0));
  tips.sort((left, right) => left.date < right.date ? -1 : left.date > right.date ? 1 : 0);
  return tips.at(-1) ?? null;
}

function fileList(cwd, sha, parent) {
  const args = parent
    ? ["diff", "--name-status", parent, sha]
    : ["diff-tree", "--no-commit-id", "--name-status", "-r", sha];
  const raw = gitOk(cwd, args) ?? "";
  const files = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    files.push({ status: parts[0][0], path: parts[parts.length - 1] });
  }
  return files;
}

function showText(cwd, rev, file) {
  return gitOk(cwd, ["show", `${rev}:${file}`]);
}

function listCommits(cwd, range) {
  const raw = gitOk(cwd, ["log", "--reverse", "--format=%H%x09%P%x09%s", range]);
  if (!raw) return [];
  return raw.split("\n").filter(Boolean).map((line) => {
    const [sha, parents, subject] = line.split("\t");
    const parentList = (parents || "").split(" ").filter(Boolean);
    return { sha, parents: parentList, parent: parentList[0] ?? null, subject };
  });
}

function classifyCommit(cwd, commit, pkg) {
  if (commit.parents.length > 1) return { publishable: false, optOut: false, added: [] };
  const files = fileList(cwd, commit.sha, commit.parent);
  const added = [];
  let publishable = false;
  for (const file of files) {
    if (file.status === "A" && isChangesetPath(file.path)) {
      const text = showText(cwd, commit.sha, file.path);
      if (text) added.push({ path: file.path, parsed: parseChangeset(text) });
    }
    if (!file.path.startsWith(`${pkg.dir}/`)) continue;
    const relative = file.path.slice(pkg.dir.length + 1);
    if (!isPublishableRelativePath(relative)) continue;
    if (relative === "package.json") {
      const after = file.status === "D" ? null : showText(cwd, commit.sha, file.path);
      const before = commit.parent ? showText(cwd, commit.parent, file.path) : null;
      if (!packageJsonAffectsPublish(before, after)) continue;
    }
    publishable = true;
  }
  const forPackage = added.flatMap((entry) => entry.parsed.releases.filter((release) => release.name === pkg.name));
  const optOut = publishable && forPackage.length === 0 && added.some((entry) => entry.parsed.empty);
  return { publishable, optOut, added };
}

function commitsTouchingPackage(cwd, fromSha, toSha, pkg) {
  if (!fromSha) return [];
  const listed = listCommits(cwd, `${fromSha}..${toSha}`);
  const described = listed.map((commit) => ({ ...commit, ...classifyCommit(cwd, commit, pkg) }));
  const addedByPath = new Map();
  for (const commit of described) {
    for (const entry of commit.added) addedByPath.set(entry.path, { commit: commit.sha, parsed: entry.parsed });
  }
  const consumed = new Set();
  for (const commit of described) {
    if (commit.parents.length > 1) continue;
    const files = fileList(cwd, commit.sha, commit.parent);
    const changelogUpdated = files.some((file) => file.path === `${pkg.dir}/CHANGELOG.md`);
    if (!changelogUpdated) continue;
    for (const file of files) {
      if (file.status !== "D") continue;
      const added = addedByPath.get(file.path);
      if (!added) continue;
      const listsPackage = added.parsed.releases.some((release) => release.name === pkg.name);
      if (listsPackage || added.parsed.empty) consumed.add(added.commit);
    }
  }
  return { commits: described, consumed };
}

function addedChangelog(cwd, fromSha, toSha, pkgDir) {
  if (!fromSha) return showText(cwd, toSha, `${pkgDir}/CHANGELOG.md`) ?? "";
  const diff = gitOk(cwd, ["diff", "-U0", fromSha, toSha, "--", `${pkgDir}/CHANGELOG.md`]) ?? "";
  return diff.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n");
}

function readPreState(text) {
  if (text == null) return null;
  const parsed = readJsonText(text, ".changeset/pre.json");
  return parsed;
}

function releaseLabels(env) {
  return (env.RELEASE_LABELS ?? env.PR_LABELS ?? "")
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
}

function enforceLabels(env) {
  return env.GITHUB_EVENT_NAME !== "push" && env.GITHUB_EVENT_NAME !== "workflow_dispatch";
}

function emitNotice(line) {
  const message = line.startsWith("::notice::") ? line.slice("::notice::".length) : line;
  const escaped = process.env.GITHUB_ACTIONS === "true"
    ? message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
    : message;
  console.log(`::notice::${escaped}`);
}

function fail(title, errors) {
  console.error(`${title}:`);
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
}

function workingManifest(cwd, pkg) {
  const manifestPath = path.join(cwd, pkg.dir, "package.json");
  return readJsonText(readFileSync(manifestPath, "utf8"), manifestPath);
}

function workingVersion(cwd, pkg) {
  const manifest = workingManifest(cwd, pkg);
  if (typeof manifest.version !== "string") throw new Error(`${pkg.dir}/package.json has no string version`);
  return manifest.version;
}

function versionAt(cwd, rev, pkg) {
  const text = showText(cwd, rev, `${pkg.dir}/package.json`);
  if (text == null) return null;
  const manifest = readJsonText(text, `${rev}:${pkg.dir}/package.json`);
  return typeof manifest.version === "string" ? manifest.version : null;
}

function previousStableVersion(cwd, pkg, rev) {
  const tags = packageTags(cwd, pkg.name).filter((tag) => !parseVersion(tag.version).prerelease);
  const previous = closestAncestorTag(cwd, tags, rev);
  return previous ? parseVersion(previous.version) : null;
}

function diffFiles(cwd, baseRef) {
  const raw = git(cwd, ["diff", "--name-status", `${baseRef}...HEAD`]);
  const files = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    files.push({ status: parts[0][0], path: parts[parts.length - 1] });
  }
  return files;
}

function changesetFromDiff(cwd, baseRef, file) {
  if (file.status === "D") {
    const text = showText(cwd, baseRef, file.path);
    return text ? parseChangeset(text) : null;
  }
  if (file.status === "A" || file.status === "M") {
    const absolute = path.join(cwd, file.path);
    if (!existsSync(absolute)) return null;
    return parseChangeset(readFileSync(absolute, "utf8"));
  }
  return null;
}

function missingChangesetErrors(cwd, baseRef, packages, files) {
  const errors = [];
  const added = [];
  for (const file of files) {
    if (!isChangesetPath(file.path) || file.status === "D") continue;
    const parsed = changesetFromDiff(cwd, baseRef, file);
    if (parsed) added.push(parsed);
  }
  if (added.some((changeset) => changeset.empty)) return errors;
  for (const pkg of packages) {
    const shipped = files.some((file) => {
      if (!file.path.startsWith(`${pkg.dir}/`)) return false;
      const relative = file.path.slice(pkg.dir.length + 1);
      if (!isPublishableRelativePath(relative)) return false;
      if (relative !== "package.json") return true;
      const before = showText(cwd, baseRef, file.path);
      const afterPath = path.join(cwd, file.path);
      const after = existsSync(afterPath) ? readFileSync(afterPath, "utf8") : null;
      return packageJsonAffectsPublish(before, after);
    });
    if (!shipped) continue;
    const covered = added.some((changeset) => changeset.releases.some((release) => release.name === pkg.name));
    if (!covered) {
      errors.push(`${pkg.name} shipped files changed without a changeset; add one, or \`pnpm changeset --empty\` when no release is intended`);
    }
  }
  return errors;
}

function evaluatePackageRelease(cwd, pkg, fromSha, toSha, version) {
  const errors = [];
  const changelog = showText(cwd, toSha, `${pkg.dir}/CHANGELOG.md`) ?? "";
  if (!changelogHasHeading(changelog, version)) {
    errors.push(`${pkg.dir}/CHANGELOG.md has no entry for ${version}`);
  }
  let preState = null;
  const preText = showText(cwd, toSha, ".changeset/pre.json");
  if (preText != null) preState = readPreState(preText);
  errors.push(...distIntentErrors(version, preState).map((error) => `${pkg.name}: ${error}`));
  if (!fromSha) return errors;
  const { commits, consumed } = commitsTouchingPackage(cwd, fromSha, toSha, pkg);
  const notes = addedChangelog(cwd, fromSha, toSha, pkg.dir);
  errors.push(...coverageErrors(pkg.name, version, notes, commits, consumed));
  return errors;
}

export function auditTag(cwd, tagName) {
  const parsed = parseReleaseTag(tagName);
  if (!parsed) return null;
  const packages = loadPublishedPackages(cwd);
  const pkg = packages.find((item) => item.name === parsed.name);
  if (!pkg) return null;
  const tags = packageTags(cwd, pkg.name);
  const tag = tags.find((item) => item.tag === tagName);
  if (!tag) return null;
  const previous = closestAncestorTag(cwd, tags, tag.sha);
  const version = versionAt(cwd, tag.sha, pkg);
  const changelog = showText(cwd, tag.sha, `${pkg.dir}/CHANGELOG.md`) ?? "";
  let preState = null;
  const preText = showText(cwd, tag.sha, ".changeset/pre.json");
  if (preText != null) preState = readPreState(preText);
  const versionMatch = version === parsed.version;
  const heading = changelogHasHeading(changelog, parsed.version);
  const distErrors = version ? distIntentErrors(version, preState) : ["missing package.json version"];
  const missing = [];
  if (previous && version) {
    const { commits, consumed } = commitsTouchingPackage(cwd, previous.sha, tag.sha, pkg);
    const notes = addedChangelog(cwd, previous.sha, tag.sha, pkg.dir);
    for (const commit of commits) {
      if (!commit.publishable || commit.optOut || consumed.has(commit.sha)) continue;
      const numbers = extractPrNumbers(commit.subject);
      const covered = (numbers.length > 0 && numbers.every((number) => mentionsPr(notes, number)))
        || mentionsSha(notes, commit.sha);
      if (!covered) missing.push({ sha: commit.sha, subject: commit.subject });
    }
  }
  return {
    tag: tag.tag,
    package: pkg.name,
    version: parsed.version,
    previousTag: previous?.tag ?? null,
    versionMatch,
    heading,
    distErrors,
    missing,
  };
}

export function changelogVersionsMissingTags(cwd) {
  const missing = [];
  for (const pkg of loadPublishedPackages(cwd)) {
    const markdown = existsSync(path.join(cwd, pkg.dir, "CHANGELOG.md"))
      ? readFileSync(path.join(cwd, pkg.dir, "CHANGELOG.md"), "utf8")
      : "";
    const tagged = new Set(packageTags(cwd, pkg.name).map((tag) => tag.version));
    const legacyPrefix = pkg.name === "@openma/cli" ? "cli-v" : pkg.name === "@openma/sdk" ? "sdk-v" : null;
    if (legacyPrefix) {
      const legacy = gitOk(cwd, ["tag", "--list", `${legacyPrefix}*`]) ?? "";
      for (const tag of legacy.split("\n").filter(Boolean)) {
        if (tag.startsWith(legacyPrefix)) tagged.add(tag.slice(legacyPrefix.length));
      }
    }
    for (const version of changelogVersions(markdown)) {
      if (!tagged.has(version)) missing.push({ package: pkg.name, version });
    }
  }
  return missing;
}

export function auditRepository(cwd) {
  const tags = [];
  for (const pkg of loadPublishedPackages(cwd)) {
    for (const tag of packageTags(cwd, pkg.name)) tags.push(tag.tag);
  }
  return {
    tags: tags.map((tag) => auditTag(cwd, tag)).filter(Boolean),
    untagged: changelogVersionsMissingTags(cwd),
  };
}

/**
 * The `@openma/<pkg>@<version>` tag this release would publish may already
 * exist:
 *
 * - No tag: the tag name is free.
 * - At HEAD: the release is already tagged at this commit.
 * - At an ancestor of HEAD: the release was tagged at an earlier commit that
 *   HEAD contains. GitHub checks out `pull/<n>/merge` for pull requests, so
 *   HEAD is an ephemeral merge commit whose history holds the release tip the
 *   tag points at. Post-publish sync pull requests look exactly like this.
 * - Anywhere else: the tag points at a history HEAD does not contain. That is a
 *   conflicting retag and must fail.
 *
 * `allowAncestor` is off for the publish path: there the tag has to point at
 * the exact commit that gets published.
 *
 * @returns {string|null} error message, or null when the tag is acceptable
 */
function plannedTagConflict(cwd, planned, headSha, { allowAncestor = false } = {}) {
  const existing = gitOk(cwd, ["rev-parse", `${planned}^{commit}`]);
  if (!existing || existing === headSha) return null;
  if (allowAncestor && execStatus(cwd, ["merge-base", "--is-ancestor", existing, headSha]) === 0) return null;
  return `${planned} already points at ${existing.slice(0, 7)}, not ${headSha.slice(0, 7)}`;
}

function checkPullRequest(cwd, env) {
  const base = resolveBase(cwd, env);
  const packages = loadPublishedPackages(cwd);
  const labels = releaseLabels(env);
  const files = diffFiles(cwd, base.ref);
  const errors = [];
  if (enforceLabels(env)) {
    const changesets = [];
    for (const file of files) {
      if (!isChangesetPath(file.path)) continue;
      const parsed = changesetFromDiff(cwd, base.ref, file);
      if (parsed) changesets.push(parsed);
    }
    errors.push(...changesetLabelErrors(changesets, labels));
  }
  errors.push(...missingChangesetErrors(cwd, base.ref, packages, files));

  for (const pkg of packages) {
    errors.push(...validatePublishManifest(workingManifest(cwd, pkg), pkg.dir));
    const tags = packageTags(cwd, pkg.name);
    const baseSha = git(cwd, ["rev-parse", `${base.ref}^{commit}`]);
    const previous = closestAncestorTag(cwd, tags, baseSha);
    const range = previous ? commitsTouchingPackage(cwd, previous.sha, baseSha, pkg) : { commits: [] };
    const notices = unreleasedNotices(pkg.name, previous?.tag ?? null, base.ref, range.commits);
    for (const notice of notices) emitNotice(notice);
    if (notices.length === 0 && previous) {
      console.log(`No unreleased ${pkg.name} changes on ${base.ref} since ${previous.tag}.`);
    }

    const baseVersion = versionAt(cwd, base.ref, pkg);
    const headVersion = workingVersion(cwd, pkg);
    if (!baseVersion || baseVersion === headVersion) continue;
    if (enforceLabels(env)) {
      let previousParsed;
      let nextParsed;
      try {
        previousParsed = parseVersion(baseVersion);
        nextParsed = parseVersion(headVersion);
      } catch (error) {
        errors.push(`${pkg.name}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const headSha = git(cwd, ["rev-parse", "HEAD"]);
      const stable = previousStableVersion(cwd, pkg, headSha);
      const kind = versionBumpLabel(previousParsed, nextParsed, stable);
      errors.push(...versionLabelErrors(kind, labels, baseVersion, headVersion).map((error) => `${pkg.name}: ${error}`));
    }
    const headSha = git(cwd, ["rev-parse", "HEAD"]);
    const fromSha = previous?.sha ?? null;
    if (fromSha && execStatus(cwd, ["merge-base", "--is-ancestor", fromSha, headSha]) === 0) {
      errors.push(...evaluatePackageRelease(cwd, pkg, fromSha, "HEAD", headVersion));
    } else {
      errors.push(...evaluatePackageRelease(cwd, pkg, null, "HEAD", headVersion));
    }
    const planned = `${pkg.name}@${headVersion}`;
    const conflict = plannedTagConflict(cwd, planned, headSha, { allowAncestor: true });
    if (conflict) errors.push(conflict);
  }
  if (errors.length > 0) fail("release check failed", errors);
  else console.log("release check passed.");
}

function checkPublish(cwd, env) {
  const packages = loadPublishedPackages(cwd);
  const headSha = git(cwd, ["rev-parse", "HEAD"]);
  const errors = [];
  for (const pkg of packages) {
    errors.push(...validatePublishManifest(workingManifest(cwd, pkg), pkg.dir));
    const tags = packageTags(cwd, pkg.name);
    const previous = closestAncestorTag(cwd, tags, headSha);
    const headVersion = workingVersion(cwd, pkg);
    const previousVersion = previous ? versionAt(cwd, previous.sha, pkg) : null;
    const releasing = previousVersion !== headVersion;
    const range = previous && !releasing ? commitsTouchingPackage(cwd, previous.sha, headSha, pkg) : { commits: [] };
    const notices = unreleasedNotices(pkg.name, previous?.tag ?? null, "HEAD", range.commits);
    if (!releasing) {
      for (const notice of notices) emitNotice(notice);
      if (notices.length === 0 && previous) {
        console.log(`No unreleased ${pkg.name} changes since ${previous.tag}.`);
      }
      continue;
    }
    console.log(`Publishing ${pkg.name}@${headVersion} (previous tag ${previous?.tag ?? "(none)"}).`);
    errors.push(...evaluatePackageRelease(cwd, pkg, previous?.sha ?? null, "HEAD", headVersion));
    const planned = `${pkg.name}@${headVersion}`;
    // The publish path stays strict: the tag must point at the commit that is
    // published, not merely at one of its ancestors.
    const conflict = plannedTagConflict(cwd, planned, headSha);
    if (conflict) errors.push(conflict);
  }
  if (env.GITHUB_REF?.startsWith("refs/tags/")) {
    const tag = env.GITHUB_REF.slice("refs/tags/".length);
    const parsed = parseReleaseTag(tag);
    if (!parsed) errors.push(`tag ${tag} is not an @openma/<package>@<version> tag`);
    else {
      const pkg = packages.find((item) => item.name === parsed.name);
      if (!pkg) errors.push(`tag ${tag} does not name a published package`);
      else if (workingVersion(cwd, pkg) !== parsed.version) {
        errors.push(`tag ${tag} does not match ${pkg.dir}/package.json version ${workingVersion(cwd, pkg)}`);
      }
    }
  }
  if (errors.length > 0) fail("release publish check failed", errors);
  else console.log("release publish check passed.");
}

function printAudit(cwd, registry) {
  const report = auditRepository(cwd);
  for (const tag of report.tags) {
    const problems = [
      ...(!tag.versionMatch ? ["package.json version does not match the tag"] : []),
      ...(!tag.heading ? ["CHANGELOG has no heading for the tag version"] : []),
      ...tag.distErrors,
      ...tag.missing.map((commit) => `${commit.sha.slice(0, 7)} ${commit.subject}`),
    ];
    if (problems.length === 0) {
      console.log(`PASS ${tag.tag} previous=${tag.previousTag ?? "(none)"}`);
    } else {
      console.log(`FAIL ${tag.tag} previous=${tag.previousTag ?? "(none)"}`);
      for (const problem of problems) console.log(`  ${problem}`);
    }
  }
  if (report.untagged.length === 0) console.log("PASS every CHANGELOG version has a git tag");
  else {
    console.log("FAIL CHANGELOG versions with no git tag:");
    for (const entry of report.untagged) console.log(`  ${entry.package}@${entry.version}`);
  }
  if (registry) {
    for (const pkg of loadPublishedPackages(cwd)) {
      const versions = JSON.parse(execFileSync("npm", ["view", pkg.name, "versions", "--json"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }));
      const distTags = JSON.parse(execFileSync("npm", ["view", pkg.name, "dist-tags", "--json"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }));
      const errors = registryDistTagErrors(pkg.name, versions, distTags);
      if (errors.length === 0) console.log(`PASS ${pkg.name} npm dist-tags`);
      else {
        console.log(`FAIL ${pkg.name} npm dist-tags`);
        for (const error of errors) console.log(`  ${error}`);
      }
    }
  }
}

export function cutSafetyErrors(cwd, { baseRef = "HEAD", releaseRef = "origin/release" } = {}) {
  const baseSha = gitOk(cwd, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
  if (!baseSha) return [`cannot resolve base ref ${baseRef}`];
  const releaseSha = gitOk(cwd, ["rev-parse", "--verify", "--quiet", `${releaseRef}^{commit}`]);
  if (!releaseSha) return [];
  if (execStatus(cwd, ["merge-base", "--is-ancestor", releaseSha, baseSha]) === 0) return [];

  const errors = [];
  for (const pkg of loadPublishedPackages(cwd)) {
    const releaseVer = versionAt(cwd, releaseSha, pkg);
    const baseVer = versionAt(cwd, baseSha, pkg);
    if (!releaseVer || !baseVer) continue;
    try {
      if (compareVersions(parseVersion(releaseVer), parseVersion(baseVer)) > 0) {
        errors.push(
          `${pkg.name} on ${releaseRef} (${releaseVer}) is ahead of ${baseRef} (${baseVer}); merge the release → main sync PR before cutting a new release`,
        );
      }
    } catch (error) {
      errors.push(`${pkg.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

function npmBinary() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function npmExec(cwd, args) {
  return execFileSync(npmBinary(), args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseJsonArrayFromStdout(raw, label) {
  const start = raw.indexOf("[");
  if (start === -1) throw new Error(`Expected JSON array from ${label}`);
  return JSON.parse(raw.slice(start));
}

function checkPackDryRun(cwd) {
  const packages = loadPublishedPackages(cwd);
  const errors = [];
  for (const pkg of packages) {
    const manifest = workingManifest(cwd, pkg);
    errors.push(...validatePublishManifest(manifest, pkg.dir));
    let packOutput;
    try {
      packOutput = npmExec(path.join(cwd, pkg.dir), ["pack", "--dry-run", "--json"]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      errors.push(`${pkg.name}: npm pack --dry-run failed: ${detail}`);
      continue;
    }
    let parsed;
    try {
      parsed = parseJsonArrayFromStdout(packOutput, `npm pack --dry-run (${pkg.name})`);
    } catch (error) {
      errors.push(`${pkg.name}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const entry = parsed[0];
    const packErrors = validatePackResult(pkg, manifest, entry);
    errors.push(...packErrors);
    if (packErrors.length === 0) {
      console.log(`PACK OK ${pkg.name}@${manifest.version} (${entry.files.length} files, ${entry.unpackedSize} bytes unpacked)`);
    }
  }
  if (errors.length > 0) fail("release pack check failed", errors);
  else console.log("release pack check passed.");
}

function fetchNpmVersions(cwd, packageName) {
  try {
    const raw = npmExec(cwd, ["view", packageName, "versions", "--json"]);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : typeof parsed === "string" ? [parsed] : [];
  } catch (error) {
    const stderr = typeof error === "object" && error && "stderr" in error ? String(error.stderr ?? "") : "";
    const stdout = typeof error === "object" && error && "stdout" in error ? String(error.stdout ?? "") : "";
    if (/E404|404 Not Found/i.test(`${stderr}\n${stdout}`)) return [];
    throw error;
  }
}

function isHeadVersionCommit(cwd, packages) {
  const subject = gitOk(cwd, ["log", "-1", "--format=%s", "HEAD"]) ?? "";
  if (/^chore:\s*version packages\b/i.test(subject.trim())) return true;
  const parent = gitOk(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^^{commit}"]);
  if (!parent) return false;
  for (const pkg of packages) {
    const before = versionAt(cwd, parent, pkg);
    const after = workingVersion(cwd, pkg);
    if (before && before !== after) return true;
  }
  return false;
}

function runPublishPlan(cwd, env, argv) {
  const packages = loadPublishedPackages(cwd);
  const prePath = path.join(cwd, ".changeset", "pre.json");
  const preState = existsSync(prePath) ? readPreState(readFileSync(prePath, "utf8")) : null;
  const enriched = packages.map((pkg) => {
    const version = workingVersion(cwd, pkg);
    return {
      ...pkg,
      version,
      distTag: expectedDistTag(version, preState),
    };
  });
  const registryVersionsByName = {};
  for (const pkg of enriched) {
    registryVersionsByName[pkg.name] = fetchNpmVersions(cwd, pkg.name);
  }
  const plan = evaluatePublishPlan(enriched, registryVersionsByName, {
    isVersionCommit: isHeadVersionCommit(cwd, packages),
  });
  console.log(JSON.stringify(plan, null, 2));
  if (argv.includes("--write-github-output") && env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `should_publish=${plan.shouldPublish ? "true" : "false"}\nexpected_packages=${JSON.stringify(plan.unpublished)}\n`,
    );
  }
  if (plan.errors.length > 0) {
    fail("release publish plan failed", plan.errors);
  }
}

function fetchRegistryPackageInfo(cwd, name, version) {
  try {
    const pkgRaw = npmExec(cwd, ["view", `${name}@${version}`, "--json"]);
    const pkgMeta = JSON.parse(pkgRaw);
    const distTagsRaw = npmExec(cwd, ["view", name, "dist-tags", "--json"]);
    const distTags = JSON.parse(distTagsRaw);
    return {
      version: typeof pkgMeta?.version === "string" ? pkgMeta.version : null,
      distTags: distTags && typeof distTags === "object" ? distTags : {},
      hasProvenance: Boolean(pkgMeta?.dist?.attestations?.provenance?.predicateType),
    };
  } catch {
    return null;
  }
}

function remoteTagExists(cwd, tag) {
  const output = gitOk(cwd, ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]);
  return Boolean(output && output.trim().length > 0);
}

function writePublishSummary(env, rows, errors) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const lines = [
    "### npm Publish Verification",
    "",
    "| Package | Version | Dist-tag | Live on npm | Provenance (OIDC) | Git tag |",
    "|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const url = `https://www.npmjs.com/package/${row.name}/v/${row.version}`;
    lines.push(
      `| [\`${row.name}\`](${url}) | \`${row.version}\` | \`${row.distTag}\` | ${row.liveVersionOk && row.distTagOk ? "yes" : "NO"} | ${row.provenanceOk ? "SLSA OIDC" : "MISSING"} | ${row.tagPresent ? "yes" : "NO"} |`,
    );
  }
  if (errors.length > 0) {
    lines.push("", "**Verification failures:**", ...errors.map((error) => `- ${error}`));
  }
  lines.push("");
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

async function runVerifyPublished(cwd, env) {
  let expected = [];
  if (env.EXPECTED_PACKAGES) {
    expected = readJsonText(env.EXPECTED_PACKAGES, "EXPECTED_PACKAGES");
  }
  const publishedOutput = env.CHANGESETS_PUBLISHED ?? "";
  const maxAttempts = Number(env.PUBLISH_VERIFY_ATTEMPTS ?? 6);
  const delayMs = Number(env.PUBLISH_VERIFY_DELAY_MS ?? 5000);

  let evaluation = { errors: [], rows: [] };
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt += 1) {
    const registryByName = {};
    const remoteTags = {};
    for (const item of expected) {
      registryByName[item.name] = fetchRegistryPackageInfo(cwd, item.name, item.version);
      remoteTags[`${item.name}@${item.version}`] = remoteTagExists(cwd, `${item.name}@${item.version}`);
    }
    evaluation = evaluatePublishedPackageState(expected, {
      publishedOutput,
      registryByName,
      remoteTags,
    });
    if (evaluation.errors.length === 0 || attempt === maxAttempts) break;
    console.log(`Waiting for npm registry/tag propagation (attempt ${attempt}/${maxAttempts})...`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  writePublishSummary(env, evaluation.rows, evaluation.errors);
  if (evaluation.errors.length > 0) {
    fail("post-publish verification failed", evaluation.errors);
  } else {
    console.log(`Verified ${evaluation.rows.length} published package(s) on npm with OIDC provenance and git tags.`);
  }
}

function argValue(argv, flagName) {
  const index = argv.indexOf(flagName);
  return index !== -1 && index + 1 < argv.length ? argv[index + 1] : undefined;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

export async function runReleaseCheck(cwd, env, argv) {
  if (argv.includes("--audit")) {
    printAudit(cwd, argv.includes("--registry"));
    return;
  }
  if (argv.includes("--check-cut")) {
    const errors = cutSafetyErrors(cwd, {
      baseRef: argValue(argv, "--base-ref") ?? "HEAD",
      releaseRef: argValue(argv, "--release-ref") ?? "origin/release",
    });
    if (errors.length > 0) fail("release cut blocked", errors);
    else console.log("release cut safety check passed.");
    return;
  }
  if (argv.includes("--pack-check")) {
    checkPackDryRun(cwd);
    return;
  }
  if (argv.includes("--publish-plan")) {
    runPublishPlan(cwd, env, argv);
    return;
  }
  if (argv.includes("--verify-published")) {
    await runVerifyPublished(cwd, env);
    return;
  }
  if (argv.includes("--publish")) checkPublish(cwd, env);
  else if (argv.length === 0) checkPullRequest(cwd, env);
  else {
    console.error(`Unknown arguments: ${argv.join(" ")}`);
    process.exitCode = 1;
  }
}

if (isDirectRun()) {
  try {
    await runReleaseCheck(process.cwd(), process.env, process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
