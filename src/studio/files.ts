import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { computeLogicHash } from "../core/canonical";
import type { LogicDocument } from "../core/types";
import { parseLogicDocument } from "../schema";

export interface StudioFile {
  fileName: string;
  path: string;
  flow: LogicDocument;
  revision: string;
}

export type StudioFiles =
  | { kind: "single"; entries: [StudioFile] }
  | { kind: "directory"; entries: StudioFile[] };

export class StudioConflictError extends Error {}

function fileRevision(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseStudioFlow(raw: unknown): LogicDocument {
  const flow = parseLogicDocument(raw);
  if (flow.contract.logicHash !== computeLogicHash(flow.logic)) {
    throw new Error("The document's logic hash does not match its logic.");
  }
  return flow;
}

async function readStudioFile(path: string, allowSymlink = false) {
  const file = await open(
    path,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      (allowSymlink ? 0 : constants.O_NOFOLLOW),
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file.");
    return { bytes: await file.readFile(), stat };
  } finally {
    await file.close();
  }
}

async function loadStudioFile(
  path: string,
  allowSymlink = false,
): Promise<StudioFile> {
  try {
    const { bytes } = await readStudioFile(path, allowSymlink);
    const flow = parseStudioFlow(JSON.parse(bytes.toString("utf8")));
    return {
      fileName: basename(path),
      path,
      flow,
      revision: fileRevision(bytes),
    };
  } catch (error) {
    throw new Error(
      `Could not load flow "${path}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function loadStudioFiles(
  source: { directory: string } | { file: string; write: boolean },
): Promise<StudioFiles> {
  if ("file" in source) {
    const absolute = resolve(source.file);
    const path = join(await realpath(dirname(absolute)), basename(absolute));
    return {
      kind: "single",
      entries: [await loadStudioFile(path, !source.write)],
    };
  }

  const directory = await realpath(source.directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const fileNames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".flow.json"))
    .map((entry) => entry.name)
    .sort();
  if (fileNames.length === 0) {
    throw new Error(`No .flow.json files found in "${directory}".`);
  }
  const files: StudioFile[] = [];
  for (const fileName of fileNames) {
    files.push(await loadStudioFile(join(directory, fileName)));
  }
  return { kind: "directory", entries: files };
}

async function readCurrentFile(entry: StudioFile) {
  try {
    if ((await realpath(dirname(entry.path))) !== dirname(entry.path)) {
      throw new Error("Flow directory changed.");
    }
    const current = await readStudioFile(entry.path);
    if (fileRevision(current.bytes) === entry.revision) return current.stat;
  } catch {
    // Missing files and replaced paths are also conflicts.
  }
  throw new StudioConflictError(
    "The flow file changed on disk. Restart Studio to load the latest version.",
  );
}

export async function saveStudioFile(
  entry: StudioFile,
  flow: LogicDocument,
): Promise<string> {
  const current = await readCurrentFile(entry);
  const bytes = Buffer.from(`${JSON.stringify(flow, null, 2)}\n`);
  const temporaryPath = join(
    dirname(entry.path),
    `.logic-flow-${randomUUID()}.tmp`,
  );
  const temporary = await open(temporaryPath, "wx", current.mode & 0o777);
  try {
    try {
      await temporary.writeFile(bytes);
      await temporary.chmod(current.mode & 0o777);
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    const latest = await readCurrentFile(entry);
    const temporaryStat = await lstat(temporaryPath);
    if (
      latest.dev !== current.dev ||
      latest.ino !== current.ino ||
      !temporaryStat.isFile()
    ) {
      throw new StudioConflictError(
        "The flow file changed on disk. Restart Studio to load the latest version.",
      );
    }
    await rename(temporaryPath, entry.path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return fileRevision(bytes);
}
