import { assertEquals } from "@std/assert";
import { issuePresentation } from "./issuePresentation.ts";

import { pack } from "./queueFixture_test_support.ts";

Deno.test("pack wording separates confirmed absence, partial availability and stale evidence", () => {
  assertEquals(
    issuePresentation(pack, "TV").summary,
    "Stuck in Sonarr · 2 episodes missing in Plex.",
  );
  assertEquals(
    issuePresentation({
      ...pack,
      catalog: { available: ["S03E01"], missing: ["S03E02"], checked: 2 },
    }, "TV").summary,
    "Episode 2 is missing from this show in Plex.",
  );
  assertEquals(
    issuePresentation({ ...pack, catalog: undefined }, "TV").summary,
    "Download finished, but it’s stuck in Sonarr.",
  );
  assertEquals(
    issuePresentation({ ...pack, service: "Radarr", catalog: undefined }, "Movies"),
    { summary: "Download finished, but it’s stuck in Radarr.", action: "See import steps" },
  );
  assertEquals(issuePresentation({ ...pack, stale: true }, "TV").action, "Check again");
  assertEquals(
    issuePresentation({
      ...pack,
      members: 0,
      catalog: undefined,
      showLookup: { status: "found", checked: 1, ratingKey: "show" },
    }, "TV").summary,
    "Download finished, but it’s stuck in Sonarr.",
  );
});
