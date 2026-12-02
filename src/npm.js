// npm registry + jsDelivr tools.
//
// cdnjs only answers "what can I put in a <script> tag". A bundled app (Vite,
// webpack) installs from npm, and most of its packages are not on cdnjs at all
// (zod, zustand, @react-three/*). The question that actually breaks builds is
// not "what is the latest version" but "do these versions work together",
// which lives in peerDependencies. These tools answer both from the live
// registry. Traps handled, each verified against the live APIs on 2026-12-02:
//
//   1. Names are CASE-SENSITIVE. registry.npmjs.org/React is a 404 (the
//      package is "react"), and a few legacy packages are mixed-case
//      ("JSONStream"). Lookups fall back to search and take a case-insensitive
//      exact match, same as the cdnjs tools.
//   2. The version LIST is not the current version. jsDelivr's list for vue
//      leads with 3.6.0-rc.17 while dist-tags.latest is 3.5.46. The current
//      version is always dist-tags.latest; prereleases are hidden by default.
//   3. Not every declared peer is required. @react-three/fiber declares expo,
//      expo-gl, expo-asset, expo-file-system, react-native and react-dom as
//      peers, all marked optional in peerDependenciesMeta. A naive check
//      reports six "missing" peers for a web app; npm_compat skips optional
//      peers that are not in the set.
//   4. A jsDelivr file can import other packages by bare name.
//      three/examples/jsm/controls/OrbitControls.js imports from 'three', which
//      a browser cannot resolve without an import map. jsdelivr_files reads
//      small result sets and says which bare imports need mapping.
//   5. Scoped names encode DIFFERENTLY per API. The npm registry takes
//      "@scope%2Fname"; jsDelivr's data API returns 400 for that and needs
//      "@scope/name". Caught in use: npm_versions on @testing-library/dom
//      failed, and npm_compat silently dropped its fix suggestion.
//   6. The platform caps outbound requests per invocation (50 on the
//      Workers free plan). npm_compat at its 25-package limit used 2 per
//      package (dist-tags, then manifest), leaving nothing for fix lookups,
//      and the failed lookups were reported as "No stable react satisfies
//      it" — a confident wrong answer. Now: one request per package (the
//      registry resolves exact versions and dist-tags in the manifest path),
//      and a lookup that fails is reported as a failure, never as a fact.

import semver from "semver";
import { HttpError, getJson, getText } from "./http.js";

const REGISTRY = "https://registry.npmjs.org";
const JSD_DATA = "https://data.jsdelivr.com/v1/packages/npm";
const JSD_CDN = "https://cdn.jsdelivr.net/npm";

const MAX_COMPAT = 25;

// "@scope/name" -> "@scope%2Fname"; the registry accepts both, but this is the
// documented form and survives proxies that normalise slashes.
const enc = (name) => encodeURIComponent(name).replace(/^%40/, "@");

// jsDelivr's data API is the opposite: it 400s on "@scope%2Fname" and wants the
// slash raw. Encode each segment, keep the separator.
const jsd = (name) => name.split("/").map(encodeURIComponent).join("/").replace(/^%40/, "@");

/** Splits "name@spec" where name may be scoped ("@scope/name@1.2.3"). */
export function parseSpec(input) {
  const s = String(input).trim();
  const at = s.lastIndexOf("@");
  if (at > 0) return { name: s.slice(0, at), spec: s.slice(at + 1) || null };
  return { name: s, spec: null };
}

/** Resolves a package name case-insensitively. Returns { name, tags, corrected }. */
export async function resolvePackage(name) {
  try {
    const tags = await getJson(`${REGISTRY}/-/package/${enc(name)}/dist-tags`);
    return { name, tags, corrected: null };
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  const { objects = [] } = await getJson(
    `${REGISTRY}/-/v1/search?text=${encodeURIComponent(name)}&size=20`
  );
  const want = name.toLowerCase();
  const exact = objects.find((o) => o.package.name.toLowerCase() === want);
  if (!exact) {
    const near = objects.slice(0, 8).map((o) => o.package.name).join(", ");
    throw new HttpError(
      `No npm package named "${name}". npm names are case-sensitive.` +
        (near ? ` Closest by search: ${near}` : ""),
      404
    );
  }
  const real = exact.package.name;
  const tags = await getJson(`${REGISTRY}/-/package/${enc(real)}/dist-tags`);
  return { name: real, tags, corrected: real !== name ? name : null };
}

/** Every published version, newest first (semver order, not upload order). */
async function listVersions(name) {
  const data = await getJson(`${JSD_DATA}/${jsd(name)}`);
  return (data.versions || [])
    .map((v) => (typeof v === "string" ? v : v.version))
    .filter((v) => semver.valid(v))
    .sort(semver.rcompare);
}

/**
 * Turns a user spec into one exact version: omitted -> dist-tags.latest,
 * a dist-tag name -> that tag, an exact version -> itself, a range -> the
 * highest stable version that satisfies it.
 */
async function pickVersion(name, tags, spec) {
  if (!spec) return { version: tags.latest, how: "dist-tags.latest" };
  if (tags[spec]) return { version: tags[spec], how: `dist-tag "${spec}"` };
  if (semver.valid(spec)) return { version: semver.clean(spec), how: "exact" };
  if (!semver.validRange(spec)) {
    throw new HttpError(`"${spec}" is not a version, range or dist-tag of ${name}.`, 400);
  }
  const best = semver.maxSatisfying(await listVersions(name), spec);
  if (!best) throw new HttpError(`No published version of ${name} satisfies "${spec}".`, 404);
  return { version: best, how: `highest version satisfying "${spec}"` };
}

const manifest = (name, version) => getJson(`${REGISTRY}/${enc(name)}/${encodeURIComponent(version)}`);

/**
 * Resolves one spec to { name, version, how, m } in ONE request when it can:
 * the registry's /<name>/<version-or-dist-tag> path returns the manifest
 * directly. Ranges, unknown tags and wrong-case names fall back to the full
 * resolvePackage + pickVersion path.
 */
async function resolveManifest(name, spec) {
  const direct = !spec || semver.valid(spec) || !semver.validRange(spec);
  if (direct) {
    const target = !spec ? "latest" : semver.valid(spec) ? semver.clean(spec) : spec;
    try {
      const m = await manifest(name, target);
      const how = !spec ? "dist-tags.latest" : semver.valid(spec) ? "exact" : `dist-tag "${spec}"`;
      return { name: m.name, version: m.version, how, m };
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  const { name: real, tags } = await resolvePackage(name);
  const { version, how } = await pickVersion(real, tags, spec);
  return { name: real, version, how, m: await manifest(real, version) };
}

function peersOf(m) {
  const meta = m.peerDependenciesMeta || {};
  return Object.entries(m.peerDependencies || {}).map(([peer, range]) => ({
    peer,
    range,
    optional: !!(meta[peer] && meta[peer].optional),
  }));
}

// ── bare-import detection for jsDelivr files ────────────────────────────────
const IMPORT_RE =
  /(?:\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*[\w*{}\s,$]+\s*from\s*|\bimport\s*\()\s*['"]([^'"]+)['"]/g;

// Doc comments often show usage ("import { OrbitControls } from
// 'three/addons/...'") that is not a real import. OrbitControls.js has one.
// The line-comment pattern skips "//" preceded by ":" so URLs survive.
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\'"])\/\/.*$/gm, "$1");

/** "@scope/pkg/sub/path" -> { pkg: "@scope/pkg", sub: "/sub/path" } */
export function splitSpecifier(spec) {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return { pkg: parts.slice(0, n).join("/"), sub: parts.length > n ? `/${parts.slice(n).join("/")}` : "" };
}

export function bareImports(source) {
  const found = new Set();
  for (const m of stripComments(source).matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (/^(\.|\/|[a-z][a-z0-9+.-]*:)/i.test(spec)) continue; // relative, absolute, URL
    found.add(spec);
  }
  return [...found].sort();
}

// ── tools ───────────────────────────────────────────────────────────────────
export const NPM_TOOLS = {
  npm_package: {
    description:
      "One npm package as a bundler (Vite, webpack, Node) sees it: current " +
      "version (dist-tags.latest, not the newest upload), license, engines, " +
      "deprecation notice, and peerDependencies with optional ones marked. " +
      "Use this for anything installed with npm/pnpm/yarn; cdnjs_* only covers " +
      "<script>-tag builds and lacks most npm packages. Corrects the name's " +
      "case automatically.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'Package name, e.g. "@react-three/fiber". Any case.' },
        version: {
          type: "string",
          description: 'Exact version, range ("<6.1"), or dist-tag ("next"). Defaults to latest.',
        },
      },
      required: ["name"],
    },
    async run({ name, version }) {
      const { name: real, tags, corrected } = await resolvePackage(name);
      const { version: v, how } = await pickVersion(real, tags, version);
      const m = await manifest(real, v);
      const peers = peersOf(m);
      const out = [];
      if (corrected) out.push(`Note: "${corrected}" is not the canonical name. Resolved to "${real}".`, "");
      out.push(`${real}@${v}  (${how})`, m.description || "(no description)", "");
      if (m.deprecated) out.push(`⚠ DEPRECATED: ${m.deprecated}`, "");
      out.push(
        `License:   ${typeof m.license === "string" ? m.license : (m.license && m.license.type) || "unknown"}`,
        `Engines:   ${m.engines ? Object.entries(m.engines).map(([k, r]) => `${k} ${r}`).join(", ") : "—"}`,
        `Deps:      ${Object.keys(m.dependencies || {}).length} runtime`,
        `Dist-tags: ${Object.entries(tags).map(([t, tv]) => `${t}=${tv}`).join(", ")}`,
        ""
      );
      if (peers.length) {
        out.push("Peer dependencies:");
        for (const p of peers) out.push(`  ${p.peer} ${p.range}${p.optional ? "  (optional)" : ""}`);
        out.push("");
      } else {
        out.push("Peer dependencies: none", "");
      }
      out.push(
        `Pin with: "${real}": "${v}"`,
        "Use npm_compat to check a set of packages against each other's peers."
      );
      return out.join("\n");
    },
  },

  npm_versions: {
    description:
      "Published npm versions of a package, newest first by semver, " +
      "prereleases hidden by default, with dist-tags.latest marked. Pass " +
      '"range" to get the highest version satisfying a constraint, e.g. ' +
      'typescript with range "<6.1.0" when a peer caps it. The raw version ' +
      "list can lead with a prerelease (vue's leads with an rc), so never " +
      "take its first entry as current.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Package name, any case." },
        range: { type: "string", description: 'Semver range to filter by, e.g. ">=19 <19.4".' },
        limit: { type: "integer", description: "How many versions, 1-100. Default 20.", minimum: 1, maximum: 100 },
        include_prereleases: { type: "boolean", description: "Include alpha/beta/rc/dev builds. Default false." },
      },
      required: ["name"],
    },
    async run({ name, range, limit = 20, include_prereleases = false }) {
      const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
      const { name: real, tags } = await resolvePackage(name);
      if (range && !semver.validRange(range)) throw new HttpError(`"${range}" is not a valid semver range.`, 400);
      const all = await listVersions(real);
      let list = include_prereleases ? all : all.filter((v) => !semver.prerelease(v));
      const hidden = all.length - list.length;
      if (range) list = list.filter((v) => semver.satisfies(v, range, { includePrerelease: include_prereleases }));
      const shown = list.slice(0, n);
      const out = [`${real} — dist-tags.latest is ${tags.latest}.`];
      if (range) {
        out.push(
          list.length
            ? `Highest version satisfying "${range}": ${list[0]}`
            : `No ${include_prereleases ? "" : "stable "}version satisfies "${range}".`
        );
      }
      out.push(
        `${list.length} version(s)${range ? " in range" : ""}, newest first` +
          (hidden && !include_prereleases ? ` (${hidden} prerelease(s) hidden)` : "") +
          ":",
        "",
        ...shown.map((v) => (v === tags.latest ? `${v}  ← latest` : v))
      );
      if (list.length > shown.length) out.push(`\n…and ${list.length - shown.length} older.`);
      return out.join("\n").trimEnd();
    },
  },

  npm_compat: {
    description:
      "Checks a set of npm packages against each other's peerDependencies " +
      "before you install them. Give specs like \"react@19.3.1\", " +
      '"@react-three/fiber" (latest) or "typescript@^6". Reports each peer ' +
      "conflict and the highest version that would satisfy it, plus required " +
      "peers missing from the set. Optional peers not in the set are skipped, " +
      "not reported. Use this to choose version pins for a new project or an " +
      "upgrade.",
    inputSchema: {
      type: "object",
      properties: {
        packages: {
          type: "array",
          items: { type: "string" },
          description: `Package specs, 1-${MAX_COMPAT}.`,
          minItems: 1,
          maxItems: MAX_COMPAT,
        },
      },
      required: ["packages"],
    },
    async run({ packages }) {
      if (!Array.isArray(packages) || !packages.length) throw new HttpError("packages must be a non-empty array.", 400);
      if (packages.length > MAX_COMPAT) throw new HttpError(`At most ${MAX_COMPAT} packages per check.`, 400);

      const resolved = await Promise.all(
        packages.map(async (input) => {
          const { name, spec } = parseSpec(input);
          const { name: real, version, how, m } = await resolveManifest(name, spec);
          return { input, name: real, version, how, peers: peersOf(m) };
        })
      );

      const inSet = new Map(resolved.map((r) => [r.name, r.version]));
      const conflicts = [];
      const missing = [];
      let skipped = 0;
      for (const r of resolved) {
        for (const p of r.peers) {
          const have = inSet.get(p.peer);
          if (have === undefined) {
            if (p.optional) skipped++;
            else missing.push({ from: r, ...p });
          } else if (!semver.satisfies(have, p.range, { includePrerelease: true })) {
            conflicts.push({ from: r, ...p, have });
          }
        }
      }

      // For each problem, find the highest stable version that would fix it.
      // A failed lookup must never read as "no version exists".
      const fixFor = async (peer, range) => {
        try {
          const best = semver.maxSatisfying(
            (await listVersions(peer)).filter((v) => !semver.prerelease(v)),
            range
          );
          return { best };
        } catch (e) {
          return { error: e.message };
        }
      };
      const fixText = (peer, f, label) =>
        f.error
          ? ` (Couldn't look up ${peer} versions: ${f.error}. Check with npm_versions.)`
          : f.best
            ? ` ${label}: ${f.best}.`
            : ` No stable ${peer} satisfies it.`;
      for (const c of conflicts) c.fix = await fixFor(c.peer, c.range);
      for (const m of missing) m.fix = await fixFor(m.peer, m.range);

      const out = ["Resolved set:"];
      for (const r of resolved) out.push(`  ${r.name}@${r.version}  (${r.how})`);
      out.push("");
      if (!conflicts.length && !missing.length) {
        out.push("✓ No peer conflicts and no missing required peers.");
      }
      if (conflicts.length) {
        out.push(`✗ ${conflicts.length} peer conflict(s):`);
        for (const c of conflicts) {
          out.push(
            `  ${c.from.name}@${c.from.version} needs ${c.peer} ${c.range}, set has ${c.have}.` +
              fixText(c.peer, c.fix, `Highest ${c.peer} that fits`)
          );
        }
        out.push("");
      }
      if (missing.length) {
        out.push(`! ${missing.length} required peer(s) not in the set:`);
        for (const m of missing) {
          out.push(
            `  ${m.from.name}@${m.from.version} needs ${m.peer} ${m.range}.` +
              fixText(m.peer, m.fix, "Highest that fits")
          );
        }
        out.push("");
      }
      if (skipped) out.push(`${skipped} optional peer(s) not in the set were skipped.`);
      return out.join("\n").trimEnd();
    },
  },

  jsdelivr_files: {
    description:
      "Files in an npm package version as pinned jsDelivr CDN URLs with SRI " +
      "hashes. Use when a single-file HTML page needs something cdnjs lacks, " +
      "e.g. three.js add-ons (examples/jsm/controls/OrbitControls.js) or any " +
      "npm-only package. When 3 or fewer JS files match, it also reads them " +
      "and lists bare imports (like 'three') that need an import map.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "npm package name, any case." },
        version: { type: "string", description: "Exact version, range or dist-tag. Defaults to latest." },
        filter: { type: "string", description: 'Only paths containing this substring, e.g. "OrbitControls".' },
      },
      required: ["name"],
    },
    async run({ name, version, filter }) {
      const { name: real, tags } = await resolvePackage(name);
      const { version: v } = await pickVersion(real, tags, version);
      const data = await getJson(`${JSD_DATA}/${jsd(real)}@${v}?structure=flat`);
      let files = data.files || [];
      if (filter) files = files.filter((f) => f.name.includes(filter));
      if (!files.length) return `${real}@${v} has no files${filter ? ` matching "${filter}"` : ""}.`;

      const head = files.slice(0, 40);
      const url = (f) => `${JSD_CDN}/${real}@${v}${f.name}`;
      const out = [`${real}@${v} — ${files.length} file(s)${filter ? ` matching "${filter}"` : ""}:`, ""];
      for (const f of head) {
        out.push(f.name, `  ${url(f)}`, `  integrity="sha256-${f.hash}"`);
      }
      if (files.length > head.length) out.push(`\n…and ${files.length - head.length} more. Narrow with "filter".`);

      const scripts = files.filter((f) => /\.(m?js)$/.test(f.name));
      if (scripts.length && scripts.length <= 3) {
        const needs = new Set();
        for (const f of scripts) {
          try {
            for (const spec of bareImports(await getText(url(f)))) needs.add(spec);
          } catch {
            // A file that fails to download is reported by its URL anyway.
          }
        }
        if (needs.size) {
          // A self-import (OrbitControls -> 'three') must map to the SAME
          // version's ES module build, or the page loads two copies of the
          // library. package.json "module" names that file when it exists.
          const own = await manifest(real, v);
          const ownEntry = typeof own.module === "string" ? own.module.replace(/^\.?\//, "/") : "/+esm";
          const entries = [...needs].map((s) => {
            if (s === real) return `"${s}": "${JSD_CDN}/${real}@${v}${ownEntry}"`;
            const { pkg, sub } = splitSpecifier(s);
            if (pkg === real) return `"${s}": "${JSD_CDN}/${real}@${v}${sub}"`;
            return `"${s}": "${JSD_CDN}/${pkg}@<pin a version>${sub || "/+esm"}"`;
          });
          out.push(
            "",
            `⚠ Bare imports a browser cannot resolve on its own: ${[...needs].join(", ")}.`,
            "Add an import map before the module script, pinned to matching versions:",
            `  <script type="importmap">{ "imports": { ${entries.join(", ")} } }</script>`
          );
        }
      }
      return out.join("\n").trimEnd();
    },
  },
};
