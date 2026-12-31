import { describe, expect, it } from "vitest";
import { requirePrivateProjectReview } from "../project-delivery";

describe("team delivery privacy", () => {
  it.each([null, undefined, {}, { reviewDocuments: false }])(
    "blocks review and publication when the server has not confirmed private delivery (%j)",
    snapshot => {
      expect(() => requirePrivateProjectReview(snapshot)).toThrow(/私密送审.*不会.*公开/);
    },
  );

  it("only accepts explicit support for private review", () => {
    expect(() => requirePrivateProjectReview({ reviewDocuments: true })).not.toThrow();
    expect(() => requirePrivateProjectReview({ reviewDocuments: "true" as unknown as boolean })).toThrow();
  });
});
