import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { materialIconSources } from "./src/lib/historyIcons";

const iconAssetsId = "virtual:history-icon-assets";

// Tauri expects a fixed port and fails if it is taken.
export default defineConfig({
  plugins: [svelte(), {
    name: "history-icon-assets",
    resolveId(id) {
      if (id === iconAssetsId) return "\0" + id;
    },
    load(id) {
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
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: { target: "safari16", outDir: "dist", emptyOutDir: true },
});
