import { assertEquals } from "@std/assert";
import { issuePresentation } from "./issuePresentation.ts";

import { pack } from "./queueFixture_test_support.ts";

Deno.test("pack wording separates confirmed absence, partial availability and stale evidence", () => {
  assertEquals(
    issuePresentation(pack, "TV").summary,
    "S03E01, S03E02 are missing from this show in Plex.",
  );
  assertEquals(
    issuePresentation({
      ...pack,
      catalog: { available: ["S03E01"], missing: ["S03E02"], checked: 2 },
    }, "TV").summary,
    "Episode 2 is missing from this show in Plex.",
  );
  assertEquals(issuePresentation({ ...pack, stale: true }, "TV").action, "Check again");
  assertEquals(
    issuePresentation({
      ...pack,
      availability: "unverified",
      members: 0,
      catalog: undefined,
      showLookup: { status: "found", checked: 1, ratingKey: "show" },
    }, "TV").summary,
    "Episode availability in Plex is unverified.",
  );
});

Deno.test("Radarr queue status and catalog availability are separate findings", () => {
  const movie = { ...pack, service: "Radarr" as const, catalog: undefined };
  assertEquals(issuePresentation({ ...movie, availability: "missing" }, "Movies"), {
    summary: "Missing from Movies · Radarr import pending.",
    action: "See import steps",
  });
  assertEquals(issuePresentation({ ...movie, availability: "available" }, "Movies"), {
    summary: "Already in Plex · Radarr import pending.",
    action: "Review queue",
  });
  assertEquals(issuePresentation({ ...movie, availability: "unverified" }, "Movies"), {
    summary: "Movie availability in Plex is unverified.",
    action: "Review queue",
  });
});
