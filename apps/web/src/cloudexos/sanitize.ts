/**
 * HTML and SVG sanitisation for imported content.
 *
 * Everything that enters the desktop from a file (HTML documents, DOCX/ODT
 * converted to HTML, SVG images) passes through here first: tags and
 * attributes outside an allowlist are dropped, scripts never survive, and
 * URLs may only be data: images or safe relative/http(s) links.
 */

const HTML_TAGS = new Set([
  "p", "br", "hr", "div", "span", "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "sub", "sup", "code", "pre", "blockquote",
  "ul", "ol", "li", "table", "thead", "tbody", "tr", "td", "th", "caption",
  "img", "a", "figure", "figcaption", "section", "article", "header", "footer",
]);

const HTML_ATTRS = new Set([
  "href", "src", "alt", "title", "colspan", "rowspan", "width", "height",
  "align", "valign", "dir", "lang", "start", "type", "id", "class",
]);

/** Inline style properties that survive sanitisation. */
const STYLE_PROPS = new Set([
  "font-family", "font-size", "font-weight", "font-style", "text-decoration",
  "color", "background-color", "text-align", "margin-left", "margin-right",
  "padding-left", "padding-right", "width", "max-width", "height", "border-collapse",
]);

const SVG_TAGS = new Set([
  "svg", "g", "defs", "title", "desc", "path", "rect", "circle", "ellipse",
  "line", "polyline", "polygon", "text", "tspan", "linearGradient",
  "radialGradient", "stop", "clipPath", "mask", "pattern", "use", "image", "symbol",
]);

const SVG_ATTRS = new Set([
  "xmlns", "viewBox", "width", "height", "x", "y", "cx", "cy", "r", "rx", "ry",
  "d", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity",
  "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "opacity",
  "transform", "points", "x1", "x2", "y1", "y2", "xlink:href", "href",
  "gradientUnits", "offset", "stop-color", "stop-opacity", "preserveAspectRatio",
  "text-anchor", "dominant-baseline", "font-family", "font-size", "font-weight",
  "fill-rule", "clip-rule", "id", "class", "mask", "clip-path", "patternUnits",
]);

function safeUrl(raw: string): string | null {
  const url = raw.trim();
  if (/^data:image\//i.test(url)) return url;
  if (/^(https?:|mailto:|tel:|#|\/)/i.test(url)) return url;
  return null;
}

function sanitizeStyle(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const keep: string[] = [];
  for (const decl of raw.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!STYLE_PROPS.has(prop) || !value) continue;
    // No url(...) in any surviving style (blocks exfil/beacon tricks).
    if (/url\s*\(/i.test(value)) continue;
    keep.push(`${prop}: ${value}`);
  }
  return keep.length ? keep.join("; ") : undefined;
}

function walk(
  node: Element,
  opts: { tags: Set<string>; attrs: Set<string>; svg: boolean },
): boolean {
  // Remove this element entirely (with children) when not allowed or unsafe.
  const tag = node.tagName.toLowerCase();
  const kill = () => {
    node.remove();
    return false;
  };
  if (!opts.tags.has(tag)) return kill();
  if (tag === "script" || tag === "iframe" || tag === "object" || tag === "embed" || tag === "link" || tag === "meta" || tag === "foreignObject") {
    return kill();
  }
  for (const attr of [...node.attributes]) {
    const name = attr.name.toLowerCase();
    const isEvent = name.startsWith("on");
    if (isEvent || !opts.attrs.has(name)) {
      node.removeAttribute(attr.name);
      continue;
    }
    if (name === "href" || name === "src" || name === "xlink:href") {
      const safe = safeUrl(attr.value);
      if (safe === null) node.removeAttribute(attr.name);
      else if (safe !== attr.value) node.setAttribute(attr.name, safe);
    }
    if (name === "style") {
      const clean = sanitizeStyle(attr.value);
      if (clean) node.setAttribute("style", clean);
      else node.removeAttribute("style");
    }
    if (name === "class") {
      // Classes are ours only; imported junk classes get prefixed away.
      node.removeAttribute("class");
    }
  }
  if (tag === "img" && !node.getAttribute("src")) kill();
  for (const child of [...node.children]) {
    walk(child, opts);
  }
  return true;
}

/** Sanitise an HTML fragment/document into editor-safe HTML. */
export function sanitizeHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const child of [...doc.body.children]) {
    walk(child, { tags: HTML_TAGS, attrs: HTML_ATTRS, svg: false });
  }
  return doc.body.innerHTML;
}

/** Sanitise an SVG document (Photos rendering). Returns clean SVG markup. */
export function sanitizeSvg(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (root.tagName.toLowerCase() !== "svg") return "";
  walk(root, { tags: SVG_TAGS, attrs: SVG_ATTRS, svg: true });
  return new XMLSerializer().serializeToString(root);
}
