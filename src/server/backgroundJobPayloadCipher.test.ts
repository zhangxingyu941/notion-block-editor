import { describe, expect, it } from "vitest";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";

const secret = "background-job-test-secret-at-least-32-bytes";
const context = { jobId: "job-1", type: "workspace-invite.delivery" };

describe("BackgroundJobPayloadCipher", () => {
  it("round trips a token without serializing the plaintext", () => {
    const cipher = new BackgroundJobPayloadCipher(secret);
    const encrypted = cipher.encrypt("raw-invite-token", context);

    expect(JSON.stringify(encrypted)).not.toContain("raw-invite-token");
    expect(cipher.decrypt(encrypted, context)).toBe("raw-invite-token");
  });

  it("rejects tampering and context substitution without leaking plaintext", () => {
    const cipher = new BackgroundJobPayloadCipher(secret);
    const encrypted = cipher.encrypt("raw-invite-token", context);
    const replacement = encrypted.tag.endsWith("A") ? "B" : "A";

    expect(() => cipher.decrypt(
      { ...encrypted, tag: encrypted.tag.slice(0, -1) + replacement },
      context,
    )).toThrow("invalid_background_job_payload");
    expect(() => cipher.decrypt(encrypted, { ...context, jobId: "job-2" }))
      .toThrow("invalid_background_job_payload");
  });

  it("requires a secret of at least 32 UTF-8 bytes", () => {
    expect(() => new BackgroundJobPayloadCipher("short"))
      .toThrow("Background job payload secret");
  });
});
