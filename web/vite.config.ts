import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const LAZY_FEATURE_CHUNK_PREFIXES = ["markdown-vendor-", "streamdown-vendor-", "syntax-highlight-", "katex-"];
const KATEX_CSS_ID_RE = /\/katex\/dist\/katex(?:\.min)?\.css$/i;
const LEGACY_KATEX_FONT_TRAILING_RE =
  /,\s*url\(\s*['"]?[^)'"]+\.(?:woff|ttf)(?:[?#][^)'"]*)?['"]?\s*\)\s*(?:format\(\s*['"]?(?:woff|truetype)['"]?\s*\))?/gi;
const LEGACY_KATEX_FONT_LEADING_RE =
  /url\(\s*['"]?[^)'"]+\.(?:woff|ttf)(?:[?#][^)'"]*)?['"]?\s*\)\s*(?:format\(\s*['"]?(?:woff|truetype)['"]?\s*\))?\s*,\s*/gi;

export function entryLazyFeatureImports(imports: string[]): string[] {
  return imports.filter((fileName) =>
    LAZY_FEATURE_CHUNK_PREFIXES.some((prefix) => path.basename(fileName).startsWith(prefix)),
  );
}

/**
 * Strip legacy `.woff` and `.ttf` `url(...) format(...)` fallbacks from KaTeX CSS while keeping
 * every modern `.woff2` font face intact (saves ~40 redundant font files in `web/dist/assets`).
 */
export function stripLegacyKatexFontSources(css: string): string {
  return css
    .replace(LEGACY_KATEX_FONT_TRAILING_RE, "")
    .replace(LEGACY_KATEX_FONT_LEADING_RE, "");
}

export function stripKatexLegacyFonts(): Plugin {
  return {
    name: "strip-katex-legacy-fonts",
    enforce: "pre",
    transform(code, id) {
      const cleanId = id.split("?", 1)[0].replaceAll("\\", "/");
      const isKatexCss = KATEX_CSS_ID_RE.test(cleanId);
      const embedsKatexFonts =
        !isKatexCss && cleanId.endsWith(".css") && code.includes("KaTeX_") && /\.(?:woff|ttf)(?:[?#]|['")])/i.test(code);
      if (!isKatexCss && !embedsKatexFonts) return null;
      const next = stripLegacyKatexFontSources(code);
      return next === code ? null : { code: next, map: null };
    },
  };
}

function guardWebuiEntryChunk(): Plugin {
  return {
    name: "guard-entry-chunk",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk" || !output.isEntry) continue;
        const unexpected = entryLazyFeatureImports(output.imports);
        if (unexpected.length > 0) {
          throw new Error(
            `WebUI entry chunk statically imports lazy features: ${unexpected.join(", ")}`,
          );
        }
      }
    },
  };
}

export function syncWorkerAssetsToManifest(outputDir: string): string[] {
  const assetsDir = path.resolve(outputDir, "assets");
  const manifestPath = path.resolve(outputDir, "asset-manifest.json");
  if (!existsSync(assetsDir) || !existsSync(manifestPath)) return [];
  const workerFiles = readdirSync(assetsDir)
    .filter((name) => /\.worker-[^/]+\.js$/i.test(name))
    .map((name) => `assets/${name}`);
  if (workerFiles.length === 0) return [];
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, { file?: string }>;
    const known = new Set(Object.values(manifest).map((entry) => entry?.file).filter(Boolean));
    let changed = false;
    for (const rel of workerFiles) {
      if (!known.has(rel)) {
        manifest[`_worker_${path.basename(rel)}`] = { file: rel };
        changed = true;
      }
    }
    if (changed) {
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  } catch {
    // Non-JSON manifest in custom builds: leave untouched.
  }
  return workerFiles;
}

export function syncWebuiWorkerManifest(): Plugin {
  return {
    name: "sync-webui-worker-manifest",
    apply: "build",
    writeBundle(options) {
      const outputDir = options.dir ?? (options.file ? path.dirname(options.file) : undefined);
      if (!outputDir) {
        throw new Error("WebUI build requires a Rollup output directory");
      }
      syncWorkerAssetsToManifest(outputDir);
    },
  };
}

export function webuiManualChunk(rawId: string): string | undefined {
  const id = rawId.replaceAll("\\", "/");
  const locale = /\/webui\/locales\/([^/]+)\.json$/.exec(id)?.[1]
    ?? /\/src\/i18n\/locales\/([^/]+)\/common\.json$/.exec(id)?.[1];
  if (locale) return `locale-${locale}`;
  // Clipboard actions are shared with lazy Markdown and must not pull it into the shell.
  if (id.endsWith("/src/lib/clipboard.ts")) return "clipboard";
  if (id.endsWith("/src/lib/markdown-math.ts")
    || id.includes("node_modules/rehype-katex/")
    // The micromark barrel also exports an HTML renderer that imports KaTeX.
    || (id.includes("node_modules/micromark-extension-math/") && id.endsWith("/html.js"))) {
    return "markdown-math";
  }
  if (
    id.includes("node_modules/react/")
    || id.includes("node_modules/react-dom/")
    || id.includes("node_modules/scheduler/")
    || id.includes("node_modules/clsx/")
    || id.includes("vite/preload-helper")
  ) {
    return "react-vendor";
  }
  if (id.includes("node_modules/lucide-react/")) {
    return "icons-vendor";
  }
  if (
    id.includes("node_modules/@radix-ui/")
    || id.includes("node_modules/tailwind-merge/")
    || id.includes("node_modules/class-variance-authority/")
  ) {
    return "ui-vendor";
  }
  if (
    id.includes("node_modules/i18next/")
    || id.includes("node_modules/react-i18next/")
  ) {
    return "i18n-vendor";
  }
  if (id.includes("node_modules/refractor/lang/")) {
    return;
  }
  // Streamdown lazy-loads diagrams and highlighted code. Keep those modules
  // outside the core markdown chunk so ordinary replies do not download them.
  if (id.includes("node_modules/streamdown/dist/mermaid-")) return "markdown-diagrams";
  if (id.includes("node_modules/streamdown/dist/highlighted-body-")) return "markdown-code";
  // Refractor reaches this HAST helper through hastscript. Keeping it with
  // Refractor prevents syntax-highlight <-> markdown-vendor circular chunks.
  if (
    id.includes("node_modules/react-syntax-highlighter")
    || id.includes("node_modules/refractor/core")
    || id.includes("node_modules/hast-util-parse-selector")
  ) {
    return "syntax-highlight";
  }
  if (
    id.includes("node_modules/streamdown")
    || id.includes("node_modules/remend")
  ) {
    return "streamdown-vendor";
  }
  if (
    id.includes("node_modules/remark-")
    || id.includes("node_modules/rehype-")
    || id.includes("node_modules/unified")
    || id.includes("node_modules/mdast-")
    || id.includes("node_modules/hast-")
    || id.includes("node_modules/micromark")
    || id.includes("node_modules/unist-")
  ) {
    return "markdown-vendor";
  }
  if (id.includes("node_modules/katex")) {
    return "katex";
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // `npm run dev` talks to a Muse Bot server running on this machine (the Hermes gateway).
  const target = env.MUSE_BOT_API_URL ?? "http://127.0.0.1:8766";
  const hmrPath = "/__vite_hmr";

  return {
    plugins: [react(), stripKatexLegacyFonts(), guardWebuiEntryChunk(), syncWebuiWorkerManifest()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
      dedupe: ["react", "react-dom", "lucide-react", "react-i18next", "qrcode"],
    },
    optimizeDeps: {
      // Pre-bundle Dialog up front, including lazy settings/sheets. Excluding
      // it splits its layer/focus state from optimized Popover and DropdownMenu,
      // so nested overlays can dismiss the wrong layer in development.
      include: ["@radix-ui/react-dialog"],
    },
    build: {
      // The Muse Bot server serves this folder (companion/server.py, COMPANION_WEB_DIST).
      outDir: path.resolve(__dirname, "dist"),
      emptyOutDir: true,
      manifest: "asset-manifest.json",
      sourcemap: false,
      rollupOptions: {
        input: {
          companion: path.resolve(__dirname, "companion.html"),
        },
        output: {
          manualChunks: webuiManualChunk,
        },
      },
    },
    server: {
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      fs: {
        allow: [path.resolve(__dirname)],
      },
      // Keep Vite's HMR socket on a dedicated path. Nanobot's app WebSocket is
      // opened directly from the browser to the gateway, so the dev server
      // should never proxy WebSocket upgrades.
      hmr: {
        host: "127.0.0.1",
        path: hmrPath,
      },
      proxy: {
        "/webui": { target, changeOrigin: true },
        "/api": { target, changeOrigin: true },
        "/auth": { target, changeOrigin: true },
        "/hooks": { target, changeOrigin: true },
      },
    },
    test: {
      environment: "happy-dom",
      globals: true,
      setupFiles: ["./src/tests/setup.ts"],
      include: ["src/**/*.{test,spec}.{ts,tsx}"],
      coverage: {
        provider: "v8",
        include: ["src/**/*.{ts,tsx}"],
        exclude: ["src/tests/**", "src/dev/**", "src/**/*.d.ts"],
        reporter: ["text", "json-summary"],
        thresholds: {
          statements: 85,
          branches: 80,
          functions: 80,
          lines: 85,
        },
      },
    },
  };
});
