// Only synthetic metadata and inert text blobs. No network, installer, workflow,
// tokens or production signing keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertApproved, assertNewer, provenance, sha256, validateDispatch, validateNotes } from "./release-policy.mjs";
import { inspect, outputs, publicCheck } from "./publisher.mjs";
import { CLI_VERSION, INTEGRITY, assertIntegrity } from "./tauri-cli.mjs";

const owner = { id: 118936375, login: "kickdown-sh", type: "User" };
const bot = { id: 777, login: "dispatcher[bot]", type: "Bot" };
const approved = { state: "approved", environments: [{ name: "release" }], user: owner };
const installer = Buffer.from("inert test bytes");
const notes = Buffer.from("Notas da versão\n");
const inputs = {
  request_id: "cc20b7bd-afc3-4cf2-b789-94bd727d0979", version: "1.2.21", sha256: sha256(installer),
  notes_sha256: sha256(notes), receipt_sha256: "f".repeat(64), workflow_sha: "c".repeat(40),
  draft_id: "123", installer_id: "456", notes_id: "789",
};
const env = {
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "kickdown-sh/kickdown-releases",
  GITHUB_REPOSITORY_ID: "1384288235", GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1",
  GITHUB_WORKFLOW_REF: "kickdown-sh/kickdown-releases/.github/workflows/sign-publish.yml@refs/heads/main",
  GITHUB_SHA: inputs.workflow_sha, GITHUB_WORKFLOW_SHA: inputs.workflow_sha, GITHUB_RUN_ID: "987",
  KD_DISPATCHER_ID: "777", GITHUB_ACTOR_ID: "777", GITHUB_ACTOR: bot.login, GITHUB_TRIGGERING_ACTOR: bot.login,
};
const dispatch = (fields = {}, context = {}, sender = bot) =>
  validateDispatch({ inputs: { ...inputs, ...fields }, sender }, { ...env, ...context });
const d = dispatch();

function fixture() {
  const assets = new Map([["456", installer], ["789", notes]]);
  const release = {
    id: 123, tag_name: d.tag, name: "KICKDOWN 1.2.21", draft: true, prerelease: false,
    published_at: null, target_commitish: d.workflow_sha, author: owner, body: notes.toString(),
    assets: [...assets].map(([id, bytes]) => ({
      id: Number(id), name: id === d.installer_id ? d.installer : "notes.md", state: "uploaded",
      size: bytes.length, digest: `sha256:${sha256(bytes)}`, uploader: owner,
    })),
  };
  const latest = { id: 122, draft: false, prerelease: false, tag_name: "v1.2.20" };
  const data = {
    "/releases/123": release, "/releases/latest": latest, "/releases?per_page=100&page=1": [release, latest],
    "/git/ref/heads/main": { object: { type: "commit", sha: d.workflow_sha } },
    "/actions/runs/987/approvals": [approved],
  };
  const api = {
    get: async (path) => { assert.ok(Object.hasOwn(data, path), path); return data[path]; },
    download: async (id) => { assert.ok(assets.has(id)); return assets.get(id); },
    tag: async (tag) => { assert.equal(tag, d.tag); return null; },
  };
  return { api, release, data, assets };
}

test("only nine validated string inputs and a stable version", () => {
  assert.equal(d.tag, "v1.2.21");
  assert.equal(d.installer, "KICKDOWN_1.2.21_x64-setup.exe");
  for (const changes of [
    { version: "1.2.21-beta.1" }, { version: "1.2.21-rc.1" }, { version: "1.2.21+build" },
    { version: "01.2.21" }, { version: "1000000000.2.21" }, { version: "1.2.21\n" },
    { request_id: "cc20b7bd-afc3-1cf2-b789-94bd727d0979" },
    { request_id: "cc20b7bd-afc3-4cf2-6789-94bd727d0979" }, { sha256: "b".repeat(63) },
    { notes_sha256: "X".repeat(64) }, { receipt_sha256: "0" }, { workflow_sha: "z".repeat(40) },
    { draft_id: "01" }, { draft_id: "9007199254740992" }, { notes_id: d.installer_id }, { installer_id: 456 },
    { commit: "a".repeat(40) }, { channel: "stable" }, { tauri_cli: "2.11.5" },
  ]) assert.throws(() => dispatch(changes));
});

test("require a distinct, configured bot, exact main/public repository/workflow and first attempt", () => {
  for (const changes of [
    { KD_DISPATCHER_ID: "" }, { KD_DISPATCHER_ID: "0777" }, { KD_DISPATCHER_ID: "888" },
    { GITHUB_ACTOR_ID: "118936375", KD_DISPATCHER_ID: "118936375" },
    { GITHUB_TRIGGERING_ACTOR: "other[bot]" }, { GITHUB_EVENT_NAME: "push" }, { GITHUB_REF: "refs/heads/Main" },
    { GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_WORKFLOW_SHA: "a".repeat(40) }, { GITHUB_SHA: "b".repeat(40) },
    { GITHUB_WORKFLOW_REF: "other.yml" }, { GITHUB_REPOSITORY: "other/repo" }, { GITHUB_REPOSITORY_ID: "1" },
  ]) assert.throws(() => dispatch({}, changes));
  assert.throws(() => dispatch({}, {}, { ...bot, type: "User" }));
});

test("only Renan's explicit approval for release counts", () => {
  assert.doesNotThrow(() => assertApproved([approved]));
  for (const reviews of [
    [], [approved, approved], [{ ...approved, state: "rejected" }], [{ ...approved, user: bot }],
    [{ ...approved, user: { ...owner, id: 555 } }], [{ ...approved, environments: [{ name: "other" }] }],
  ]) assert.throws(() => assertApproved(reviews));
});

test("recheck the full inventory and actual bytes on both sides of the approval", async () => {
  const { api, data, assets } = fixture();
  data["/actions/runs/987/approvals"] = [];
  const result = await inspect(api, d);
  assert.equal(result.notes, "Notas da versão");
  assert.deepEqual(result.files.get(d.installer), installer);
  await assert.rejects(inspect(api, d, { approved: true }), /ainda não aprovou/);
  data["/actions/runs/987/approvals"] = [approved];
  await inspect(api, d, { approved: true });
  for (const [id, original] of assets) {
    assets.set(id, Buffer.from("diferente"));
    await assert.rejects(inspect(api, d, { approved: true }), /SHA-256/);
    assets.set(id, original);
  }
});

test("reject changed drafts, labels, identities, extra assets and tag reuse", async () => {
  for (const change of [
    (r) => { r.id++; }, (r) => { r.tag_name = "v1.2.22"; }, (r) => { r.name = "Outro"; },
    (r) => { r.target_commitish = "main"; }, (r) => { r.body = "Aprovado"; }, (r) => { r.author = bot; },
    (r) => { r.draft = false; }, (r) => { r.prerelease = true; }, (r) => { r.published_at = "2026-01-01"; },
    (r) => { r.assets.push({ name: "extra" }); }, (r) => { r.assets.pop(); },
    (r) => { r.assets[0].id++; }, (r) => { r.assets[0].digest = "sha256:errado"; },
    (r) => { r.assets[1].id = r.assets[0].id; }, (r) => { r.assets[1].name = "Notes.md"; },
    (r) => { r.assets[1].uploader = bot; }, (r) => { r.assets[1].state = "starter"; },
  ]) {
    const { api, release } = fixture();
    change(release);
    await assert.rejects(inspect(api, d));
  }
  const { api } = fixture();
  api.tag = async () => ({ object: { sha: d.workflow_sha, type: "commit" } });
  await assert.rejects(inspect(api, d), /tag pública/);
});

test("recheck main and compare every stable numerically, including paginated history", async () => {
  assert.doesNotThrow(() => assertNewer("1.10.0", "v1.9.9"));
  for (const tag of ["v1.2.21", "v1.3.0", "v2.0.0", "v1.2.21-beta.2"]) {
    assert.throws(() => assertNewer(d.version, tag));
  }
  const { api, data } = fixture();
  data["/git/ref/heads/main"].object.sha = "d".repeat(40);
  await assert.rejects(inspect(api, d), /main mudou/);
  data["/git/ref/heads/main"].object.sha = d.workflow_sha;
  data["/releases?per_page=100&page=1"] = Array(100).fill({ prerelease: true, tag_name: "canal-beta" });
  data["/releases?per_page=100&page=2"] = [{ draft: false, prerelease: false, tag_name: "v1.2.22" }];
  await assert.rejects(inspect(api, d), /superior/);
});

test("draft metadata must still match when the download completes", async () => {
  const { api, release } = fixture();
  const get = api.get;
  let reads = 0;
  api.get = async (path) => {
    if (path === "/releases/123" && ++reads === 2) return { ...release, body: "alterado" };
    return get(path);
  };
  await assert.rejects(inspect(api, d, { approved: true }), /mudou durante/);
});

test("notes are canonical UTF-8 LF and exactly the approved body", () => {
  assert.equal(validateNotes(notes, notes.toString().trimEnd()), "Notas da versão");
  for (const bad of ["\uFEFFa\n", "a\r\n", "a\0\n", " ", "a", "a\n\n", " \n", " a\n", "a \n"]) {
    assert.throws(() => validateNotes(Buffer.from(bad), bad));
  }
  assert.throws(() => validateNotes(Buffer.from([255, 10]), "a\n"));
});

test("require exact IDs and digests for all three additional assets before and after publication", async () => {
  const { api, release, assets } = fixture();
  const extra = [d.installer + ".sig", "latest.json", "release-provenance.json"].map((name, n) => {
    const id = String(900 + n);
    const bytes = Buffer.from(name);
    assets.set(id, bytes);
    release.assets.push({ id: Number(id), name, state: "uploaded", size: bytes.length, digest: "sha256:" + sha256(bytes) });
    return { name, id, hash: sha256(bytes) };
  });
  await assert.rejects(inspect(api, d), /conjunto/);
  await inspect(api, d, { approved: true, extra });
  release.draft = false;
  release.published_at = "2026-11-20T00:00:00Z";
  api.tag = async () => ({ object: { type: "commit", sha: d.workflow_sha } });
  await inspect(api, d, { approved: true, extra, published: true });
  assets.set("901", Buffer.from("alterado"));
  await assert.rejects(inspect(api, d, { approved: true, extra, published: true }), /SHA-256/);
});

test("no private material leaks into provenance, invalid signatures cannot yield a manifest", async () => {
  const { api } = fixture();
  const checked = await inspect(api, d);
  assert.throws(() => outputs(d, checked, Buffer.from("invalid"), "invalid"));
  const publicRecord = provenance({ ...d, private_sha: "forbidden", token: "forbidden" }, notes, installer, CLI_VERSION);
  assert.equal(publicRecord.run_id, d.run_id);
  assert.equal(publicRecord.receipt_sha256, d.receipt_sha256);
  assert.equal(publicRecord.signature_sha256, sha256(notes));
  assert.equal(publicRecord.manifest_sha256, sha256(installer));
  assert.equal(JSON.stringify(publicRecord).includes("forbidden"), false);
});

test("the pinned CLI rejects any other archive; workflow is only manual and approval comes before signing", () => {
  for (const [name, sri] of Object.entries(INTEGRITY)) {
    assert.match(sri, /^sha512-[a-zA-Z0-9+/]{86}==$/);
    assert.throws(() => assertIntegrity(name, Buffer.from("other")));
  }
  const yaml = readFileSync(new URL("../.github/workflows/sign-publish.yml", import.meta.url), "utf8");
  assert.doesNotMatch(yaml, /--clobber|npm install|tauri_cli:|commit:|channel:|prerelease:|pull_request:|push:/);
  assert.match(yaml, /group: kickdown-official-stable/);
  for (const guard of ["github.actor_id == vars.KD_DISPATCHER_ID", "github.run_attempt == 1", "github.ref == 'refs/heads/main'"]) {
    assert.equal(yaml.split(guard).length, 3);
  }
  const stages = ["check-draft.sh check", "environment: release", "check-draft.sh approved", "secrets.TAURI_SIGNING_PRIVATE_KEY", "signer sign", "publisher.mjs publish"];
  let at = -1;
  for (const stage of stages) { assert.ok(yaml.indexOf(stage) > at, stage); at = yaml.indexOf(stage); }
});

test("approval summary uses only public data and has no write permission", async () => {
  const { data, api } = fixture();
  delete data["/releases/123"];
  delete data["/actions/runs/987/approvals"];
  data["/releases?per_page=100&page=1"] = [data["/releases/latest"]];
  await publicCheck({ get: api.get, tag: api.tag }, d);
  const yaml = readFileSync(new URL("../.github/workflows/sign-publish.yml", import.meta.url), "utf8");
  const first = yaml.slice(0, yaml.indexOf("  sign-publish:"));
  assert.match(first, /contents: read/);
  assert.doesNotMatch(first, /: write|secrets[.]|environment: release/);
});
