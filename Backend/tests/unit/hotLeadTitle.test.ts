import { describe, expect, it } from "vitest";
import { hotLeadTaskTitle } from "../../src/services/brain-feed.service.js";

describe("hot lead task title", () => {
  it("own product: help the person start; client or unknown: the meeting", () => {
    expect(hotLeadTaskTitle("own_product")).toBe("Help with first search / send sign-up link");
    expect(hotLeadTaskTitle("client")).toBe("Schedule discovery meeting");
    expect(hotLeadTaskTitle(null)).toBe("Schedule discovery meeting");
  });
});
