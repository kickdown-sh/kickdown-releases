import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildManifest, RELEASES_REPO, verifyUpdateSignature } from "./release-manifest.mjs";
import {
  assertApproved, assertNewer, assertRelease, draftAssets, provenance, requireThat,
  sha256, validateDispatch, validateNotes,
} from "./release-policy.mjs";
import { CLI_VERSION } from "./tauri-cli.mjs";

const apiRoot = `https://api.github.com/repos/${RELEASES_REPO}`;
const uploadRoot = `https://uploads.github.com/repos/${RELEASES_REPO}`;
const asJson = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

// Only trusted API paths and numeric IDs, no URLs or commands supplied by the draft.
function github(token) {
  requireThat(token, "GitHub token ausente");
  const options = () => ({ redirect: "manual", signal: AbortSignal.timeout(120_000) });
  async function request(path, { method = "GET", data, type, download = false, missing = false } = {}) {
    const url = (method === "POST" ? uploadRoot : apiRoot) + path;
    const response = await fetch(url, {
      ...options(), method, body: data,
      headers: {
        Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28",
        Accept: download ? "application/octet-stream" : "application/vnd.github+json",
        ...(type ? { "Content-Type": type } : {}),
      },
    });
    if (missing && response.status === 404) return null;
    if (download && response.status === 302) {
      const redirect = new URL(response.headers.get("location"));
      requireThat(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(redirect.origin)
        && !redirect.username && !redirect.password, "origem inesperada para o download");
      // Signed URL. Never forward the GitHub token or print this URL.
      const file = await fetch(redirect, options());
      requireThat(file.status === 200, "download do asset recusado");
      return Buffer.from(await file.arrayBuffer());
    }
    requireThat(response.status === (method === "POST" ? 201 : 200), `GitHub API: HTTP ${response.status}`);
    return download ? Buffer.from(await response.arrayBuffer()) : response.json();
  }
  return {
    get: (path) => request(path),
    tag: (tag) => request(`/git/ref/tags/${tag}`, { missing: true }),
    download: (id) => request(`/releases/assets/${id}`, { download: true }),
    upload: (id, name, data) => request(`/releases/${id}/assets?name=${encodeURIComponent(name)}`, {
      method: "POST", data, type: name.endsWith(".json") ? "application/json" : "application/octet-stream",
    }),
    publish: (id) => request(`/releases/${id}`, {
      method: "PATCH", type: "application/json",
      data: JSON.stringify({ draft: false, prerelease: false, make_latest: "true" }),
    }),
  };
}

// Never authorize a lower version just because someone moved the "latest" pointer.
async function checkHistory(api, d) {
  const latest = await api.get("/releases/latest");
  requireThat(latest.draft === false && latest.prerelease === false, "última estável inválida");
  assertNewer(d.version, latest.tag_name);
  for (let page = 1; ; page++) {
    const rows = await api.get(`/releases?per_page=100&page=${page}`);
    requireThat(Array.isArray(rows), "histórico inesperado");
    for (const row of rows) {
      if (String(row.id) === d.draft_id) continue;
      requireThat(row.tag_name !== d.tag, "outra release já usa a tag");
      if (!row.draft && !row.prerelease) assertNewer(d.version, row.tag_name);
    }
    if (rows.length < 100) break;
  }
}

async function checkReview(api, d) {
  const reviews = await api.get(`/actions/runs/${d.run_id}/approvals`);
  assertApproved(reviews);
}

// No draft access, contents write or secrets before the environment is approved.
export async function publicCheck(api, d) {
  const main = await api.get("/git/ref/heads/main");
  requireThat(main.object.type === "commit" && main.object.sha === d.workflow_sha, "main mudou");
  await checkHistory(api, d);
  requireThat(await api.tag(d.tag) === null, "tag pública inesperada ou divergente");
}

// The protected job checks every asset before signing, before publishing and after publication.
export async function inspect(api, d, { approved = false, extra = [], published = false } = {}) {
  if (approved) await checkReview(api, d);
  if (published) {
    const tag = await api.tag(d.tag);
    requireThat(tag?.object.type === "commit" && tag.object.sha === d.workflow_sha, "tag pública divergente");
  } else await publicCheck(api, d);
  const expected = [...draftAssets(d), ...extra];
  const release = await api.get(`/releases/${d.draft_id}`);
  assertRelease(d, release, expected, published);
  const files = new Map();
  for (const asset of expected) {
    const bytes = await api.download(asset.id);
    requireThat(bytes.length > 0 && sha256(bytes) === asset.hash, `SHA-256 divergente: ${asset.name}`);
    files.set(asset.name, bytes);
  }
  const notes = validateNotes(files.get("notes.md"), release.body);
  // The installer can be large. Re-read the mutable metadata after the transfer,
  // especially before flipping draft=false. GitHub has no atomic compare-and-publish.
  if (!published) {
    const fresh = await api.get(`/releases/${d.draft_id}`);
    assertRelease(d, fresh, expected);
    requireThat(fresh.body === release.body, "descrição mudou durante o download");
  }
  return { files, notes };
}

function summary(d) {
  return [
    `### ${d.tag} · estável · solicitação \`${d.request_id}\``,
    "",
    "Renan, confira o recibo privado e todos os hashes antes de aprovar. Rejeite qualquer diferença.",
    "",
    "| Item | Valor |", "|---|---|",
    `| SHA-256 do recibo | \`${d.receipt_sha256}\` |`,
    `| SHA-256 do instalador | \`${d.sha256}\` |`,
    `| SHA-256 das notas | \`${d.notes_sha256}\` |`,
    `| Commit do publicador | \`${d.workflow_sha}\` |`,
    `| IDs do rascunho, instalador e notas | \`${d.draft_id}\`, \`${d.installer_id}\`, \`${d.notes_id}\` |`,
    `| Execução | \`${d.run_id}\` |`, "",
  ].join("\n");
}

async function preflight(api, d, approved) {
  if (approved) {
    const { files } = await inspect(api, d, { approved: true });
    mkdirSync("dist", { mode: 0o700 });
    writeFileSync(join("dist", d.installer), files.get(d.installer), { flag: "wx", mode: 0o600 });
    appendFileSync(process.env.GITHUB_ENV, `INSTALLER=${d.installer}\nVERSION=${d.version}\n`);
  } else await publicCheck(api, d);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(d));
}

// No signing secret is passed to this process. Verify the detached signature over
// the freshly downloaded bytes and the exact trusted version before any upload.
export function outputs(d, { files, notes }, signature, pubBase64) {
  const sigBase64 = signature.toString("utf8").trim();
  verifyUpdateSignature({ data: files.get(d.installer), sigBase64, pubBase64, version: d.version });
  const manifest = asJson(buildManifest({
    version: d.version, notes, pubDate: new Date().toISOString(), signature: sigBase64,
    url: `https://github.com/${RELEASES_REPO}/releases/download/${d.tag}/${d.installer}`,
  }));
  return new Map([
    [`${d.installer}.sig`, signature], ["latest.json", manifest],
    ["release-provenance.json", asJson(provenance(d, signature, manifest, CLI_VERSION))],
  ]);
}

async function publish(api, d) {
  const current = await inspect(api, d, { approved: true });
  const signature = readFileSync(join("dist", `${d.installer}.sig`));
  const extra = [];
  for (const [name, bytes] of outputs(d, current, signature, process.env.UPDATER_PUBKEY)) {
    const asset = await api.upload(d.draft_id, name, bytes);
    extra.push({ id: String(asset.id), name, hash: sha256(bytes) });
  }
  await inspect(api, d, { approved: true, extra });
  // No delete, overwrite, retag or automatic retries of writes on ambiguous responses.
  console.log("Publicando. Em caso de falha, confira o estado público antes de qualquer ação.");
  await api.publish(d.draft_id);
  for (let n = 0; n < 5; n++) {
    const latest = await api.get("/releases/latest");
    if (String(latest.id) === d.draft_id && latest.tag_name === d.tag) {
      await inspect(api, d, { approved: true, extra, published: true });
      console.log(`Publicada e conferida: https://github.com/${RELEASES_REPO}/releases/tag/${d.tag}`);
      return;
    }
    await pause(5_000);
  }
  throw new Error("a release pode estar pública, mas latest não foi confirmado");
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const d = validateDispatch(event, process.env);
  const api = github(process.env.GH_TOKEN);
  switch (process.argv[2]) {
    case "check": return preflight(api, d, false);
    case "approved": return preflight(api, d, true);
    case "publish": return publish(api, d);
    default: throw new Error("etapa inválida");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
