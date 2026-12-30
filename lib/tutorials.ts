import { z } from "zod";
export const tutorialExperience = z.enum(["student", "leader"]);
/** Sent by the account menu's Tutorial help; the walkthrough restarts from step 1. */
export const TUTORIAL_HELP_EVENT = "outclass:tutorial-help";
export type TutorialExperience = z.infer<typeof tutorialExperience>;
export type TutorialProgress = { status: string; step: number; version: number };
export const tutorialSteps = {
  student: [
    { title: "Your profile", text: "Fill it in once and use it for every application.", anchor: "profile", view: "student-profile" },
    { title: "Explore OutClass", text: "Search and compare clubs. Open one for its deadline and events.", anchor: "nav-explore", view: "explore" },
    { title: "Your clubs", text: "Your clubs’ meetings, tasks and tools are here.", anchor: "nav-clubs", view: "my-clubs" },
    { title: "Applications", text: "Start one from a club’s page. Track them all here.", anchor: "nav-applications", view: "tracker" },
    { title: "Application stages", text: "Drafts, In review, Interviews and Decisions. Open one to see what’s next.", anchor: "nav-applications", view: "status" },
    { title: "Calendar and events", text: "Your events and interview times. Open one for details.", anchor: "nav-calendar", view: "calendar" },
    { title: "Campus events", text: "Find campus events and RSVP.", anchor: "nav-corkboard", view: "corkboard" },
    { title: "Stay in the loop", text: "The bell shows updates from your clubs. To see this guide again, open your account menu and choose Tutorial help.", anchor: "notifications", view: "inbox" },
  ],
  leader: [
    { title: "Recruiting", text: "Applications and review tools are here. You see the tools your role allows.", anchor: "mode-recruiting", section: "recruitment", tool: "applicants" },
    { title: "Review applicants", text: "Open an applicant to read their application and score it. In an anonymous round, names stay hidden.", anchor: "nav-applicants", section: "recruitment", tool: "applicants" },
    { title: "Interviews", text: "Set each round’s questions and rooms, then take notes and score during interviews.", anchor: "nav-interviews", section: "recruitment", tool: "interviews" },
    { title: "Decide", text: "Vote on applicants, then send the letters. Nothing goes out until you send it.", anchor: "nav-decisions", section: "recruitment", tool: "decisions" },
    { title: "Recruitment rounds", text: "Rounds are the steps applicants go through. Change review rules from the gear on Applicants.", anchor: "mode-recruiting", section: "recruitment", tool: "overview" },
    { title: "Running your club", text: "Run meetings, tasks and members here. To see this guide again, open your account menu and choose Tutorial help.", anchor: "mode-club", section: "overview", tool: "" },
  ],
} as const;
export const tutorialInput = z.object({
  experience: tutorialExperience,
  clubId: z.string().uuid().optional(),
  action: z.enum(["progress", "complete", "skip", "restart"]),
  step: z.number().int().min(0).max(7),
}).superRefine((value, ctx) => {
  if (value.step >= tutorialSteps[value.experience].length) ctx.addIssue({ code: "custom", message: "Invalid tutorial step" });
});
