import { defineConfig, loadEnv, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { diffWasmForBuild } from "./src/lib/diffSyntaxEngine.ts";
import { materialIconSources, materialThemeForBuild } from "./src/lib/historyIcons.ts";

const iconAssetsId = "virtual:history-icon-assets";

function omitShikiGlsl(): Plugin {
  return {
    name: "omit-shiki-glsl",
    load(id) {
      if (!id.split("?", 1)[0].endsWith("/@shikijs/langs/dist/glsl.mjs")) return;
      // Shiki requires the embedded scope when loading C++, even without shader rules.
      return 'export default [{ name: "glsl", scopeName: "source.glsl", patterns: [] }];';
    },
  };
}

// Tauri expects a fixed port and fails if it is taken.
export default defineConfig(({ mode }) => ({
  // Tauri provides the target platform for cross builds. Vite builds on its own use the host.
  define: {
    "import.meta.env.VITE_DIFF_WASM": JSON.stringify(diffWasmForBuild(
      process.env.TAURI_ENV_PLATFORM ?? process.platform,
      loadEnv(mode, process.cwd(), "VITE_DIFF_WASM").VITE_DIFF_WASM,
    )),
  },
  plugins: [svelte(), omitShikiGlsl(), {
    name: "history-icon-assets",
    resolveId(id) {
      if (id === iconAssetsId) return "\0" + id;
    },
    load(id) {
      if (id.split("?", 1)[0].endsWith("/material-icon-theme/dist/material-icons.json")) {
        return JSON.stringify(materialThemeForBuild());
      }
      if (id !== "\0" + iconAssetsId) return;
      const sources = materialIconSources();
      const imports = sources.map((source, i) =>
        `import icon${i} from ${JSON.stringify(`material-icon-theme/icons/${source}?url&no-inline`)};`,
      );
      const assets = sources.map((source, i) => `${JSON.stringify(source)}: icon${i}`);
      return `${imports.join("\n")}\nexport default {${assets.join(",")}};`;
    },
  }],
  clearScreen: false,
  optimizeDeps: { exclude: ["@shikijs/langs"] },
  worker: { format: "es", plugins: () => [omitShikiGlsl()] },
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: { target: "safari16", outDir: "dist", emptyOutDir: true },
}));
