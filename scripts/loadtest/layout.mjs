// The load-test fixture's shape, shared by the seed, session minting and verification so all
// three agree without reading each other's output. Ids are deterministic (see ltUuid and the
// matching lt_uuid() SQL function in seed.sql) so every step is idempotent and re-runnable.
import { createHash, createHmac } from "node:crypto";

export const SCHOOL_ID = "school-uva"; // Seeded by prisma/migrations/20261001010000_club_onboarding.
export const CLUB_COUNT = 200;
export const HOT_CLUBS = 5;
/** Every HOT_EVERY-th student applies to one of the hot clubs: 1 in 5 = 20% of students on 5 clubs. */
export const HOT_EVERY = 5;
export const MAX_STUDENTS = 10000;

/** RFC 4122 v4-shaped UUID from md5(name); must stay identical to lt_uuid() in seed.sql. */
export function ltUuid(name) {
  const h = createHash("md5").update(name, "utf8").digest("hex").split("");
  h[12] = "4";
  h[16] = "89ab"[parseInt(h[16], 16) & 3];
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

const pad = (n, width) => String(n).padStart(width, "0");
export const clubId = (c) => ltUuid(`outclass-loadtest-club-${c}`);
export const clubSlug = (c) => `loadtest-club-${pad(c, 3)}`;
export const questionId = (c, q) => ltUuid(`outclass-loadtest-question-${c}-${q}`);
export const studentId = (i) => ltUuid(`outclass-loadtest-student-${i}`);
export const studentEmail = (i) => `lt-${pad(i, 5)}@virginia.edu`;

/** 1-based club number for 1-based student i. Must match lt_club_for() in functions.sql. */
export function clubFor(i) {
  if (i % HOT_EVERY === 0) return ((i / HOT_EVERY) % HOT_CLUBS) + 1;
  // The k-th non-hot student (k = i - floor(i / HOT_EVERY)) goes round-robin over the other clubs.
  return HOT_CLUBS + 1 + ((i - Math.floor(i / HOT_EVERY)) % (CLUB_COUNT - HOT_CLUBS));
}

export const CHOICES = ["Finance", "Consulting", "Technology", "Policy"];
export const TOPICS = ["Mentorship", "Case competitions", "Socials", "Speaker events", "Service"];

/**
 * The answers a student submits, in the club's question order (seed.sql):
 * 1 ESSAY required (250 words), 2 MULTIPLE_CHOICE required, 3 ESSAY optional,
 * 4 MULTI_SELECT optional (JSON array), 5 ESSAY required (150 words).
 */
export function answersFor(i) {
  const c = clubFor(i);
  const essay = `I am applying because this organization connects students who want to learn by doing. ` +
    `Over the past year I have led study groups, organized a small speaker series and volunteered weekly. ` +
    `I would bring reliability, curiosity and a habit of following through on commitments. (Applicant ${i})`;
  return [
    { questionId: questionId(c, 1), response: essay },
    { questionId: questionId(c, 2), response: CHOICES[i % CHOICES.length] },
    { questionId: questionId(c, 3), response: i % 2 ? "I have experience with spreadsheets and public speaking." : "" },
    { questionId: questionId(c, 4), response: JSON.stringify([TOPICS[i % TOPICS.length], TOPICS[(i + 2) % TOPICS.length]]) },
    { questionId: questionId(c, 5), response: "I can commit about six hours each week, including weekly meetings." },
  ];
}

/**
 * Password for student i, derived from a run secret held only in the GitHub environment.
 * Never a fixed value in the repository; never printed.
 */
export function studentPassword(i, secret) {
  if (!secret) throw new Error("A password secret is required.");
  return "Lt1!" + createHmac("sha256", secret).update(`outclass-loadtest-password:v1:${i}`).digest("base64url").slice(0, 28);
}

/** Runner r (0-based) of R handles students i (1..students) with (i - 1) % R === r. */
export function shard(students, runners, runner) {
  const out = [];
  for (let i = runner + 1; i <= students; i += runners) out.push(i);
  return out;
}
