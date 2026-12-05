/// <reference lib="dom" />
import { assert, assertEquals } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import TestRenderer, { act } from "react-test-renderer";
import { pack } from "./queueFixture_test_support.ts";
import { QueueDecision, QueuePrimaryAction } from "./QueueDecision.tsx";

Deno.test("pack review shows the release and a single manager handoff", async () => {
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  let mounted: TestRenderer.ReactTestRenderer | undefined;
  const props = {
    row: pack,
    library: "TV",
    onHandoff: () => {},
  };
  try {
    await act(() => {
      mounted = TestRenderer.create(
        <>
          <QueueDecision {...props} />
          <footer>
            <QueuePrimaryAction {...props} />
          </footer>
        </>,
      );
    });
    const buttons = () =>
      mounted!.root.findAllByType("button").filter((b) => b.children.join("").startsWith("Import"));
    assertEquals(buttons().length, 0);
    const technical = mounted!.root.findByType("details");
    assertEquals(technical.props.open, undefined);
    assertEquals(technical.findByType("code").children.join(""), pack.release);
    assert(technical.findAllByType("p").some((p) => p.children.join("").includes("grab history")));
    const nextStep = mounted!.root.findByProps({ className: "missing-next-step" });
    assert(nextStep.findAllByType("p").some((p) => p.children.join("").includes("Manual Import")));
    assert(
      nextStep.findAllByType("h3").some((h) =>
        h.children.join("").includes("missing from this show in Plex")
      ),
    );
    assertEquals(nextStep.findAllByType("a").length, 0);
    assertEquals(nextStep.findAllByType("button").length, 0);
    assertEquals(mounted!.root.findByType("footer").findByType("a").props.href, pack.managerUrl);
  } finally {
    await act(() => mounted?.unmount());
    globals.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

Deno.test("queue diagnostics for available and unverified downloads do not recommend importing", () => {
  for (const service of ["Radarr", "Sonarr"] as const) {
    for (const availability of ["available", "unverified"] as const) {
      const row = { ...pack, service, availability, catalog: undefined };
      const html = renderToStaticMarkup(
        <QueueDecision row={row} library="Movies" onHandoff={() => {}} />,
      );
      assert(html.includes("Plex availability"));
      assertEquals(html.includes(pack.instruction), false);
      assertEquals(html.includes("Review the proposed import"), false);
    }
  }
});
