// 课题、论文、设想和设置等 JSON 数据的安全读写。
// - 写入：先写同目录的临时文件并刷到磁盘，再把旧文件复制成 .bak，最后改名替换。写到一半断电或被结束，
//   原文件保持完整；同一个文件的写入在进程内排队，不会交错。
// - 读取：文件损坏时用 .bak 恢复，损坏的文件改名保留（.corrupt-时间），并通知上层提醒研究者。
// - 版本：对象数据写入时带 schemaVersion。读到比当前程序更新的数据时只读，拒绝改写，
//   避免退回旧版本后悄悄丢掉新版本写入的字段；读到更旧的数据时，第一次改写前先留一份 .v<旧版本>.bak。
import { copyFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** 当前程序写出的数据版本。改动数据格式时加 1，并在 migrations 里补上从旧版本升级的步骤。 */
export const DATA_SCHEMA_VERSION = 1;

/**
 * 迁移步骤：from 版本的数据如何变成 from + 1。数据第一次被新程序读取时按顺序执行，结果在下次写入时落盘。
 * 0 → 1：只是开始记录版本号，内容不变。
 * @type {Record<number, (data: object, path: string) => object>}
 */
export const migrations = {
  0: (data) => data,
};

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
const transient = new Set(["EPERM", "EBUSY", "EACCES"]);

export class DataVersionError extends Error {
  constructor(path, version, supported) {
    super(`这个数据文件由更新版本的 AutoResearch 写入（数据版本 ${version}，当前程序支持到 ${supported}）：${path}。为了不丢失新版本的数据，当前程序只读取、不改写它。请升级 AutoResearch 后再修改。`);
    this.name = "DataVersionError";
    this.code = "DATA_FROM_NEWER_VERSION";
  }
}

export class DataCorruptError extends Error {
  constructor(path, cause) {
    super(`数据文件已损坏，也没有可用的备份：${path}。原文件没有改动，可以手动打开检查，或把诊断包发给开发者。（${cause?.message ?? cause}）`);
    this.name = "DataCorruptError";
    this.code = "DATA_CORRUPT";
  }
}

export class DataStore {
  /**
   * @param {object} [options]
   * @param {(level: string, event: string, data?: object) => void} [options.log]
   * @param {(info: { path: string, corruptCopy: string | null, error: string }) => void} [options.onRecovered]
   * @param {number} [options.schemaVersion]
   * @param {(ms: number) => Promise<void>} [options.wait]
   * @param {(from: string, to: string) => Promise<void>} [options.renameFile] 测试用
   */
  constructor({ log = () => {}, onRecovered = () => {}, schemaVersion = DATA_SCHEMA_VERSION, wait = (ms) => new Promise((done) => setTimeout(done, ms)), renameFile = rename } = {}) {
    Object.assign(this, { log, onRecovered, schemaVersion, wait, renameFile });
    this.queues = new Map();
    this.older = new Map();
    /** 本次运行中从备份恢复过的文件，诊断包会列出。 */
    this.recovered = [];
  }

  /**
   * 读取 JSON。文件不存在时返回 fallback；损坏时尝试用 .bak 恢复。
   * @param {string} path
   * @param {any} fallback
   * @param {{ versioned?: boolean }} [options] versioned=false 用于其他模块自己管理格式的文件，只读不迁移。
   */
  async read(path, fallback, { versioned = true } = {}) {
    let text;
    try { text = await readFile(path, "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") return fallback;
      throw error;
    }
    let data;
    try { data = parse(text); }
    catch (error) { data = await this.recover(path, error); }
    return versioned ? this.upgrade(path, data) : data;
  }

  /**
   * 原子写入 JSON。
   * @param {string} path
   * @param {any} value
   * @param {{ versioned?: boolean }} [options]
   */
  async write(path, value, { versioned = true } = {}) {
    return this.serial(path, async () => {
      if (versioned) {
        let current;
        try { current = parse(await readFile(path, "utf8")); }
        catch (error) {
          if (error instanceof SyntaxError) throw new DataCorruptError(path, error);
          if (error.code !== "ENOENT") throw error;
        }
        if (isRecord(current)) {
          const version = schemaVersionOf(current);
          if (version > this.schemaVersion) throw new DataVersionError(path, version, this.schemaVersion);
          if (version < this.schemaVersion) this.older.set(path, version);
        }
      }
      const data = versioned && isRecord(value) ? { ...value, schemaVersion: this.schemaVersion } : value;
      await this.writeText(path, `${JSON.stringify(data, null, 2)}\n`);
    });
  }

  /** 按版本号升级读到的数据；比当前程序新的数据标记为只读。 */
  async upgrade(path, data) {
    if (!isRecord(data)) return data;
    const version = schemaVersionOf(data);
    if (version > this.schemaVersion) {
      this.log("warn", "data.newer-version", { path, version, supported: this.schemaVersion });
      return data;
    }
    if (version === this.schemaVersion) return data;
    let current = data;
    for (let from = version; from < this.schemaVersion; from += 1) {
      const step = migrations[from];
      if (!step) throw new Error(`缺少数据迁移步骤：版本 ${from} → ${from + 1}（${path}）。`);
      current = step(current, path);
    }
    return current;
  }

  async recover(path, error) {
    const backup = `${path}.bak`;
    let data;
    try { data = parse(await readFile(backup, "utf8")); }
    catch (backupError) {
      this.log("error", "data.corrupt", { path, error, backupError });
      throw new DataCorruptError(path, error);
    }
    const corruptCopy = `${path}.corrupt-${stamp()}-${randomUUID().slice(0, 8)}`;
    const restored = await this.serial(path, async () => {
      // 同时有几处在读这个文件时，只恢复一次。
      try {
        parse(await readFile(path, "utf8"));
        return false;
      } catch (currentError) {
        if (!(currentError instanceof SyntaxError)) throw currentError;
      }
      await copyFile(path, corruptCopy, constants.COPYFILE_EXCL);
      await this.writeText(path, `${JSON.stringify(data, null, 2)}\n`, { backup: false });
      return true;
    });
    if (!restored) return parse(await readFile(path, "utf8"));
    const info = { path, corruptCopy, error: error.message };
    this.recovered.push({ ...info, at: new Date().toISOString() });
    this.log("warn", "data.recovered", info);
    try { this.onRecovered(info); } catch { /* 提醒失败不影响恢复 */ }
    return data;
  }

  serial(path, operation) {
    const previous = this.queues.get(path) ?? Promise.resolve();
    const next = previous.then(operation);
    // 队列里只放不会失败的尾巴：前一次写入失败不影响后一次，也不会变成未处理的拒绝。
    const tail = next.then(() => {}, () => {});
    this.queues.set(path, tail);
    void tail.then(() => { if (this.queues.get(path) === tail) this.queues.delete(path); });
    return next;
  }

  async writeText(path, text, { backup = true } = {}) {
    await mkdir(dirname(path), { recursive: true });
    const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    const handle = await open(temporary, "w");
    try {
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally { await handle.close(); }
      if (backup) {
        const older = this.older.get(path);
        if (older !== undefined) {
          // 第一次用新格式改写旧数据前，留一份旧版本的原样备份；已经有了就不覆盖。
          await copyFile(path, `${path}.v${older}.bak`, constants.COPYFILE_EXCL).catch((error) => { if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error; });
          this.older.delete(path);
        }
        await copyFile(path, `${path}.bak`).catch((error) => { if (error.code !== "ENOENT") throw error; });
      }
      await this.replace(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      this.log("error", "data.write-failed", { path, error });
      throw error;
    }
  }

  /** Windows 上杀毒软件或索引服务短暂占用文件时改名会失败，稍等重试几次。 */
  async replace(from, to) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await this.renameFile(from, to); }
      catch (error) {
        if (!transient.has(error.code) || attempt >= 6) throw error;
        await this.wait(40 * (attempt + 1));
      }
    }
  }
}

function parse(text) {
  // 截断写入时常见的是空文件或只剩半个对象。
  if (!text.trim()) throw new SyntaxError("文件为空");
  try { return JSON.parse(text.replace(/^﻿/, "")); }
  catch { throw new SyntaxError("文件不是有效的 JSON"); }
}

function schemaVersionOf(data) {
  return Number.isInteger(data.schemaVersion) && data.schemaVersion >= 0 ? data.schemaVersion : 0;
}
