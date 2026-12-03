import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataStore, DataVersionError } from "./data-store.mjs";
import { discoverProjectDirectories } from "./project-directories.mjs";

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "ar-store-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("写入带数据版本号，并保留上一份为 .bak；不留下临时文件", () => withDir(async (dir) => {
  const store = new DataStore();
  const file = join(dir, "project.json");
  await store.write(file, { title: "一" });
  await store.write(file, { title: "二" });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { title: "二", schemaVersion: 1 });
  assert.deepEqual(JSON.parse(await readFile(`${file}.bak`, "utf8")), { title: "一", schemaVersion: 1 });
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
  assert.deepEqual(await store.write(join(dir, "list.json"), [1, 2]), undefined);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "list.json"), "utf8")), [1, 2], "数组不加版本号");
}));

test("同一文件并发写入按顺序完成，内容不交错", () => withDir(async (dir) => {
  const store = new DataStore();
  const file = join(dir, "project.json");
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.write(file, { index, text: "长".repeat(5000) })));
  const final = JSON.parse(await readFile(file, "utf8"));
  assert.equal(final.index, 19);
}));

test("文件写坏时用 .bak 恢复，坏文件改名保留，并通知上层", () => withDir(async (dir) => {
  const recovered = [];
  const store = new DataStore({ onRecovered: (info) => recovered.push(info) });
  const file = join(dir, "project.json");
  await store.write(file, { title: "原来的" });
  await store.write(file, { title: "最新的" });
  await writeFile(file, '{"title": "写到一半', "utf8");
  const [first, second] = await Promise.all([store.read(file, null), store.read(file, null)]);
  assert.equal(first.title, "原来的");
  assert.equal(second.title, "原来的");
  assert.equal(recovered.length, 1, "并发读取只恢复一次");
  assert.match(recovered[0].corruptCopy, /project\.json\.corrupt-/);
  assert.equal(await readFile(recovered[0].corruptCopy, "utf8"), '{"title": "写到一半');
  assert.equal(JSON.parse(await readFile(file, "utf8")).title, "原来的", "恢复的内容写回原文件");
  assert.equal(store.recovered.length, 1);
}));

test("空文件也算损坏；没有备份时给出清楚的错误，不改动原文件", () => withDir(async (dir) => {
  const store = new DataStore();
  const file = join(dir, "settings.json");
  await writeFile(file, "", "utf8");
  await assert.rejects(store.read(file, {}), (error) => error.code === "DATA_CORRUPT" && /没有可用的备份/.test(error.message));
  assert.equal(await readFile(file, "utf8"), "");
  assert.deepEqual(await store.read(join(dir, "missing.json"), { empty: true }), { empty: true }, "不存在时返回默认值");
}));

test("更新版本写入的数据只读不改写；旧数据第一次改写前留一份原样备份", () => withDir(async (dir) => {
  const store = new DataStore();
  const newer = join(dir, "newer.json");
  await writeFile(newer, JSON.stringify({ schemaVersion: 2, title: "新版本", futureField: [1] }), "utf8");
  await assert.rejects(store.write(newer, { title: "未经读取直接写入" }), DataVersionError);
  assert.equal((await store.read(newer, null)).futureField[0], 1);
  await assert.rejects(store.write(newer, { title: "旧版本改的" }), DataVersionError);
  assert.equal(JSON.parse(await readFile(newer, "utf8")).futureField[0], 1, "新版本的字段没有被抹掉");

  const legacy = join(dir, "legacy.json");
  await writeFile(legacy, JSON.stringify({ title: "没有版本号的旧数据" }), "utf8");
  const data = await store.read(legacy, null);
  await store.write(legacy, { ...data, title: "改过" });
  assert.deepEqual(JSON.parse(await readFile(`${legacy}.v0.bak`, "utf8")), { title: "没有版本号的旧数据" });
  await store.write(legacy, { title: "再改" });
  assert.deepEqual(JSON.parse(await readFile(`${legacy}.v0.bak`, "utf8")), { title: "没有版本号的旧数据" }, "旧版本备份只留第一次");
}));

test("恢复写入失败时保留原文件、可用备份和损坏副本", () => withDir(async (dir) => {
  const file = join(dir, "project.json");
  const original = '{"title": "原有的"}';
  await writeFile(`${file}.bak`, original, "utf8");
  await writeFile(file, '{"title":', "utf8");
  const store = new DataStore({ renameFile: async () => { throw new Error("写入失败"); } });
  await assert.rejects(store.read(file, null), /写入失败/);
  assert.equal(await readFile(file, "utf8"), '{"title":');
  assert.equal(await readFile(`${file}.bak`, "utf8"), original);
  assert.equal((await readdir(dir)).filter((name) => name.startsWith("project.json.corrupt-")).length, 1);
}));

test("Windows 上改名暂时被占用时会重试，一直失败时清掉临时文件并报错", () => withDir(async (dir) => {
  const { rename } = await import("node:fs/promises");
  const waits = [];
  let failures = 2;
  const busy = () => Object.assign(new Error("busy"), { code: "EBUSY" });
  const store = new DataStore({ wait: async (ms) => { waits.push(ms); }, renameFile: async (from, to) => { if (failures-- > 0) throw busy(); return rename(from, to); } });
  await store.write(join(dir, "a.json"), { ok: true });
  assert.deepEqual(waits, [40, 80]);
  assert.equal(JSON.parse(await readFile(join(dir, "a.json"), "utf8")).ok, true);

  const stuck = new DataStore({ wait: async () => {}, renameFile: async () => { throw busy(); } });
  await assert.rejects(stuck.write(join(dir, "b.json"), { ok: true }), /busy/);
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
}));

test("一个课题的 project.json 坏了且没有备份：跳过它，其他课题照常列出", () => withDir(async (dir) => {
  const store = new DataStore();
  const good = "11111111-1111-4111-8111-111111111111";
  const bad = "22222222-2222-4222-8222-222222222222";
  await mkdir(join(dir, `好--${good}`));
  await mkdir(join(dir, `坏--${bad}`));
  await store.write(join(dir, `好--${good}`, "project.json"), { id: good, title: "好" });
  await writeFile(join(dir, `坏--${bad}`, "project.json"), "{", "utf8");
  await assert.rejects(discoverProjectDirectories(dir), SyntaxError, "不传 onError 时保持原来的行为");
  const skipped = [];
  const found = await discoverProjectDirectories(dir, { read: (file) => store.read(file, null), onError: (root, error) => skipped.push({ root, error }) });
  assert.deepEqual(found.map((item) => item.project.id), [good]);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].error.code, "DATA_CORRUPT");
}));
