import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { basename, extname } from "./fs";

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "heic", "tif", "tiff"]);
const VIDEO = new Set(["mp4", "mov", "m4v", "webm"]);
const AUDIO = new Set(["mp3", "m4a", "wav", "aac", "flac", "ogg"]);

export type Media = "image" | "pdf" | "video" | "audio";

export function mediaKind(path: string): Media | null {
  const ext = extname(path);
  if (IMAGE.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (VIDEO.has(ext)) return "video";
  if (AUDIO.has(ext)) return "audio";
  return null;
}

export function isMarkdown(path: string): boolean {
  return ["md", "markdown", "mdx", "mdown", "mkd"].includes(extname(path));
}

/** Extensions and file names language-data does not know, mapped to a language it does. */
const ALIASES: Record<string, string> = {
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ndjson: "json",
  lock: "toml",
  env: "properties",
  conf: "nginx",
  zsh: "shell",
  bash: "shell",
  fish: "shell",
  zshrc: "shell",
  bashrc: "shell",
  profile: "shell",
  gradle: "groovy",
  kts: "kotlin",
  plist: "xml",
  csproj: "xml",
  svelte: "html",
  vue: "vue",
  astro: "html",
  mdx: "markdown",
  tf: "properties",
  hcl: "properties",
  gitignore: "shell",
  dockerignore: "shell",
  npmrc: "properties",
  editorconfig: "properties",
  prettierrc: "json",
  eslintrc: "json",
  babelrc: "json",
};

export function languageFor(path: string): LanguageDescription | null {
  const name = basename(path);
  const byName = LanguageDescription.matchFilename(languages, name);
  if (byName) return byName;
  const ext = extname(path) || name.replace(/^\./, "").toLowerCase();
  const alias = ALIASES[ext] ?? (name.startsWith(".env") ? "properties" : undefined);
  return alias ? LanguageDescription.matchLanguageName(languages, alias, true) : null;
}

export function languageByName(name: string): LanguageDescription | null {
  if (!name) return null;
  const n = name.toLowerCase();
  return (
    LanguageDescription.matchLanguageName(languages, ALIASES[n] ?? n, true) ??
    LanguageDescription.matchFilename(languages, `x.${n}`)
  );
}
