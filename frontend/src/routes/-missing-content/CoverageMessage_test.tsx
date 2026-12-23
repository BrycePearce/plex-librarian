import { assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import type { Coverage } from "../../../../shared/missingIncidents.ts";
import { CoverageMessage } from "./CoverageMessage.tsx";

Deno.test("series check shows the diagnostic and drops it on successful retry", () => {
  const coverage: Coverage = {
    instanceId: 3,
    label: "Home TV",
    kind: "catalog",
    libraryKey: "2",
    complete: false,
    checked: null,
    reason: "Plain text fallback",
    seriesDiagnostic: {
      subject: "Batman · S03E01",
      message: "Plex did not provide a valid TVDB episode ID.",
      identifiers: "Sonarr Series ID: 7 · TVDB Series ID: 70 · Plex ID: 101",
      retained: true,
    },
  };
  const render = () =>
    renderToStaticMarkup(<CoverageMessage coverage={coverage} library="Series" />);
  const warning = render();
  assertStringIncludes(warning, "Series library check incomplete");
  assertStringIncludes(warning, "<strong>Batman · S03E01</strong>");
  assertStringIncludes(warning, "<p>Plex did not provide a valid TVDB episode ID.</p>");
  assertStringIncludes(
    warning,
    "<small>Home TV · Sonarr Series ID: 7 · TVDB Series ID: 70 · Plex ID: 101</small>",
  );
  assertStringIncludes(warning, "Earlier findings retained.");
  assertEquals(warning.includes(coverage.reason), false);
  coverage.complete = true;
  const success = render();
  assertStringIncludes(success, "Series library check complete");
  assertEquals(success.includes("incomplete"), false);
  assertEquals(success.includes(coverage.reason), false);
  assertEquals(success.includes("Batman"), false);
  coverage.complete = false;
  coverage.seriesDiagnostic!.subject = "";
  coverage.seriesDiagnostic!.retained = false;
  const unnamed = render();
  assertStringIncludes(unnamed, "Sonarr Series ID: 7");
  assertEquals(unnamed.includes("<strong></strong>"), false);
  assertEquals(unnamed.includes("Earlier findings retained."), false);
  delete coverage.seriesDiagnostic;
  assertStringIncludes(render(), "Home TV · Plain text fallback");
});
