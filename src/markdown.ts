import { Marked } from "marked";
import DOMPurify from "dompurify";
import { highlightCode, classHighlighter } from "@lezer/highlight";
import { convertFileSrc } from "@tauri-apps/api/core";
import { joinPath } from "./fs";
import { languageByName } from "./lang";

const marked = new Marked({ gfm: true, breaks: false });

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Render markdown into `target`. `dir` is the folder of the file, used to resolve
 * relative image and link paths.
 */
export async function renderMarkdown(target: HTMLElement, source: string, dir: string) {
  let body = source;
  let front = "";
  const m = FRONTMATTER.exec(source);
  if (m) {
    front = m[1];
    body = source.slice(m[0].length);
  }

  const html = DOMPurify.sanitize(await marked.parse(body), {
    ADD_ATTR: ["target"],
    FORBID_TAGS: ["style", "form", "button", "iframe", "object", "embed"],
  });
  target.innerHTML = html;

  if (front) {
    const pre = document.createElement("pre");
    pre.className = "frontmatter";
    pre.textContent = front;
    target.prepend(pre);
  }

  // GitHub-style heading ids so in-page `#anchor` links work.
  const seen = new Map<string, number>();
  for (const h of target.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const slug = (h.textContent ?? "").trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    h.id = n ? `${slug}-${n}` : slug;
  }

  for (const img of target.querySelectorAll<HTMLImageElement>("img")) {
    const src = img.getAttribute("src") ?? "";
    if (src && !EXTERNAL.test(src)) img.src = convertFileSrc(joinPath(dir, safeDecode(src)));
  }

  for (const a of target.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = a.getAttribute("href")!;
    if (href.startsWith("#")) continue;
    if (EXTERNAL.test(href)) a.dataset.external = href;
    else a.dataset.local = joinPath(dir, safeDecode(href.split("#")[0]));
  }

  await Promise.all([...target.querySelectorAll<HTMLElement>("pre > code")].map(highlightBlock));
}

async function highlightBlock(code: HTMLElement) {
  const lang = /language-([\w+#.-]+)/.exec(code.className)?.[1] ?? "";
  const desc = languageByName(lang);
  if (!desc) return;
  const support = desc.support ?? (await desc.load().catch(() => null));
  if (!support) return;
  const text = code.textContent ?? "";
  const frag = document.createDocumentFragment();
  highlightCode(
    text,
    support.language.parser.parse(text),
    classHighlighter,
    (t, cls) => {
      if (!cls) return frag.append(t);
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = t;
      frag.append(span);
    },
    () => frag.append("\n"),
  );
  code.replaceChildren(frag);
}

function safeDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}
