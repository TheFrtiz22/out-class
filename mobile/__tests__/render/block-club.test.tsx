/** Blocking a club (App Store 1.2): from its page, an event, an announcement and after a report, and undoing it. */
import { act, fireEvent, screen } from "@testing-library/react-native";
import { SHEET_CLOSE_MS } from "~/components/sheet";
import { ApiError } from "~/lib/api";
import { apiState } from "./api-state";
import { ids, records } from "./fixtures";
import { captureConsole, loggedCrashes, releaseConsole, renderRoute, settle } from "./harness";
import { routerState } from "./router-state";

const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const blocks = () => apiState.calls.filter(call => call.operation === "clubs.block").map(call => call.input);
const reads = (operation: string) => apiState.calls.filter(call => call.operation === operation).length;
const club = records.fullClub;
const blockedRow = { clubId: club.id, name: club.name, color: "#123456", logoUrl: null };
/** The server's list, so what a screen reads back follows what it wrote. */
function server(start: (typeof blockedRow)[] = []) {
  let list = start;
  return {
    "clubs.blocked": () => list,
    "clubs.block": (input: unknown) => { const { clubId, blocked } = input as { clubId: string; blocked: boolean }; list = blocked ? [{ ...blockedRow, clubId }] : list.filter(item => item.clubId !== clubId); return { ok: true, blocked }; },
  };
}

beforeEach(captureConsole);
afterEach(releaseConsole);

describe("blocking a club", () => {
  test("the club page asks first, then hides the club and offers Unblock", async () => {
    const { client } = await renderRoute(require("~/app/club/[id]").default, { params: { id: club.id }, overrides: server() });
    await fireEvent.press(screen.getByTestId("club-block"));
    expect(blocks()).toEqual([]);
    await fireEvent.press(screen.getByTestId("block-confirm"));
    await settle(client);
    expect(blocks()).toEqual([{ clubId: club.id, blocked: true }]);
    expect(screen.getByText("You blocked this club")).toBeTruthy();
    expect(screen.queryByTestId("club-follow")).toBeNull();
    await fireEvent.press(screen.getByTestId("club-unblock"));
    await settle(client);
    expect(blocks()[1]).toEqual({ clubId: club.id, blocked: false });
    expect(screen.getByTestId("club-block")).toBeTruthy();
    expect(loggedCrashes()).toEqual([]);
  });

  test("Cancel blocks nothing", async () => {
    await renderRoute(require("~/app/club/[id]").default, { params: { id: club.id } });
    await fireEvent.press(screen.getByTestId("club-block"));
    await fireEvent.press(screen.getByTestId("block-cancel"));
    await wait(SHEET_CLOSE_MS + 60);
    expect(blocks()).toEqual([]);
  });

  test("a refusal is shown and the club stays on screen", async () => {
    await renderRoute(require("~/app/club/[id]").default, { params: { id: club.id }, overrides: { "clubs.block": { ok: false, error: "You help run this club, so you can’t block it." } } });
    await fireEvent.press(screen.getByTestId("club-block"));
    await fireEvent.press(screen.getByTestId("block-confirm"));
    expect(await screen.findByTestId("block-error")).toHaveTextContent("You help run this club, so you can’t block it.");
    expect(screen.queryByText("You blocked this club")).toBeNull();
  });

  test("members aren't offered Block on their own club's page", async () => {
    await renderRoute(require("~/app/club/[id]").default, { params: { id: ids.memberClub }, overrides: { club: { club: { ...club, id: ids.memberClub } } } });
    expect(screen.queryByTestId("club-block")).toBeNull();
  });

  test("a site that doesn't know blocks yet still opens the club", async () => {
    await renderRoute(require("~/app/club/[id]").default, { params: { id: club.id }, overrides: { "clubs.blocked": () => { throw new ApiError(404, "NOT_FOUND", "Unknown operation"); } } });
    expect(screen.getByTestId("club-follow")).toBeTruthy();
  });

  test("an event offers to block its club, then leaves the event", async () => {
    const { client } = await renderRoute(require("~/app/events/[id]").default, { params: { id: ids.event }, overrides: server() });
    await fireEvent.press(screen.getByTestId("event-block"));
    await fireEvent.press(screen.getByTestId("block-confirm"));
    await settle(client);
    expect(blocks()).toEqual([{ clubId: expect.any(String), blocked: true }]);
    // Only once the sheet is gone: leaving the screen under an open native sheet closes the app on iOS.
    expect(routerState.router.back).not.toHaveBeenCalled();
    await wait(SHEET_CLOSE_MS + 120);
    expect(routerState.router.back).toHaveBeenCalledTimes(1);
  });

  test("an announcement offers it, and the inbox is read again", async () => {
    const row = { id: ids.inbox(1), clubId: club.id, type: "ANNOUNCEMENT", title: "Dues are due", body: "Pay by Friday.", href: null, readAt: null, archivedAt: null, createdAt: new Date().toISOString(), club: { name: "Virginia Motorsports", color: "#E57200", logoUrl: null }, eventKey: null, announcementId: "00000000-0000-4000-8000-000000000777", ownAnnouncement: false };
    const { client } = await renderRoute(require("~/app/inbox").default, { overrides: { ...server(), inbox: { items: [row], nextCursor: null, unread: 1 } } });
    await fireEvent.press(screen.getByText("Dues are due"));
    await fireEvent.press(screen.getByTestId("inbox-detail-block"));
    await wait(SHEET_CLOSE_MS + 120);
    expect(screen.getByText("Block Virginia Motorsports?")).toBeTruthy();
    const before = reads("inbox");
    await fireEvent.press(screen.getByTestId("block-confirm"));
    await settle(client);
    expect(blocks()).toEqual([{ clubId: club.id, blocked: true }]);
    expect(reads("inbox")).toBeGreaterThan(before);
  });

  test("a sent report offers to block the club too", async () => {
    const { client } = await renderRoute(require("~/app/club/[id]").default, { params: { id: club.id }, overrides: server() });
    await fireEvent.press(screen.getByTestId("report-open"));
    await fireEvent.press(screen.getByText("Spam"));
    await fireEvent.press(screen.getByTestId("report-send"));
    await fireEvent.press(await screen.findByTestId("report-block"));
    await settle(client);
    expect(blocks()).toEqual([{ clubId: club.id, blocked: true }]);
    expect(screen.getByTestId("report-blocked")).toBeTruthy();
    expect(screen.queryByTestId("report-block")).toBeNull();
  });

  test("Settings lists blocked clubs and unblocks one", async () => {
    const { client } = await renderRoute(require("~/app/settings/blocked-clubs").default, { overrides: server([blockedRow]) });
    expect(screen.getByText(club.name)).toBeTruthy();
    await fireEvent.press(screen.getByTestId("unblock-0"));
    await settle(client);
    expect(blocks()).toEqual([{ clubId: club.id, blocked: false }]);
    expect(screen.getByText("No blocked clubs")).toBeTruthy();
    expect(loggedCrashes()).toEqual([]);
  });
});
