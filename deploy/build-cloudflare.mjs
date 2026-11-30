// Prepare cf Build Output from the release checkout's existing Worker configurations.
// Run from the repository root. Progress goes to stderr and the build directory to stdout.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [target, stagingUrl] = process.argv.slice(2);
if (!["site", "staging", "production"].includes(target) || (target === "staging") !== Boolean(stagingUrl)) {
  throw new Error("Usage: node deploy/build-cloudflare.mjs site | production | staging <https URL>");
}

const root = process.cwd();
const project = target === "site" ? "site" : "implementations/cloudflare";
const source = resolve(root, project);
const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
const require = createRequire(join(source, "package.json"));
const ts = require("typescript");
const configFile = join(source, "wrangler.jsonc");
const { config, error } = ts.readConfigFile(configFile, ts.sys.readFile);
if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
if (target === "staging") {
  const url = new URL(stagingUrl);
  if (url.protocol !== "https:" || url.origin !== stagingUrl) throw new Error("Use the staging HTTPS origin with no trailing slash");
  config.env.staging.vars.OMB_PUBLIC_URL = url.origin;
}
if (target === "site") {
  // cf d1 migrations uses --dir separately. The Worker needs the database binding and its ID.
  for (const database of config.d1_databases) delete database.migrations_dir;
}

const scratch = mkdtempSync(join(tmpdir(), "omb-cf-"));
const output = join(scratch, project);
const modules = join(output, "node_modules");
mkdirSync(modules, { recursive: true });
const cfBinary = execFileSync("which", ["cf"], { encoding: "utf8" }).trim();
const cfPackage = resolve(dirname(realpathSync(cfBinary)), "..");
const cfVersion = JSON.parse(readFileSync(join(cfPackage, "package.json"), "utf8")).version;
writeFileSync(join(output, "package.json"), JSON.stringify({
  name: manifest.name,
  version: manifest.version,
  private: true,
  type: "module",
  devDependencies: { cf: cfVersion, wrangler: manifest.devDependencies.wrangler },
}));
writeFileSync(join(output, "wrangler.jsonc"), JSON.stringify(config, null, 2));
symlinkSync(cfPackage, join(modules, "cf"));
for (const name of ["wrangler", ".bin"]) symlinkSync(join(source, "node_modules", name), join(modules, name));

// The site has a Worker as well as Astro assets. Build its Worker without framework auto-configuration.
if (target === "site") {
  for (const name of ["worker.js", "newsletter.js", "dist"]) symlinkSync(join(source, name), join(output, name));
} else {
  symlinkSync(join(source, "src"), join(output, "src"));
  symlinkSync(join(root, "web"), join(scratch, "web"));
}

const mode = target === "site" ? [] : ["--mode", target];
const options = { cwd: output, stdio: ["ignore", 2, 2], env: { ...process.env, CI: "1" } };
execFileSync(cfBinary, ["migrate", "wrangler.jsonc", "--no-install"], options);
execFileSync(cfBinary, ["build", ...mode], options);
execFileSync(cfBinary, ["deploy", "--prebuilt", "--dry-run", ...mode], options);
console.log(output);
