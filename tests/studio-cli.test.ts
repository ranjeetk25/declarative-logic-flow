import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "../src/cli";
import { createLogicDocument, defineFactCatalog } from "../src/core";
import { loadStudioFiles } from "../src/studio/files";
import { startStudioServer } from "../src/studio/server";

const catalog = defineFactCatalog({ version: "1", sources: {}, facts: {} });

function makeFlow(id: string) {
  return createLogicDocument({
    id,
    name: id,
    factCatalogVersion: catalog.version,
    logic: {
      initialState: "done",
      variables: { db: [], req: [] },
      states: { done: { kind: "terminal", exitPort: "DONE" } },
    },
  });
}

test("Studio accepts exactly one flow source and documents opt-in writes", async () => {
  const output: string[] = [];
  const io = {
    stdout: (value: string) => output.push(value),
    stderr: (value: string) => output.push(value),
  };
  expect(await runCli(["studio", "--help"], io)).toBe(0);
  expect(output.join("\n")).toContain("--write");
  expect(
    await runCli(["studio", "a.json", "--dir", ".", "--catalog", "b.json"], io),
  ).toBe(1);
  expect(output.join("\n")).toContain("Usage: logic-flow studio");
});

test("Studio workspace lists flow files and saves only with the current revision and opt-in writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "logic-flow-studio-"));
  const flow = makeFlow("alpha");
  const alphaPath = join(dir, "a.flow.json");
  const assets = pathToFileURL(`${dir}/`);
  try {
    await Promise.all([
      writeFile(alphaPath, JSON.stringify(flow)),
      writeFile(join(dir, "b.flow.json"), JSON.stringify(makeFlow("beta"))),
      writeFile(join(dir, "catalog.json"), JSON.stringify(catalog)),
      writeFile(join(dir, "studio.js"), ""),
      writeFile(join(dir, "studio.css"), ""),
    ]);
    await symlink(alphaPath, join(dir, "link.flow.json"));
    const single = await loadStudioFiles({
      file: join(dir, "link.flow.json"),
      write: false,
    });
    const singleServer = await startStudioServer({
      files: single,
      catalog,
      assets,
      port: 0,
      write: false,
    });
    try {
      expect(
        await (await fetch(`${singleServer.url}/document.json`)).json(),
      ).toEqual({ flow, catalog, writable: false });
    } finally {
      await singleServer.close();
    }
    await expect(
      loadStudioFiles({ file: join(dir, "link.flow.json"), write: true }),
    ).rejects.toThrow("Could not load flow");

    const files = await loadStudioFiles({ directory: dir });
    const readOnly = await startStudioServer({
      files,
      catalog,
      assets,
      port: 0,
      write: false,
    });
    try {
      const workspace = await (
        await fetch(`${readOnly.url}/document.json`)
      ).json();
      expect(workspace.catalog).toEqual(catalog);
      expect(
        workspace.entries.map((entry: { fileName: string }) => entry.fileName),
      ).toEqual(["a.flow.json", "b.flow.json"]);
      expect(workspace.entries[0].revision).toBeUndefined();
      expect(
        (await fetch(`${readOnly.url}/flows/0`, { method: "PUT" })).status,
      ).toBe(405);
    } finally {
      await readOnly.close();
    }

    const writable = await startStudioServer({
      files,
      catalog,
      assets,
      port: 0,
      write: true,
    });
    try {
      const workspace = await (
        await fetch(`${writable.url}/document.json`)
      ).json();
      const revision = workspace.entries[0].revision;
      const update = { ...flow, name: "Edited" };
      const put = (
        id: string,
        payload: unknown,
        origin = writable.url,
        match = revision,
      ) =>
        fetch(`${writable.url}/flows/${id}`, {
          method: "PUT",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            "If-Match": `"${match}"`,
          },
          body: JSON.stringify(payload),
        });
      expect((await put("0", update, "http://example.test")).status).toBe(403);
      expect((await put("2", update)).status).toBe(404);
      expect((await put("0", { ...update, id: "renamed" })).status).toBe(400);
      expect(
        (
          await put("0", {
            ...update,
            contract: { ...update.contract, logicHash: "invalid" },
          })
        ).status,
      ).toBe(400);
      expect((await put("0", update)).status).toBe(200);
      expect(JSON.parse(await readFile(alphaPath, "utf8"))).toEqual(update);
      expect((await put("0", update)).status).toBe(409);
      const current = await (
        await fetch(`${writable.url}/document.json`)
      ).json();
      expect(current.entries[0].flow).toEqual(update);
      expect(current.entries[1].flow).toEqual(makeFlow("beta"));
      await writeFile(
        alphaPath,
        JSON.stringify({ ...flow, name: "External edit" }),
      );
      expect(
        (await put("0", update, writable.url, current.entries[0].revision))
          .status,
      ).toBe(409);
      expect(JSON.parse(await readFile(alphaPath, "utf8")).name).toBe(
        "External edit",
      );
      const otherPath = join(dir, "other.json");
      const saved = `${JSON.stringify(update, null, 2)}\n`;
      await writeFile(otherPath, saved);
      await rm(alphaPath);
      await symlink(otherPath, alphaPath);
      expect(
        (
          await put(
            "0",
            { ...update, name: "Another edit" },
            writable.url,
            current.entries[0].revision,
          )
        ).status,
      ).toBe(409);
      expect(await readFile(otherPath, "utf8")).toBe(saved);
    } finally {
      await writable.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
