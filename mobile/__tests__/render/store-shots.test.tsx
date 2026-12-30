import { apiState } from "./api-state";
import { answers, ids } from "../../store-shots/content";
import { captureConsole, loggedCrashes, releaseConsole, renderRoute, screenText } from "./harness";
import type { FixtureSet } from "./fixtures";

// The made-up data behind the store screenshots (store-shots/README.md) still matches what the screens read,
// and no screen in the set names a university.
const screens: [string, () => { default: React.ComponentType }, Record<string, string>, string][] = [
  ["Home", () => require("~/app/(tabs)/index"), {}, "Avery"],
  ["Explore", () => require("~/app/(tabs)/explore"), {}, "8 clubs"],
  ["club page", () => require("~/app/club/[id]"), { id: ids.robotics }, "Circuit Robotics"],
  ["application draft", () => require("~/app/application/[id]"), { id: ids.draft }, "Why do you want to join Northstar?"],
  ["interview booking", () => require("~/app/interview/[applicationId]"), { applicationId: ids.interview }, "Book your interview"],
  ["calendar", () => require("~/app/(tabs)/calendar"), {}, "Trip planning meeting"],
  ["check-in code", () => require("~/app/leader/[clubId]/check-in/[meetingId]"), { clubId: ids.outdoors, meetingId: ids.meeting }, "34"],
  ["live vote", () => require("~/app/voting/[sessionId]"), { sessionId: ids.voting, clubId: ids.film }, "Jordan Ellis"],
];

beforeEach(captureConsole);
afterEach(releaseConsole);

test.each(screens)("store screenshot data: %s", async (_name, load, params, expected) => {
  const view = await renderRoute(load().default, { params, overrides: answers as FixtureSet });
  const text = screenText(view.toJSON() as never);
  expect(text).toContain(expected);
  expect(text).not.toMatch(/virginia|\bUVA\b/i);
  // An operation the set leaves out would be answered by the test fixtures here and by nothing on the simulator.
  expect(apiState.calls.map(call => call.operation).filter(operation => !(operation in answers))).toEqual([]);
  expect(loggedCrashes()).toEqual([]);
});
