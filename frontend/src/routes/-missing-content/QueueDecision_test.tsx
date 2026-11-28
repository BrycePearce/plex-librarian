/// <reference lib="dom" />
import { assert, assertEquals } from "@std/assert";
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
    busy: false,
    onHandoff: () => {},
    run: (_: string, work: () => Promise<string>) => work(),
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
      nextStep.findAllByType("h3").some((h) => h.children.join("").includes("missing in Plex")),
    );
    assertEquals(nextStep.findAllByType("a").length, 0);
    // HTTP on a LAN has no Clipboard API. Copy inside the open modal.
    let attached = false;
    let refocused = false;
    const field = {
      style: {},
      value: "",
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
      remove() {
        attached = false;
      },
    };
    const trigger = {
      ownerDocument: {
        defaultView: { navigator: {} },
        createElement(tag: string) {
          assertEquals(tag, "textarea");
          return field;
        },
        execCommand(command: string) {
          assertEquals(command, "copy");
          assert(attached);
          assertEquals(field.value, pack.release);
          return true;
        },
      },
      closest(selector: string) {
        assertEquals(selector, "dialog[open]");
        return {
          appendChild(node: unknown) {
            assertEquals(node, field);
            attached = true;
          },
        };
      },
      focus() {
        refocused = true;
      },
    };
    assertEquals(
      await nextStep.findByType("button").props.onClick({ currentTarget: trigger }),
      "Release name copied.",
    );
    assert(!attached && refocused);
    assertEquals(mounted!.root.findByType("footer").findByType("a").props.href, pack.managerUrl);
  } finally {
    await act(() => mounted?.unmount());
    globals.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
