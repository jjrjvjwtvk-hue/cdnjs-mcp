// PyPI tool.
//
// Traps handled, each verified against the live API on 2026-12-02:
//
//   1. The full project JSON is HUGE. /pypi/numpy/json is ~3.8 MB and
//      /pypi/boto3/json ~3.4 MB, because it lists every file of every
//      release. Parsing that can blow a Worker's CPU budget. Instead this reads
//      the release RSS feed (~10 KB) to find versions, then the per-version
//      JSON (~130 KB), which carries everything needed plus known
//      vulnerabilities.
//   2. The RSS feed is in UPLOAD order, not version order. Django's newest
//      entry is the 5.2.19 backport while the current release is 6.1.3;
//      SQLAlchemy alternates 2.1.x and 2.0.x. Taking the first entry pins an
//      old line. The highest stable version is chosen instead.
//   3. Names are normalised per PEP 503 ("PyYAML", "camelot_py" and
//      "camelot-py" are the same project), so any spelling resolves.

import { HttpError, getJson, getText } from "./http.js";

const PYPI = "https://pypi.org";

export const normalize = (name) => String(name).trim().toLowerCase().replace(/[-_.]+/g, "-");

const PRE_RE = /(a|b|c|rc|alpha|beta|pre|preview|dev)\d*/i;

/** Parses a PEP 440 version far enough to order releases. */
function parse(v) {
  const s = String(v).toLowerCase().replace(/^v/, "");
  const m = s.match(/^(\d+(?:\.\d+)*)(.*)$/);
  if (!m) return null;
  const release = m[1].split(".").map((n) => parseInt(n, 10));
  const rest = m[2];
  const pre = PRE_RE.test(rest) && !/^\.?post\d*$/.test(rest);
  const post = (rest.match(/post(\d+)/) || [])[1];
  return { release, pre, post: post ? parseInt(post, 10) : -1, raw: v };
}

export function compareDesc(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
  for (let i = 0; i < Math.max(pa.release.length, pb.release.length); i++) {
    const d = (pb.release[i] || 0) - (pa.release[i] || 0);
    if (d) return d;
  }
  if (pa.pre !== pb.pre) return pa.pre ? 1 : -1; // a release outranks its prereleases
  return pb.post - pa.post;
}

export const isPrerelease = (v) => {
  const p = parse(v);
  return !p || p.pre;
};

/** Versions from the RSS feed (most recent ~40 uploads), sorted newest first. */
async function recentVersions(project) {
  const xml = await getText(`${PYPI}/rss/project/${project}/releases.xml`, "application/rss+xml");
  const titles = [...xml.matchAll(/<item>[\s\S]*?<title>([^<]+)<\/title>/g)].map((m) => m[1].trim());
  return [...new Set(titles)].sort(compareDesc);
}

export const PYPI_TOOLS = {
  pypi_package: {
    description:
      "One PyPI project: current stable version, Python requirement, license, " +
      "dependencies, yanked status and known vulnerabilities for that version. " +
      "Any name spelling works (PEP 503). Picks the highest stable version, not " +
      "the most recent upload (Django's latest upload is often a backport to " +
      "an older line).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'Project name, e.g. "pdfplumber". Any case or separator.' },
        version: { type: "string", description: "Exact version. Defaults to the highest stable release." },
      },
      required: ["name"],
    },
    async run({ name, version }) {
      const project = normalize(name);
      let v = version ? String(version).trim() : null;
      let recent = [];
      if (!v) {
        try {
          recent = await recentVersions(project);
        } catch (e) {
          if (e.status === 404) throw new HttpError(`No PyPI project named "${name}" (normalised: ${project}).`, 404);
          throw e;
        }
        v = recent.find((x) => !isPrerelease(x)) || null;
        if (!v) {
          // Only prereleases in the recent window: fall back to PyPI's own pick.
          const full = await getJson(`${PYPI}/pypi/${project}/json`);
          v = full.info.version;
        }
      }

      let data;
      try {
        data = await getJson(`${PYPI}/pypi/${project}/${encodeURIComponent(v)}/json`);
      } catch (e) {
        if (e.status === 404) throw new HttpError(`${project} has no release "${v}".`, 404);
        throw e;
      }
      const info = data.info || {};
      const license =
        info.license_expression ||
        (info.license && info.license.length <= 60 ? info.license : null) ||
        (info.classifiers || []).find((c) => c.startsWith("License ::"))?.split(" :: ").pop() ||
        "unknown";
      // Drop extras-only requirements; the marker can come after other
      // conditions ('python_version >= "3.12" and extra == "plot"').
      const deps = (info.requires_dist || []).filter((d) => !/;.*\bextra\s*==/.test(d));
      const extras = (info.provides_extra || []).length;
      const vulns = data.vulnerabilities || [];

      const out = [
        `${info.name || project} ${info.version}${version ? "" : "  (highest stable release)"}`,
        info.summary || "(no summary)",
        "",
      ];
      if (info.yanked) out.push(`⚠ YANKED${info.yanked_reason ? `: ${info.yanked_reason}` : ""}`, "");
      out.push(
        `License:  ${license}`,
        `Python:   ${info.requires_python || "any"}`,
        `Homepage: ${info.home_page || (info.project_urls && (info.project_urls.Homepage || info.project_urls.Source)) || "—"}`,
        ""
      );
      out.push(deps.length ? `Dependencies (${deps.length}${extras ? `, plus ${extras} extra(s)` : ""}):` : "Dependencies: none");
      for (const d of deps.slice(0, 25)) out.push(`  ${d}`);
      if (deps.length > 25) out.push(`  …and ${deps.length - 25} more`);
      out.push("");
      if (vulns.length) {
        out.push(`⚠ ${vulns.length} known vulnerability(ies) in ${info.version}:`);
        for (const x of vulns.slice(0, 10)) {
          out.push(`  ${x.id}${x.fixed_in && x.fixed_in.length ? ` — fixed in ${x.fixed_in.join(", ")}` : ""}`);
        }
      } else {
        out.push(`Known vulnerabilities in ${info.version}: none reported`);
      }
      if (!version && recent.length) {
        const newerPre = recent.filter((x) => isPrerelease(x) && compareDesc(x, v) < 0);
        if (newerPre.length) out.push("", `Newer prereleases exist: ${newerPre.slice(0, 3).join(", ")}`);
      }
      out.push("", `Pin with: ${info.name || project}==${info.version}`);
      return out.join("\n");
    },
  },
};
