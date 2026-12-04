import { open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const viewerArtifact = /^viewer_artifact_[^/\\]+\.json\.gz$/i;
const decompress = promisify(gunzip);
const maxCompressedBytes = 16 * 1024 * 1024;
const maxExpandedBytes = 64 * 1024 * 1024;

async function entries(path) {
  return readdir(path, { withFileTypes: true }).catch((error) => {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
    throw error;
  });
}

export async function listSampleArtifacts(workspace) {
  const rootEntries = await entries(workspace);
  const repositories = rootEntries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "results");
  const parents = ["", ...repositories.map((entry) => entry.name)].slice(0, 100);
  const artifacts = [];
  for (const parent of parents) {
    const parentEntries = parent ? await entries(join(workspace, parent)) : rootEntries;
    if (!parentEntries.some((entry) => entry.name === "results" && entry.isDirectory())) continue;
    const results = parent ? `${parent}/results` : "results";
    const datasets = (await entries(join(workspace, results))).filter((entry) => entry.isDirectory());
    for (const dataset of datasets.slice(0, 100)) {
      const directory = `${results}/${dataset.name}`;
      for (const entry of await entries(join(workspace, directory))) {
        if (entry.isFile() && viewerArtifact.test(entry.name)) artifacts.push({ path: `${directory}/${entry.name}`, label: entry.name.slice("viewer_artifact_".length, -".json.gz".length), dataset: dataset.name });
      }
    }
  }
  return artifacts.sort((left, right) => left.path.localeCompare(right.path, "en", { numeric: true }));
}

const records = (value) => Array.isArray(value) ? value.filter((entry) => entry && typeof entry === "object") : [];
const number = (value) => Number.isFinite(value) ? value : null;
const excerpt = (value, limit = 8_000) => {
  const text = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
};

function readRun(id, label, trace) {
  const outcomes = records(trace?.instance_outcomes);
  return {
    id, label, trace,
    model: excerpt(trace?.system?.params?.model || trace?.system?.name, 100),
    samples: outcomes.filter((sample) => typeof sample.instance_id === "string" && sample.instance_id).map((sample) => ({
      id: sample.instance_id,
      reward: number(sample.reward),
      success: typeof sample.success === "boolean" ? sample.success : null,
      seconds: number(sample.latency_seconds),
    })),
  };
}

export function sampleComparison(bundle, selection) {
  if (!bundle?.summary || !Array.isArray(bundle.run_traces)) throw new Error("此文件不是受支持的 CL-Bench 样本轨迹。");
  const runs = records(bundle.run_traces).filter((entry) => Number.isSafeInteger(entry.run_index)).map((entry) => readRun(`run:${entry.run_index}`, `运行 ${entry.run_index + 1}`, entry.trace));
  if (bundle.baseline_trace) runs.push(readRun("baseline", "无状态基线", bundle.baseline_trace));
  if (!selection) return { runs: runs.map(({ id, label, model, samples }) => ({ id, label, model, samples })) };

  const { sampleId, runIds } = selection;
  if (typeof sampleId !== "string" || !Array.isArray(runIds) || runIds.length > 2 || runIds.some((id) => typeof id !== "string")) throw new Error("样本对比参数无效。");
  return { traces: runs.filter((run) => runIds.includes(run.id)).map((run) => {
    const instanceTrace = records(run.trace?.instance_traces).find((trace) => records(trace.instance_outcomes).some((sample) => sample.instance_id === sampleId));
    const interactions = instanceTrace ? records(instanceTrace.interactions) : records(run.trace?.interactions).filter((item) => item.query?.instance_id === sampleId);
    return {
      runId: run.id,
      totalSteps: interactions.length,
      steps: interactions.slice(0, 100).map((item) => ({
        number: number(item.step_number),
        input: excerpt(item.query?.prompt),
        actionType: excerpt(item.response?.action_type, 80),
        action: excerpt(item.response?.action),
        observation: excerpt(item.observation?.content),
      })),
    };
  }) };
}

export async function readSampleArtifact(path, selection) {
  if (!viewerArtifact.test(basename(path))) throw new Error("请选择 CL-Bench 导出的样本轨迹文件。");
  const source = await open(path, "r");
  let content;
  try {
    const info = await source.stat();
    if (!info.isFile() || info.size > maxCompressedBytes) throw new Error("样本轨迹文件过大或不可读取。");
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await source.read(buffer, 0, buffer.length, 0);
    content = buffer.subarray(0, bytesRead);
  } finally {
    await source.close();
  }
  let bundle;
  try {
    bundle = JSON.parse((await decompress(content, { maxOutputLength: maxExpandedBytes })).toString("utf8"));
  } catch {
    throw new Error("无法读取样本轨迹。请检查文件是否完整及是否超过预览大小限制。");
  }
  return sampleComparison(bundle, selection);
}
