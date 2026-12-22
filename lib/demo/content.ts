// Presentation copy for Demo Mode. Every person, answer and project here is invented.
// The app-wide demo banner says so once; individual records read like real ones so a
// pitch audience sees what the product looks like in use.

export const DEMO_FIRST_NAMES = [
  "Jordan", "Amara", "Theo", "Priya", "Mateo", "Leila", "Owen", "Sora", "Nadia", "Elias",
  "Maya", "Arjun", "Zoe", "Kian", "Imani", "Noah", "Lucia", "Ravi", "Isla", "Felix",
] as const

export const DEMO_LAST_NAMES = [
  "Avery", "Merritt", "Solano", "Bennett", "Okafor", "Navarro", "Desai", "Park", "Whitaker", "Haddad",
  "Lindqvist", "Moreau", "Castillo", "Huang", "Abara", "Kessler", "Romero", "Iyer", "Calloway", "Brandt",
] as const

/** Unique full names: each block of 20 first names gets a different surname per position. */
export function demoLastName(index: number) {
  return DEMO_LAST_NAMES[(Math.floor(index / 20) * 3 + index) % DEMO_LAST_NAMES.length]
}

/** A UVA-style computing ID (letters, a digit, letters), deterministic per student. */
export function demoComputingId(index: number, first: string, last: string) {
  const letters = "abcdefghjkmnpqrstuvwxyz"
  return `${first[0]}${last[0]}${(index * 7) % 10}${letters[(index * 5) % letters.length]}${letters[(index * 11 + 3) % letters.length]}`.toLowerCase()
}

export const DEMO_ORGANIZATIONS = [
  "Batten School policy lab",
  "Darden Venture Lab",
  "Charlottesville Free Clinic",
  "Cavalier Daily",
  "UVA Data Science Institute",
  "Madison House",
  "local fintech startup",
  "McIntire research team",
] as const

const why = [
  (club: string, theme: string) => `I started following ${theme} last year after a professor walked us through a case that looked obvious and turned out not to be. I want to learn to do that kind of work properly, with people who will push back on my reasoning. ${club}'s project teams are the closest thing on Grounds to how the work is actually done, and I would rather learn by contributing than by reading about it.`,
  (club: string, theme: string) => `Two friends in ${club} told me the best part is the weekly discussion, where members defend a view in front of people who have read the same material. That is the skill I want to build. I have taught myself the basics of ${theme} over the summer, and I am ready to be in a room where my first idea gets tested.`,
  (club: string, theme: string) => `My summer job showed me how much I enjoy ${theme}, and how little I know about doing it well. I want structured feedback, a team that holds a high standard, and a reason to go deeper every week. ${club} offers all three, and I would bring real enthusiasm to the newer members' projects as well as my own.`,
  (club: string, theme: string) => `I have read ${club}'s published pitches and liked how clearly each one stated what would prove it wrong. I want to work that way. I am interested in ${theme} because it rewards patience and honest updating, and I learn fastest alongside people who are a few steps ahead of me.`,
  (club: string, theme: string) => `I am a transfer student looking for a serious community, not just a line on a résumé. ${club} stood out at the activities fair because members talked about what they built, not what they were called. I want to contribute to ${theme} projects and earn the trust to lead one by next year.`,
  (club: string, theme: string) => `Coming from a family business, I have seen good and bad decisions up close. ${theme[0].toUpperCase()}${theme.slice(1)} gives me a framework for the questions I already ask at the dinner table. ${club} would help me turn instinct into analysis, and I would bring a practical, operator's view to the team's discussions.`,
]

const project = [
  (org: string) => `At the ${org}, our team assumed students skipped a service because of cost. I built a short survey, ran ten interviews, and found the real reason was timing. I presented the result even though it contradicted our plan, and we moved the program to evenings. Attendance rose by about a third over the next month.`,
  (org: string) => `During an internship with a ${org}, I was asked to forecast demand for a new product. My first model was too optimistic. I compared it against three similar launches, cut my estimate in half, and explained why in a one-page memo. The manager used the revised number in the final plan.`,
  (org: string) => `I led a four-person project for the ${org} on volunteer retention. We disagreed about whether the issue was onboarding or scheduling, so I proposed we test both for two weeks instead of arguing. Scheduling made the bigger difference. I learned to turn a disagreement into an experiment.`,
  (org: string) => `For a class project with the ${org}, I cleaned two years of messy data and found that the trend everyone quoted came from a reporting change, not a real shift. I rebuilt the chart, wrote up the caveat, and the team changed its recommendation before the final presentation.`,
  (org: string) => `As a research assistant at the ${org}, I wrote a summary that a professor later questioned. Instead of defending it, I went back to the sources and found I had overweighted one study. I rewrote the section with the full range of evidence. It took a week longer and was much better.`,
  (org: string) => `At the ${org}, I noticed our weekly report took six hours to assemble by hand. I wrote a short Python script that cut it to twenty minutes, documented it so anyone could run it, and trained two teammates. The time saved went into the analysis we had been skipping.`,
]

const contribute = [
  (theme: string) => `I would bring careful research and clear writing. I am comfortable in Excel and Python, and I like turning a messy question about ${theme} into something a team can decide on.`,
  (theme: string) => `I would bring curiosity and follow-through. I would take the unglamorous parts of a ${theme} project, like checking sources and building the model, and do them well.`,
  (theme: string) => `I would bring a different perspective from studying outside business, and the habit of asking what would change our minds. I am also happy to help organize the team's work.`,
  (theme: string) => `I would contribute presentation skills from two years of debate, and a willingness to be wrong in front of the group if it helps us reach a better answer on ${theme}.`,
]

const firstProject = [
  "Revisiting last year's best-performing pitch to see what held up.",
  "A deep dive on regional banks and what rising deposit costs mean.",
  "Mapping which campus startups found paying customers in year one.",
  "Building a simple screen for companies with improving margins.",
  "Interviewing local business owners about pricing this year.",
  "Comparing three approaches to valuing a fast-growing company.",
]

/** Realistic, varied answers for a demo application. `seed` picks the variant. */
export function demoAnswer(question: { type: string; order: number }, club: { name: string; theme: string }, seed: number) {
  const s = Math.abs(seed)
  if (question.type === "SHORT_ANSWER") return firstProject[s % firstProject.length]
  if (question.order === 0) return why[s % why.length](club.name, club.theme)
  if (question.order === 1) return project[(s + 2) % project.length](DEMO_ORGANIZATIONS[(s + 1) % DEMO_ORGANIZATIONS.length])
  return contribute[(s + 1) % contribute.length](club.theme)
}

export function demoClubDescription(name: string, theme: string, category: string) {
  const focus = category === "Finance" ? "research, valuation and market discussion"
    : category === "Consulting" ? "client projects for local organizations"
      : category === "Marketing" ? "campaigns and brand work for real clients"
        : category === "Entrepreneurship" ? "building and testing early-stage ideas"
          : "professional development and community"
  return `${name} brings together students interested in ${theme}. Members work in small teams on ${focus}, meet weekly, and present their work to the group each semester. New members are paired with an experienced mentor in their first term.`
}

export function demoClubTagline(theme: string) {
  return `${theme[0].toUpperCase()}${theme.slice(1)}, taught by doing.`
}

export const DEMO_REVIEW_NOTES = [
  "Clear reasoning and good follow-up questions. Worth a closer look in the next round.",
  "Strong collaboration example. Ask about what they personally owned.",
  "Well prepared. Push for a specific trade-off they made and why.",
  "Thoughtful answers, a little general. The interview will tell us more.",
  "Stood out for honesty about a mistake and what they changed.",
] as const

export const DEMO_LOCATIONS = ["Newcomb Hall 389", "Clemons Library 202", "Rouss & Robertson 223", "Shannon Library 220", "Zoom"] as const
