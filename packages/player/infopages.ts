// The menu's other pages: the Advanced section (help, the console, the diagnostics), the test report, About, and a question to confirm.

import { OFF_ON } from "./choices.ts";
import { keyLabel, MARK_KEY, PAD_BACK, PAD_MARK, padButtonLabel } from "./controls.ts";
import { folderBridge } from "./folders.ts";
import { aboutHtml, aboutInfo } from "./menu.ts";
import type { MenuPage } from "./menu.ts";
import { reportBridge } from "./report.ts";
import { esc, pageHelpers } from "./pagekit.ts";
import { systemRows } from "./settingpages.ts";
import { controllerFirst, touchOffered } from "./touch.ts";
import type { PageView } from "./pagekit.ts";

/** The Advanced section: how the player works and About, the console's rows, then the diagnostics for finding what went wrong. */
export function infoPage(id: string, v: PageView): MenuPage {
  const { wideAvailable, present } = v;
  const { choice, extraRows } = pageHelpers(v);
  return {
    id,
    title: "Advanced",
    items: [
      { id: "help", label: "Help", kind: "page", hint: "How the app works." },
      { id: "about", label: "About", kind: "page", hint: "App name, version and licence." },
      ...(folderBridge()
        ? [
            {
              id: "folders",
              label: "Folders",
              kind: "page" as const,
              hint: "Where ROMs, saves and settings are kept.",
            },
          ]
        : []),
      ...systemRows(v),
      {
        ...choice("log", "Log", OFF_ON, "Show the input and error log under the game."),
        group: "Diagnostics",
      },
      choice("input", "Input display", OFF_ON, "Show the buttons the game receives, and the controller's name."),
      choice("fps", "Frame rate", OFF_ON, "Show FPS, frame time and image size."),
      ...(v.state.machine?.vdp.raster
        ? [
            choice("compiledRaster", "Compiled renderer", OFF_ON, "Use compiled video and FM sound. Turn off to fall back to JavaScript."),
            choice(
              "expRaster",
              "SIMD / shared frames",
              OFF_ON,
              "Experimental vector priority composition and direct frame output. Turn off to use the 0.4 raster path.",
            ),
          ]
        : []),
      choice(
        "expCpu",
        "Fast 68000 dispatch",
        OFF_ON,
        "Experimental cycle-preserving specialized instruction dispatch. Turn off for the familiar interpreter.",
      ),
      ...(wideAvailable && present && present.gl2
        ? [
            choice(
              "expGpu",
              "Extended GPU map",
              OFF_ON,
              "Experimental GPU support and smaller tile uploads. Turn off for original GPU map path.",
            ),
            choice(
              "gpu",
              "Wide view on GPU",
              OFF_ON,
              "Draw the Fill map on the GPU (much faster at Zoom 1x). Turn off if the edges look wrong.",
            ),
          ]
        : []),
      {
        id: "report",
        label: "Test report",
        kind: "page",
        hint: "Mark glitches as you play, then save a report to share.",
      },
      ...extraRows("advanced"),
    ],
  };
}

export function reportPage(id: string, v: PageView): MenuPage {
  const { report } = v;
  const { choice } = pageHelpers(v);
  const marks = report.marksMade;
  return {
    id,
    title: "Test report",
    body: `<p>A short text file of this session: device, settings, speed, your marks with the fifteen seconds before each, and recent events. No game data, saves or folder names.</p>`,
    items: [
      {
        id: "mark",
        label: "Mark this moment",
        kind: "action",
        detail: marks ? `${marks} so far` : "",
        hint: controllerFirst()
          ? "Press when you see a glitch."
          : `Press when you see a glitch. While playing, ${keyLabel(MARK_KEY)} marks too.`,
      },
      {
        id: "savereport",
        label: "Save report",
        kind: "action",
        hint: reportBridge()?.saveTextFile ? "Save it as a text file in a folder you choose." : "The report is downloaded as a text file.",
      },
      choice(
        "markbutton",
        "Mark button",
        OFF_ON,
        `Mark while playing: ${touchOffered() ? "a Mark button on the touch screen, or " : ""}${padButtonLabel(PAD_BACK)} with ${padButtonLabel(PAD_MARK)} on a controller.`,
      ),
      { id: "back", label: "Back", kind: "action" },
    ],
  };
}

export function aboutPage(id: string): MenuPage {
  return { id, title: "About", body: aboutHtml(aboutInfo()), items: [{ id: "back", label: "Back", kind: "action" }] };
}

/** A question with Cancel and its "yes" (the menu's `ask`). */
export function confirmPage(id: string, asking: NonNullable<PageView["asking"]>): MenuPage {
  return {
    id,
    title: asking.title,
    body: `<p>${esc(asking.body)}</p>`,
    items: [
      { id: "cancel", label: asking.no, kind: "action" },
      { id: "yes", label: asking.yes, kind: "action" },
    ],
  };
}
