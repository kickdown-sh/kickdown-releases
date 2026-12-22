// Reviewed pair from pnpm-lock.yaml (glibc, x64). No npm resolution, lifecycle
// scripts, project files, cached node_modules or dispatch-controlled versions.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI_VERSION = "2.11.5";
export const INTEGRITY = Object.freeze({
  cli: "sha512-YbeJ6tctNoo40purO4u3Eeo3RVqmsjJr0NoKQRu+4pvO4gMLzkjta7x0k96SxSLmx+rQ+8um1ThOlw+HLpgFug==",
  "cli-linux-x64-gnu": "sha512-Xz1s87gFjZJZMQKAhLa77YeiCJM6yVog3f9OxDgVd/KxDIoB1dA5V2xOnMM+SRkOGk9juwIBqesVAjV0kUB0DA==",
});

export function assertIntegrity(name, bytes) {
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== INTEGRITY[name]) {
    throw new Error("integridade da CLI do Tauri divergente");
  }
}

async function install() {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.report.getReport().header.glibcVersionRuntime) {
    throw new Error("a CLI foi fixada para Linux x64 glibc");
  }
  const root = join(process.env.RUNNER_TEMP, "tauri-cli");
  mkdirSync(root, { mode: 0o700 });
  for (const name of Object.keys(INTEGRITY)) {
    const pkg = `@tauri-apps/${name}`;
    const url = `https://registry.npmjs.org/${pkg}/-/${name}-${CLI_VERSION}.tgz`;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error("falha ao baixar a CLI do Tauri");
    const bytes = Buffer.from(await response.arrayBuffer());
    assertIntegrity(name, bytes);
    const archive = join(root, `${name}.tgz`);
    const dir = join(root, "node_modules", pkg);
    writeFileSync(archive, bytes, { flag: "wx" });
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=1", "--no-same-owner", "--no-same-permissions"]);
    const info = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (info.name !== pkg || info.version !== CLI_VERSION) throw new Error("pacote do Tauri incorreto");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await install();
