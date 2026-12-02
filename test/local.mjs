// Exercises the Worker's fetch handler directly, against the live cdnjs API.
// Node 22 provides fetch/Request/Response, so no wrangler needed.
import worker from "../src/index.js";

let fails = 0;
const call = async (body) => {
  const res = await worker.fetch(new Request("https://x/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: res.status, json: res.status === 202 ? null : await res.json() };
};
const tool = (name, args = {}) =>
  call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

const check = (label, cond, detail = "") => {
  if (cond) console.log(`  ok   ${label}`);
  else { fails++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`); }
};

console.log("initialize");
{
  const r = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  check("returns serverInfo", r.json?.result?.serverInfo?.name === "cdnjs");
  check("echoes supported protocol", r.json?.result?.protocolVersion === "2025-06-18");
  check("advertises tools capability", !!r.json?.result?.capabilities?.tools);
}

console.log("notifications get 202, no body");
{
  const r = await call({ jsonrpc: "2.0", method: "notifications/initialized" });
  check("202 accepted", r.status === 202);
}

console.log("tools/list");
{
  const r = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = (r.json?.result?.tools || []).map((t) => t.name);
  const want = [
    "cdnjs_search", "cdnjs_library", "cdnjs_versions", "cdnjs_files",
    "npm_package", "npm_versions", "npm_compat", "jsdelivr_files", "pypi_package",
  ];
  check("all nine tools", want.every((n) => names.includes(n)) && names.length === want.length, names.join(","));
  check("each has an inputSchema", (r.json?.result?.tools || []).every((t) => t.inputSchema?.type === "object"));
}

console.log("GOTCHA 1 — case-insensitive name resolution");
{
  const r = await tool("cdnjs_library", { name: "chart.js" });   // 404s on raw API
  const t = r.json?.result?.content?.[0]?.text || "";
  check("resolves lowercase to Chart.js", t.includes("Chart.js"), t.slice(0, 90));
  check("says it corrected the name", t.includes("not the canonical name"));
  check("gives a pinned URL", /cdnjs\.cloudflare\.com\/ajax\/libs\/Chart\.js\/\d/.test(t));
  check("gives an SRI hash", t.includes('integrity="sha'));
}

console.log("GOTCHA 2 — versions[0] can be a prerelease");
{
  // vue's raw array leads with 3.6.0-rc.14 while its current release is older.
  const r = await tool("cdnjs_versions", { name: "vue", limit: 5 });
  const t = r.json?.result?.content?.[0]?.text || "";
  const listed = t.split("\n").filter((l) => /^\d/.test(l));
  check("no prerelease in default output", !listed.some((l) => /-(rc|alpha|beta|canary)/i.test(l)),
    listed.slice(0, 3).join(" | "));
  check("says prereleases were hidden", t.includes("prerelease(s) hidden"));
  check("marks the current stable", t.includes("← current"));

  const withPre = await tool("cdnjs_versions", { name: "vue", limit: 5, include_prereleases: true });
  const tp = withPre.json?.result?.content?.[0]?.text || "";
  check("include_prereleases brings them back", /-(rc|alpha|beta|canary)/i.test(tp));
}

console.log("GOTCHA 3 — legacy tags must not outrank the current version");
{
  // three.js carries 217 non-semver tags (r134, 110) beside modern 0.187.0
  // releases. A naive numeric sort puts bare "110" above "0.187.0" and buries
  // the current version under all of them. The assertion is self-anchoring:
  // it reads the current version out of the same response, so it cannot rot.
  const r = await tool("cdnjs_versions", { name: "three.js", limit: 10 });
  const t = r.json?.result?.content?.[0]?.text || "";
  const current = (t.match(/current stable is (.+)\.$/m) || [])[1];
  const ROW = /^[0-9r][\w.\-+]*(\s{2}←\s*current)?\s*$/i;
  const rows = t.split("\n").filter((l) => ROW.test(l)).map((l) => l.split("  ")[0].trim());
  check("reports a current stable", !!current, t.slice(0, 80));
  check("first listed version IS the current stable", rows[0] === current,
    `first=${rows[0]} current=${current}`);
  check("first row carries the marker", /←\s*current/.test(t.split("\n").find((l) => l.startsWith(rows[0])) || ""));
  const isModern = (v) => String(v).replace(/^r/i, "").split("-")[0].split(".").length >= 3;
  check("second entry is modern too, not a legacy tag", isModern(rows[1]),
    `rows[0..2]=${rows.slice(0, 3).join(" | ")}`);

  // And the tier rule itself: modern semver before legacy, across the board.
  const full = await tool("cdnjs_versions", { name: "three.js", limit: 100 });
  const ft = full.json?.result?.content?.[0]?.text || "";
  const fr = ft.split("\n").filter((l) => ROW.test(l)).map((l) => l.split("  ")[0].trim());
  const tier = (v) => (v.replace(/^r/i, "").split("-")[0].split(".").length >= 3 ? 1 : 0);
  let regressed = null;
  for (let i = 0; i < fr.length - 1; i++) {
    if (tier(fr[i]) < tier(fr[i + 1])) { regressed = `${fr[i]} before ${fr[i + 1]}`; break; }
  }
  check("no legacy tag precedes a modern version", !regressed, regressed || "");
}

console.log("search");
{
  const r = await tool("cdnjs_search", { query: "chart.js", limit: 5 });
  const t = r.json?.result?.content?.[0]?.text || "";
  const firstName = (t.split("\n").find((l) => l.includes(" @ ")) || "").split(" @ ")[0];
  check("exact-name match floated to top", firstName === "Chart.js", `got "${firstName}"`);
}

console.log("files + filter");
{
  const r = await tool("cdnjs_files", { name: "Chart.js", version: "4.4.0", filter: ".min.js" });
  const t = r.json?.result?.content?.[0]?.text || "";
  check("only .min.js files", !/\n[a-z0-9.\-]*\.map\n/.test(t));
  check("pins the requested version", t.includes("/Chart.js/4.4.0/"));
}

console.log("error handling");
{
  const r = await tool("cdnjs_library", { name: "definitely-not-a-real-lib-zzz" });
  check("isError set", r.json?.result?.isError === true);
  check("explains case sensitivity", (r.json?.result?.content?.[0]?.text || "").includes("case-sensitive"));
  const u = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } });
  check("unknown tool -> rpc error", u.json?.error?.code === -32602);
  const m = await call({ jsonrpc: "2.0", id: 1, method: "bogus/method" });
  check("unknown method -> -32601", m.json?.error?.code === -32601);
}

console.log("routing");
{
  const health = await worker.fetch(new Request("https://x/"));
  check("GET / is healthy", (await health.json()).status === "ok");
  const wrong = await worker.fetch(new Request("https://x/mcp"));
  check("GET /mcp -> 405", wrong.status === 405);
  const opt = await worker.fetch(new Request("https://x/mcp", { method: "OPTIONS" }));
  check("OPTIONS -> 204 + CORS", opt.status === 204 && opt.headers.get("access-control-allow-origin") === "*");
}

// ── npm / jsDelivr / PyPI ───────────────────────────────────────────────────
const text = (r) => r.json?.result?.content?.[0]?.text || "";

console.log("NPM GOTCHA 1 — case-insensitive name resolution");
{
  const r = await tool("npm_package", { name: "React" });          // 404s on the raw registry
  const t = text(r);
  check("resolves React to react", t.includes("react@") && !r.json?.result?.isError, t.slice(0, 90));
  check("says it corrected the name", t.includes("not the canonical name"));
}

console.log("NPM GOTCHA 2 — the version list is not the current version");
{
  // jsDelivr's raw list for vue leads with an rc; dist-tags.latest is stable.
  const r = await tool("npm_versions", { name: "vue", limit: 5 });
  const t = text(r);
  const latest = (t.match(/dist-tags\.latest is (.+)\.$/m) || [])[1];
  const rows = t.split("\n").filter((l) => /^\d+\.\d+\.\d+/.test(l)).map((l) => l.split("  ")[0]);
  check("reports dist-tags.latest", !!latest, t.slice(0, 80));
  check("no prerelease in default output", !rows.some((v) => v.includes("-")), rows.join(" | "));
  check("first row is dist-tags.latest", rows[0] === latest, `first=${rows[0]} latest=${latest}`);
}

console.log("npm_versions range — the highest version under a cap");
{
  const r = await tool("npm_versions", { name: "typescript", range: "<6.1.0", limit: 3 });
  const t = text(r);
  const best = (t.match(/Highest version satisfying "<6\.1\.0": (\S+)/) || [])[1] || "";
  const [maj, min] = best.split(".").map(Number);
  check("answers inside the range", maj === 6 && min === 0, `got "${best}"`);
}

console.log("npm_compat — peer conflict found, fix suggested");
{
  // Exact, immutable versions: typescript-eslint 8.74.0 peers typescript <6.1.0.
  const r = await tool("npm_compat", { packages: ["typescript@7.0.2", "typescript-eslint@8.74.0", "eslint@10.16.0"] });
  const t = text(r);
  check("reports the conflict", /typescript-eslint@8\.74\.0 needs typescript >=4\.8\.4 <6\.1\.0, set has 7\.0\.2/.test(t), t);
  const fix = (t.match(/Highest typescript that fits: (\d+\.\d+\.\d+)/) || [])[1] || "";
  check("suggests a typescript below 6.1", /^6\.0\.\d+$/.test(fix), `fix="${fix}"`);

  const ok = await tool("npm_compat", { packages: ["typescript@6.0.3", "typescript-eslint@8.74.0", "eslint@10.16.0"] });
  check("6.0.3 passes", text(ok).includes("No peer conflicts"), text(ok));
}

console.log("NPM GOTCHA 3 — optional peers are not missing peers");
{
  // fiber 9.8.2 declares expo, expo-gl, expo-asset, expo-file-system,
  // react-native and react-dom as peers, all optional. A web set must pass.
  const r = await tool("npm_compat", {
    packages: ["react@19.3.1", "three@0.187.0", "@react-three/fiber@9.8.2"],
  });
  const t = text(r);
  check("no required peers reported missing", !t.includes("required peer(s) not in the set"), t);
  check("optional peers counted as skipped", /\d+ optional peer\(s\) not in the set were skipped/.test(t));

  // And a genuinely missing required peer IS reported: drei needs fiber.
  const d = await tool("npm_compat", { packages: ["@react-three/drei@10.7.9"] });
  check("missing required peer reported", /needs @react-three\/fiber/.test(text(d)), text(d).slice(0, 300));
}

console.log("NPM GOTCHA 4 — jsDelivr files with bare imports");
{
  const r = await tool("jsdelivr_files", { name: "three", version: "0.187.0", filter: "controls/OrbitControls.js" });
  const t = text(r);
  const url = "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/controls/OrbitControls.js";
  check("gives the pinned URL", t.includes(url));
  const sri = (t.match(/integrity="(sha256-[^"]+)"/) || [])[1];
  const { createHash } = await import("node:crypto");
  const body = Buffer.from(await (await fetch(url)).arrayBuffer());
  check("SRI matches the served file", sri === `sha256-${createHash("sha256").update(body).digest("base64")}`, sri);
  const bare = (t.match(/resolve on its own: (.+)\.$/m) || [])[1];
  check("detects exactly the real bare import", bare === "three", `got "${bare}"`);
  check("maps it to the same version's module build",
    t.includes('"three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js"'));
}

console.log("NPM GOTCHA 5 — scoped names on jsDelivr");
{
  // "@scope%2Fname" works on the registry but 400s on jsDelivr's data API.
  const v = await tool("npm_versions", { name: "@testing-library/dom", range: "^10.0.0", limit: 2 });
  check("scoped npm_versions works", !v.json?.result?.isError && /Highest version satisfying "\^10\.0\.0": 10\./.test(text(v)), text(v).slice(0, 120));
  const c = await tool("npm_compat", { packages: ["@testing-library/react@16.3.3", "react@19.3.1", "react-dom@19.3.1"] });
  check("scoped missing peer gets a fix suggestion", /needs @testing-library\/dom \^10\.0\.0\. Highest that fits: 10\./.test(text(c)), text(c));
  const f = await tool("jsdelivr_files", { name: "@react-three/fiber", version: "9.8.2", filter: "package.json" });
  check("scoped jsdelivr_files works", !f.json?.result?.isError && text(f).includes("cdn.jsdelivr.net/npm/@react-three/fiber@9.8.2/package.json"), text(f).slice(0, 120));
}

console.log("NPM GOTCHA 6 — subrequest budget at the 25-package cap");
{
  // The Workers free plan allows 50 outbound requests per invocation, and
  // Node has no such cap, so count them. Cold cache, worst case: 25 packages
  // with conflicts that each need a fix lookup.
  const { clearCache } = await import("../src/http.js");
  clearCache();
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (...a) => { calls++; return realFetch(...a); };
  const P = ["react@18.3.1","react-dom@18.3.1","@react-three/fiber@9.8.2","@react-three/drei@10.7.9","three@0.187.0",
    "typescript@7.0.2","typescript-eslint@8.74.0","eslint@10.16.0","@eslint/js@10.0.1","eslint-plugin-react-hooks@7.1.1",
    "globals@17.15.0","prettier@3.10.1","vite@8.4.0","@vitejs/plugin-react@6.3.0","vitest@5.1.2","zod@4.6.7","zustand@5.1.0",
    "@testing-library/react@16.3.3","jsdom@31.0.1","@types/react@19.3.3","@types/react-dom@19.3.0","@types/three@0.187.0",
    "@types/node@22.20.7","@playwright/test@1.65.2","jspdf@4.2.1"];
  let t = "";
  try { t = text(await tool("npm_compat", { packages: P })); } finally { globalThis.fetch = realFetch; }
  check(`stays within 50 subrequests (used ${calls})`, calls <= 50, `used ${calls}`);
  check("react fix is a real 19.x", /needs react >=19 <19\.4, set has 18\.3\.1\. Highest react that fits: 19\.3\.\d+\./.test(t), t.split("\n").filter((l) => l.includes("needs react ")).join(" | "));
  check("typescript fix is 6.0.x", /Highest typescript that fits: 6\.0\.\d+\./.test(t));
  check("never claims 'No stable' for a peer that has versions", !/No stable (react|react-dom|typescript) satisfies/.test(t), t);
}

console.log("bareImports / splitSpecifier units");
{
  const { bareImports, splitSpecifier } = await import("../src/npm.js");
  const src = [
    "/** usage: import { X } from 'docs-only'; */",
    "// import Y from 'also-docs'",
    "import a from 'pkg-a';",
    "import { b } from \"@scope/pkg-b/sub\";",
    "export * from 'pkg-c';",
    "const d = import('pkg-d');",
    "import './side-effect.js';",
    "import e from 'https://esm.sh/e';",
    "const u = 'https://example.com/x'; import f from 'pkg-f';",
  ].join("\n");
  const got = bareImports(src).join(",");
  check("finds real bare imports only", got === "@scope/pkg-b/sub,pkg-a,pkg-c,pkg-d,pkg-f", got);
  const s = splitSpecifier("@scope/pkg/a/b");
  check("splits scoped subpaths", s.pkg === "@scope/pkg" && s.sub === "/a/b", JSON.stringify(s));
}

console.log("PYPI GOTCHA 2 — RSS is upload order, not version order");
{
  // Django uploads backports (5.2.x) after the current line (6.x). The answer
  // must match PyPI's own idea of the latest release, read live here.
  const r = await tool("pypi_package", { name: "Django" });
  const t = text(r);
  const ours = (t.match(/^Django (\S+)/m) || [])[1];
  const theirs = (await (await fetch("https://pypi.org/pypi/django/json")).json()).info.version;
  check("matches PyPI's latest release", ours === theirs, `ours=${ours} pypi=${theirs}`);
}

console.log("PYPI GOTCHA 3 — PEP 503 names + extras filtering");
{
  const r = await tool("pypi_package", { name: "camelot_py" });
  const t = text(r);
  check("camelot_py resolves to camelot-py", t.startsWith("camelot-py "), t.slice(0, 60));
  const depLines = t.split("\n").filter((l) => l.startsWith("  "));
  check("extras-only deps are filtered", depLines.length > 0 && !depLines.some((l) => /\bextra\s*==/.test(l)),
    depLines.filter((l) => /extra/.test(l)).join(" | "));
}

console.log("new-tool error handling");
{
  const n = await tool("npm_package", { name: "definitely-not-a-real-pkg-zzz-qq" });
  check("npm unknown -> isError", n.json?.result?.isError === true);
  check("npm explains case sensitivity", text(n).includes("case-sensitive"));
  const v = await tool("npm_versions", { name: "react", range: "not a range!!" });
  check("bad range -> isError", v.json?.result?.isError === true, text(v));
  const p = await tool("pypi_package", { name: "definitely-not-a-real-pkg-zzz-qq" });
  check("pypi unknown -> isError", p.json?.result?.isError === true, text(p));
  const c = await tool("npm_compat", { packages: [] });
  check("empty compat set -> isError", c.json?.result?.isError === true);
}

console.log(fails ? `\n${fails} CHECK(S) FAILED` : "\nall checks passed");
process.exit(fails ? 1 : 0);
