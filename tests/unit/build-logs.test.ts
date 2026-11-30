import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lineNumber, normalizeLine, readLog } from "../../src/collectors/build-logs.js";
import { readProjectFile } from "../../src/collectors/project-files.js";
import { UsageError } from "../../src/errors.js";
import { runAnalyze } from "../../src/pipeline.js";
import { EMPTY_ENV, NO_PROJECT } from "../helpers/fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "rnbd-logs-"));
const write = (name: string, data: string | Buffer) => {
  const p = join(dir, name);
  writeFileSync(p, data);
  return p;
};

describe("normalizeLine", () => {
  it("strips ANSI codes, CI timestamps, and carriage-return overwrites", () => {
    expect(normalizeLine("\u001b[31mBUILD FAILED\u001b[0m")).toBe("BUILD FAILED");
    expect(normalizeLine("2026-10-12T09:14:02.1234567Z > Task :app:x")).toBe("> Task :app:x");
    expect(normalizeLine("progress 10%\rprogress 100%")).toBe("progress 100%");
    expect(normalizeLine("line\r")).toBe("line");
  });
});

describe("readLog", () => {
  it("reads UTF-16LE logs written by PowerShell redirection", () => {
    const text = "﻿line one\r\nSDK location not found. Define a valid SDK location\r\n";
    const p = write("ps.log", Buffer.from(text, "utf16le"));
    const doc = readLog(p);
    expect(doc.encoding).toBe("utf-16le");
    expect(doc.lines).toEqual(["line one", "SDK location not found. Define a valid SDK location"]);
  });

  it("rejects binary files and missing files with usage errors", () => {
    const p = write("bin.log", Buffer.from([0, 1, 2, 3, 0, 0, 5, 6, 0, 0, 1, 2]));
    expect(() => readLog(p)).toThrow(UsageError);
    expect(() => readLog(join(dir, "nope.log"))).toThrow(/not found/);
    expect(() => readLog(dir)).toThrow(UsageError);
  });

  it("handles empty logs", () => {
    const report = runAnalyze([write("empty.log", "")], { cwd: NO_PROJECT, env: EMPTY_ENV });
    expect(report.findings.map((f) => f.ruleId)).toEqual(["common.no-failure-detected"]);
  });

  it("keeps original line numbers when the middle of a huge log is omitted", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 200_000; i++) lines.push(`> Task :app:task${i} UP-TO-DATE`);
    lines.push(
      "FAILURE: Build failed with an exception.",
      "",
      "* What went wrong:",
      "SDK location not found. Define a valid SDK location with an ANDROID_HOME environment variable.",
      "",
      "* Try:",
    );
    const p = write("huge.log", `${lines.join("\n")}\n`);
    const doc = readLog(p, { maxBytes: 256 * 1024 });
    expect(doc.truncated).toBe(true);
    expect(doc.totalLines).toBe(lines.length);
    const idx = doc.lines.findIndex((l) => l.startsWith("SDK location not found"));
    expect(lineNumber(doc, idx)).toBe(200_004);
    expect(doc.lines[0]).toBe("> Task :app:task1 UP-TO-DATE");
    expect(lineNumber(doc, doc.gapIndex - 1)).toBe(doc.gapIndex);

    const report = runAnalyze([p], { cwd: NO_PROJECT, env: EMPTY_ENV, maxLogBytes: 256 * 1024 });
    const f = report.findings.find((x) => x.ruleId === "android.sdk-location-not-found");
    expect(f?.evidence[0]?.line).toBe(200_004);
    expect(report.inputs[0]?.truncated).toBe(true);
  });

  it("keeps line numbers correct for truncated UTF-16 logs", () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i + 1}`);
    const p = write(
      "huge16.log",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join("\n") + "\n", "utf16le")]),
    );
    const doc = readLog(p, { maxBytes: 64 * 1024 });
    expect(doc.truncated).toBe(true);
    for (const i of [0, doc.gapIndex - 1, doc.gapIndex, doc.lines.length - 1]) {
      expect(doc.lines[i]).toBe(`line ${lineNumber(doc, i)}`);
    }
  });

  it("keeps line numbers correct for truncated UTF-8 logs", () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => `ligne ${i + 1} — é`);
    const p = write("huge8.log", lines.join("\n") + "\n");
    const doc = readLog(p, { maxBytes: 100 * 1024 });
    for (const i of [0, doc.gapIndex - 1, doc.gapIndex, doc.lines.length - 1]) {
      expect(doc.lines[i]).toBe(`ligne ${lineNumber(doc, i)} — é`);
    }
    expect(doc.totalLines).toBe(50_000);
  });

  it("keeps original line numbers in evidence that points at a single line after the gap", () => {
    const filler = Array.from(
      { length: 100_000 },
      (_, i) => `10-25 10:00:00.000     1     1 I Filler: line ${i}`,
    );
    const crash = [
      "10-25 10:00:01.000  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main",
      "10-25 10:00:01.000  4321  4321 E AndroidRuntime: Process: com.example.app, PID: 4321",
      "10-25 10:00:01.000  4321  4321 E AndroidRuntime: java.lang.RuntimeException: boom",
      "10-25 10:00:01.000  4321  4321 E AndroidRuntime: Caused by: java.lang.NoSuchMethodException: com.example.Foo.<init> []",
      "10-25 10:00:01.000  4321  4321 E AndroidRuntime: \tat a.b.c(r8-map-id-abc123:12)",
    ];
    const p = write("huge-r8.log", `${[...filler, ...crash].join("\n")}\n`);
    const report = runAnalyze([p], { cwd: NO_PROJECT, env: EMPTY_ENV, maxLogBytes: 256 * 1024 });
    const f = report.findings.find((x) => x.ruleId === "android.r8-removed-constructor")!;
    expect(report.inputs[0]?.truncated).toBe(true);
    expect(f.evidence.find((e) => e.detail?.startsWith("Stack frame"))?.line).toBe(100_005);
  });
});

describe("readProjectFile", () => {
  it("doesn't read a file through a symbolic link", () => {
    const project = mkdtempSync(join(tmpdir(), "rnbd-link-"));
    writeFileSync(join(project, "real.json"), "{}");
    try {
      symlinkSync(join(project, "real.json"), join(project, "app.json"));
    } catch {
      return; // creating symlinks needs extra rights on Windows
    }
    expect(readProjectFile(project, "real.json").ok).toBe(true);
    expect(readProjectFile(project, "app.json")).toMatchObject({ ok: false, reason: "symlink" });
  });

  it("rejects random binary data that decodes to replacement characters", () => {
    let seed = 1;
    const bytes = Buffer.alloc(100_000);
    for (let i = 0; i < bytes.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      bytes[i] = seed & 0xff;
    }
    expect(() => readLog(write("random.bin", bytes))).toThrow(/binary content/);
    // A Latin-1 log with a few accented letters is still text.
    const latin1 = Buffer.from("Gradle: Fehler in Datei Über.kt\nBUILD FAILED in 3s\n", "latin1");
    expect(readLog(write("latin1.log", latin1)).lines[1]).toBe("BUILD FAILED in 3s");
  });

  it("analyzes a log with a 5 MB line in linear time", () => {
    const p = write(
      "long-line.log",
      `${"a".repeat(5_000_000)}\n${" ".repeat(1_000_000)}x\nSDK location not found. Define a valid SDK location.\n`,
    );
    const start = performance.now();
    const report = runAnalyze([p], { cwd: NO_PROJECT, env: EMPTY_ENV });
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(report.findings.map((f) => f.ruleId)).toContain("android.sdk-location-not-found");
    expect(
      report.findings.find((f) => f.ruleId === "android.sdk-location-not-found")?.evidence[0]?.line,
    ).toBe(3);
  });
});
