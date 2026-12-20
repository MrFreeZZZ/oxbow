const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** The picture type of `path` by its extension, or null when the webview can't draw it. */
export function imageType(path: string): string | null {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return Object.hasOwn(IMAGE_TYPES, ext) ? IMAGE_TYPES[ext] : null;
}

const lockFile = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|go\.sum|Podfile\.lock|Package\.resolved|flake\.lock|mix\.lock|pubspec\.lock)$/;
const generated = /\.(?:min\.(?:js|css)|(?:js|css)\.map|snap)$/;

export function generatedKind(path: string) {
  if (lockFile.test(path)) return "lock";
  if (generated.test(path)) return "generated";
}

export function isGenerated(path: string): boolean {
  return !!generatedKind(path);
}

/** Match the last suffix of the current name. A leading dot alone is not a suffix. */
export function fileExtension(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/") + 1 && dot < path.length - 1 ? path.slice(dot).toLowerCase() : "";
}

// Deliberately name-based. Never inspect a blob just to populate the menu.
const codeExtensions = new Set((
  "c h cc hh cpp hpp cxx hxx cs fs fsx vb m mm swift rs go java kt kts scala groovy dart zig asm " +
  "js jsx mjs cjs ts tsx mts cts svelte vue astro html htm css scss sass less php rb py pyi lua r pl " +
  "sh bash zsh fish ps1 sql graphql gql tf ex exs erl hs clj elm sol"
).split(" ").map(ext => "." + ext));

export function isSourceCode(path: string, extension: string): boolean {
  return codeExtensions.has(extension) || /(^|\/)(Makefile|Dockerfile|Rakefile)$/.test(path);
}
