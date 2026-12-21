import { beforeEach, describe, expect, it, vi } from "vitest";

const getUser = vi.hoisted(() => vi.fn());
vi.mock("../../src/supabaseAdmin.js", () => ({ supabaseAdmin: { auth: { getUser } } }));

import { verifyToken } from "../../src/authMiddleware.js";

const failed = (status?: number) => ({ data: { user: null }, error: { name: "AuthError", message: "x", status } });

describe("verifyToken", () => {
  beforeEach(() => getUser.mockReset());

  it("asks again when Supabase Auth does not answer, so nobody is signed out by one lost connection", async () => {
    getUser.mockResolvedValueOnce(failed(0)).mockResolvedValueOnce({ data: { user: { id: "u" } }, error: null });
    await expect(verifyToken("t", [0, 0])).resolves.toEqual({ id: "u" });
  });

  it("answers 503, not 401, when there is still no answer", async () => {
    getUser.mockResolvedValue(failed(503));
    await expect(verifyToken("t", [0, 0])).rejects.toMatchObject({ status: 503 });
    expect(getUser).toHaveBeenCalledTimes(3);
  });

  it("answers 401 at once for a session that is not valid", async () => {
    getUser.mockResolvedValue(failed(403));
    await expect(verifyToken("t", [0, 0])).rejects.toMatchObject({ status: 401 });
    expect(getUser).toHaveBeenCalledTimes(1);
  });
});
