import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix, relative } from "node:path";
import { API, EmitOnly, formatDiagnostics } from "typescript/sync";

// UI5 imports use resource names, so wrap each emitted file in an ambient module.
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
const { diagnostics, emitSkipped, outputFiles } = program.emitToString(EmitOnly.OnlyDts);
if (diagnostics.length) throw new Error(formatDiagnostics(diagnostics, api));
if (emitSkipped) throw new Error("Declaration emit skipped");

const references = [];
for (const [file, { text }] of outputFiles) {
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
  const [declarations, trailer = ""] = text.split(/(?=^\/\/# sourceMappingURL=)/m);
  const body = declarations
    // Pad the removed modifier to preserve source map columns.
    .replace(/^(export )?declare /gm, "$1" + " ".repeat("declare ".length))
    .replace(
      /(from |import\()"(\.\.?\/[^"]+)"/g,
      (_, prefix, specifier) => `${prefix}"${posix.join(posix.dirname(name), specifier)}"`,
    );
  writeFileSync(file, `declare module "${name}" {\n${body.trimEnd()}\n}\n${trailer}`);
  references.push(`/// <reference path="./resources/${name}.d.ts" />`);
}
if (!references.length) throw new Error("No library declarations emitted");
writeFileSync("dist/index.d.ts", references.toSorted().join("\n") + "\n");
