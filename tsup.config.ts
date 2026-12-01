import { readFile } from "node:fs/promises";
import { defineConfig } from "tsup";

const patchCovertableMd5 = {
  name: "patch-covertable-md5",
  setup(build: {
    onLoad: (
      opts: { filter: RegExp },
      cb: (args: { path: string }) => Promise<{ contents: string; loader: "js" }>,
    ) => void;
  }) {
    build.onLoad({ filter: /covertable\/dist\/index\.js$/ }, async (args) => {
      const source = await readFile(args.path, "utf8");
      return {
        contents: source.replace(
          'NODE_JS=!root.JS_MD5_NO_NODE_JS&&"object"==typeof process&&process.versions&&process.versions.node',
          "NODE_JS=false",
        ),
        loader: "js",
      };
    });
  },
};

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
    "core/index": "src/core/index.ts",
    "schema/index": "src/schema/index.ts",
    "contract/index": "src/contract/index.ts",
    "mysql/index": "src/mysql/index.ts",
    "connector/index": "src/connector/index.ts",
    "qa/index": "src/qa/index.ts",
    "react/index": "src/react/index.ts",
    "mcp/index": "src/mcp/index.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: false,
  clean: true,
  splitting: true,
  treeshake: true,
  noExternal: ["covertable"],
  esbuildPlugins: [patchCovertableMd5],
  define: {
    global: "globalThis",
  },
  external: [
    "react",
    "react-dom",
    "@xyflow/react",
    "mysql2",
    "mysql2/promise",
    "lucide-react",
    "@modelcontextprotocol/sdk",
    "@modelcontextprotocol/ext-apps",
    "@radix-ui/react-dialog",
    "@radix-ui/react-popover",
    "@radix-ui/react-select",
    "@radix-ui/react-slider",
    "@radix-ui/react-slot",
    "@radix-ui/react-tabs",
    "@radix-ui/react-tooltip",
  ],
});
