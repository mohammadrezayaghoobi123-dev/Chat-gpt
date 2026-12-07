import { describe, expect, it } from "vitest";
import * as entrypoint from "../index.js";

describe("TenantRegistry Worker entrypoint", () => {
  it("exports the Durable Object class", () => {
    expect(typeof entrypoint.TenantRegistry).toBe("function");
  });
});
