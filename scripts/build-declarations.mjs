import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix, relative } from "node:path";
import { API, EmitOnly, formatDiagnostics } from "typescript/sync";

// Run from packages/lib. UI5 consumers import ambient modules by resource name.
using api = new API();
const config = api.parseConfigFile("tsconfig.json");
if (config.errors.length) throw new Error(formatDiagnostics(config.errors, api));

const program = api.createProgram(config.fileNames, {
  ...config.options,
  composite: false,
  rootDir: "src",
  outDir: "dist/resources/ui5/model/signal",
  noEmitOnError: true,
});
const result = program.emitToString(EmitOnly.OnlyDts);
if (result.emitSkipped || result.diagnostics.length) {
  throw new Error(formatDiagnostics(result.diagnostics, api) || "Declaration emit skipped");
}

const references = [];
for (const [file, { text }] of result.outputFiles) {
  mkdirSync(dirname(file), { recursive: true });
  if (file.endsWith(".d.ts.map")) {
    // Account for the opening declare module line.
    const map = JSON.parse(text);
    map.mappings = ";" + map.mappings;
    writeFileSync(file, JSON.stringify(map));
    continue;
  }

  const name = relative("dist/resources", file)
    .replaceAll("\\", "/")
    .replace(/\.d\.ts$/, "");
  // Keep declaration positions stable for source maps when removing "declare".
  // Ambient modules also require fully qualified imports.
  const [declarations, trailer = ""] = text.split(/(?=^\/\/# sourceMappingURL=)/m);
  const body = declarations
    .replace(/^(export )?declare /gm, "$1        ")
    .replace(
      /(from |import\()"(\.\.?\/[^"]+)"/g,
      (_, prefix, specifier) => `${prefix}"${posix.join(posix.dirname(name), specifier)}"`,
    );
  writeFileSync(file, `declare module "${name}" {\n${body.trimEnd()}\n}\n${trailer}`);
  references.push(`/// <reference path="./resources/${name}.d.ts" />`);
}
if (!references.length) throw new Error("No library declarations emitted");
writeFileSync("dist/index.d.ts", references.toSorted().join("\n") + "\n");
