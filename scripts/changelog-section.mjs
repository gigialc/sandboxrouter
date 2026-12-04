// Prints one version's section of CHANGELOG.md, without its heading: the text of that version's GitHub release.
//   node scripts/changelog-section.mjs 0.20.0
import { readFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: changelog-section.mjs X.Y.Z");
  process.exit(2);
}
const lines = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split("\n");
const start = lines.findIndex((l) => l.startsWith(`## ${version} `) || l === `## ${version}`);
if (start < 0) {
  console.error(`CHANGELOG.md has no section for ${version}`);
  process.exit(1);
}
const rest = lines.slice(start + 1);
const end = rest.findIndex((l) => l.startsWith("## "));
console.log((end < 0 ? rest : rest.slice(0, end)).join("\n").trim());
