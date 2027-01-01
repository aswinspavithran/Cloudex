/**
 * The file-format registry drives double-click association and Open-with.
 */
import { describe, expect, it } from "vitest";
import {
  APP_IDS,
  appsForName,
  defaultAppForName,
  formatForExtension,
  mimeForName,
} from "./fileFormats";

describe("file format registry", () => {
  it("maps every promised format to its application", () => {
    expect(defaultAppForName("Report.docx")).toBe("writer");
    expect(defaultAppForName("Budget.xlsx")).toBe("sheets");
    expect(defaultAppForName("Deck.pptx")).toBe("slides");
    expect(defaultAppForName("Manual.pdf")).toBe("pdfreader");
    expect(defaultAppForName("Photo.png")).toBe("photos");
    expect(defaultAppForName("Clip.mp4")).toBe("video");
    expect(defaultAppForName("Song.mp3")).toBe("music");
    expect(defaultAppForName("Backup.zip")).toBe("archive");
    expect(defaultAppForName("todo.txt")).toBe("notepad");
    expect(defaultAppForName("app.js")).toBe("codeeditor");
    expect(defaultAppForName("note.md")).toBe("writer");
  });

  it("lists Open-with handlers for text files", () => {
    const handlers = appsForName("x.txt");
    expect(handlers).toContain("writer");
    expect(handlers).toContain("notepad");
    expect(handlers).toContain("codeeditor");
  });

  it("knows MIME types", () => {
    expect(mimeForName("a.docx")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(mimeForName("a.png")).toBe("image/png");
    expect(mimeForName("unknown.xyz")).toBe("application/octet-stream");
  });

  it("marks formats honestly (.ppt is not supported)", () => {
    const ppt = formatForExtension("ppt");
    expect(ppt?.import).toBe(false);
    expect(ppt?.export).toBe(false);
    expect(ppt?.limitations).toBeTruthy();
  });

  it("exposes the app id list the session validates against", () => {
    expect(APP_IDS).toContain("writer");
    expect(APP_IDS.length).toBeGreaterThan(20);
  });
});
