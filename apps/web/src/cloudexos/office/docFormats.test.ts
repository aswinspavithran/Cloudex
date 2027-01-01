// @vitest-environment happy-dom
/**
 * Real format round-trips for the Cloudex Writer engine.
 * DOCX export is verified by re-importing it with mammoth; RTF and ODT by
 * re-importing with our own parsers. Text content must survive the loop.
 */
import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import {
  docxToHtml,
  exportWriterDocument,
  htmlToMarkdown,
  htmlToDocx,
  htmlToOdt,
  htmlToPlainText,
  htmlToRtf,
  importWriterDocument,
  odtToHtml,
  rtfToHtml,
} from "./docFormats";

const DOC = `<h1>Cloudex Writer</h1><p>This <b>bold</b> and <i>italic</i> text.</p><ul><li>One</li><li>Two</li></ul><table><tr><td>r1c1</td><td>r1c2</td></tr><tr><td>r2c1</td><td>r2c2</td></tr></table><p>End of document.</p>`;

describe("writer plain text + markdown", () => {
  it("extracts plain text", () => {
    const text = htmlToPlainText(DOC);
    expect(text).toContain("Cloudex Writer");
    expect(text).toContain("End of document.");
    expect(text).toContain("r2c2");
  });

  it("converts HTML to Markdown with headings, emphasis, lists and tables", () => {
    const md = htmlToMarkdown(DOC);
    expect(md).toContain("# Cloudex Writer");
    expect(md).toContain("**bold**");
    expect(md).toContain("*italic*");
    expect(md).toContain("- One");
    expect(md).toContain("| r1c1 | r1c2 |");
    expect(md).toContain("End of document.");
  });
});

describe("RTF round-trip", () => {
  it("writes RTF with real control words and re-imports the text", () => {
    const rtf = htmlToRtf(DOC);
    expect(rtf.startsWith("{\\rtf1")).toBe(true);
    expect(rtf).toContain("Cloudex Writer");
    expect(rtf).toContain("\\fs32"); // heading size (16pt × 2 half-points)
    const html = rtfToHtml(rtf);
    expect(html).toContain("Cloudex Writer");
    expect(html).toContain("bold");
    expect(html).toContain("italic");
    expect(html).toContain("End of document.");
  });
});

describe("DOCX round-trip (our OOXML writer → mammoth)", () => {
  it("produces a DOCX mammoth can read back", async () => {
    const blob = await htmlToDocx(DOC);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // [Content_Types].xml + word/document.xml must exist in the zip.
    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file("[Content_Types].xml")).toBeTruthy();
    expect(zip.file("word/document.xml")).toBeTruthy();
    const xml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    expect(xml).toContain("Cloudex Writer");
    expect(xml).toContain("<w:tbl>");
    // Mammoth (a real DOCX reader) converts it back to HTML.
    const html = await docxToHtml(bytes);
    expect(html).toContain("Cloudex Writer");
    expect(html).toContain("bold");
    expect(html).toContain("End of document.");
  });
});

describe("ODT round-trip (our ODF writer → our ODF parser)", () => {
  it("writes a valid ODT (mimetype first, stored) and re-imports it", async () => {
    const blob = await htmlToOdt(DOC);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const zip = await JSZip.loadAsync(bytes);
    // ODF requires an uncompressed "mimetype" FIRST entry.
    const first = Object.keys(zip.files)[0];
    expect(first).toBe("mimetype");
    expect(zip.files["mimetype"].dir).toBe(false);
    const content = (await zip.file("content.xml")?.async("string")) ?? "";
    expect(content).toContain("office:document-content");
    expect(content).toContain("Cloudex Writer");
    const html = await odtToHtml(bytes);
    expect(html).toContain("Cloudex Writer");
    expect(html).toContain("bold");
    expect(html).toContain("End of document.");
  });
});

describe("export/import dispatch", () => {
  it("txt round-trips through paragraphs", async () => {
    const txtBytes = await exportWriterDocument(DOC, "txt");
    const html = await importWriterDocument(txtBytes, "txt");
    expect(html).toContain("Cloudex Writer");
    expect(html).toContain("<p>");
  });

  it("throws honestly for unsupported formats", async () => {
    await expect(exportWriterDocument(DOC, "exe")).rejects.toThrow("cannot export");
    await expect(importWriterDocument(new Uint8Array(1), "exe")).rejects.toThrow("cannot import");
  });
});
