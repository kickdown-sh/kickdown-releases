// Public side of the contract. The request and hashes identify a private receipt.
// No source checkout, private commit, user-provided command or signing tool input.
import { createHash } from "node:crypto";
import { RELEASES_REPO } from "./release-manifest.mjs";

const OWNER_ID = "118936375";
const OWNER = "kickdown-sh";
const MAIN = "refs/heads/main";
const ID = /^[1-9][0-9]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STABLE = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const FIELDS = {
  version: STABLE, request_id: REQUEST_ID, receipt_sha256: SHA256, sha256: SHA256,
  notes_sha256: SHA256, workflow_sha: SHA1, draft_id: ID, installer_id: ID, notes_id: ID,
};

// All diagnostics are static or use a known, locally generated name. GitHub treats
// some lines on stdout as commands, so never echo the body, raw inputs or responses.
export function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isId = (value) => typeof value === "string" && ID.test(value) && Number.isSafeInteger(Number(value));
const owner = (user) => String(user?.id) === OWNER_ID && user?.login === OWNER && user.type === "User";

export function validateDispatch(event, env) {
  const values = event.inputs;
  requireThat(values && Object.keys(values).length === Object.keys(FIELDS).length, "entradas inesperadas");
  for (const [field, pattern] of Object.entries(FIELDS)) {
    const value = values[field];
    requireThat(typeof value === "string" && pattern.test(value), `entrada inválida: ${field}`);
    if (pattern === ID) requireThat(isId(value), `id inválido: ${field}`);
  }
  requireThat(values.installer_id !== values.notes_id, "IDs dos assets inválidos");
  requireThat(
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.GITHUB_REPOSITORY === RELEASES_REPO && env.GITHUB_REPOSITORY_ID === "1384288235" &&
    env.GITHUB_REF === MAIN && env.GITHUB_WORKFLOW_REF === `${RELEASES_REPO}/.github/workflows/sign-publish.yml@${MAIN}` &&
    env.GITHUB_SHA === values.workflow_sha && env.GITHUB_WORKFLOW_SHA === values.workflow_sha &&
    env.GITHUB_RUN_ATTEMPT === "1" && isId(env.GITHUB_RUN_ID),
    "workflow, commit, branch ou tentativa inválida",
  );
  const actor = env.GITHUB_ACTOR_ID;
  requireThat(
    isId(actor) && actor !== OWNER_ID && actor === env.KD_DISPATCHER_ID &&
    env.GITHUB_ACTOR === env.GITHUB_TRIGGERING_ACTOR && env.GITHUB_ACTOR?.endsWith("[bot]") &&
    event.sender?.type === "Bot" && event.sender.login === env.GITHUB_ACTOR && String(event.sender.id) === actor,
    "somente a GitHub App autorizada pode solicitar a publicação",
  );
  return {
    ...values, tag: `v${values.version}`, installer: `KICKDOWN_${values.version}_x64-setup.exe`,
    run_id: env.GITHUB_RUN_ID, run_attempt: env.GITHUB_RUN_ATTEMPT,
  };
}

// Require an actual review, even if protection rules change, the environment
// gets recreated or an administrator uses the deployment bypass.
export function assertApproved(reviews) {
  const matches = reviews.filter((review) => review.environments?.some((item) => item.name === "release"));
  requireThat(matches.length === 1 && matches[0].state === "approved" && owner(matches[0].user),
    "o titular ainda não aprovou este run no environment release");
}

export function assertNewer(version, tag) {
  requireThat(typeof tag === "string" && tag.startsWith("v") && STABLE.test(tag.slice(1)),
    "tag estável anterior inválida");
  const previous = tag.slice(1).split(".").map(BigInt);
  for (const [n, part] of version.split(".").map(BigInt).entries()) {
    if (part > previous[n]) return;
    if (part < previous[n]) break;
  }
  throw new Error("a versão precisa ser superior às estáveis já publicadas");
}

export function draftAssets(d) {
  return [
    { name: d.installer, id: d.installer_id, hash: d.sha256, original: true },
    { name: "notes.md", id: d.notes_id, hash: d.notes_sha256, original: true },
  ];
}

export function assertRelease(d, release, expected, published = false) {
  requireThat(
    String(release.id) === d.draft_id && release.tag_name === d.tag &&
    release.name === `KICKDOWN ${d.version}` && release.target_commitish === d.workflow_sha &&
    release.prerelease === false && release.draft === !published &&
    (published ? !!release.published_at : release.published_at === null) && owner(release.author),
    "identidade, autor, estado ou destino da release divergente",
  );
  requireThat(release.assets.length === expected.length &&
    new Set(release.assets.map((a) => a.id)).size === expected.length,
    "conjunto de assets divergente");
  for (const asset of expected) {
    const item = release.assets.find((a) => a.name === asset.name);
    requireThat(item && isId(asset.id) && String(item.id) === asset.id && item.state === "uploaded" &&
      item.size > 0 && item.digest === `sha256:${asset.hash}` && (!asset.original || owner(item.uploader)),
      `asset divergente: ${asset.name}`);
  }
}

export function validateNotes(bytes, body) {
  const notes = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  requireThat(notes.trim().length > 0 && !/[\r\0\uFEFF]/.test(notes) &&
    notes === `${notes.trim()}\n` &&
    (body === notes || body === notes.slice(0, -1)), "notes.md e descrição devem corresponder em UTF-8/LF");
  return notes.trim();
}

// Whitelist, never spread the event, environment, approval text or private receipt.
export function provenance(d, signature, manifest, cliVersion) {
  return {
    schema: "kickdown.release-provenance.v1",
    version: d.version, tag: d.tag, channel: "stable",
    request_id: d.request_id, receipt_sha256: d.receipt_sha256,
    workflow_sha: d.workflow_sha, run_id: d.run_id, run_attempt: d.run_attempt,
    draft_id: d.draft_id, installer: d.installer, installer_id: d.installer_id, sha256: d.sha256,
    notes_id: d.notes_id, notes_sha256: d.notes_sha256, tauri_cli: cliVersion,
    signature_sha256: sha256(signature), manifest_sha256: sha256(manifest),
  };
}
