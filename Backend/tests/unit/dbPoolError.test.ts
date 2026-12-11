import { describe, expect, it, vi } from "vitest";
import { pool } from "../../src/db.js";

describe("pool idle-connection errors", () => {
  it("logs a warning instead of crashing the process", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const err = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    // emit() throws on an 'error' event with no listener — that is the crash being fixed.
    expect(() => pool.emit("error", err)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("57P01"));
    warn.mockRestore();
  });
});
