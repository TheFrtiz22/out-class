// Layout-stability and image-sizing guards for the pages Speed Insights scored lowest (/about, /clubs, every page's display font).
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const read = file => fs.readFileSync(file, "utf8")

test("the display font swaps from a size-adjusted local serif, not an unadjusted generic one (font-swap CLS)", () => {
  const layout = read("app/layout.tsx")
  const caslon = layout.slice(layout.indexOf("const libreCaslonText = localFont("), layout.indexOf("const sourceSans = localFont("))
  assert.match(caslon, /adjustFontFallback: "Times New Roman"/)
  assert.match(caslon, /display: "swap"/)
  assert.match(caslon, /preload: false/, "still no root font preload (unused italics stay untransferred)")
  // The tokens use the next/font variable, which then carries the generated fallback family ahead of Georgia/serif.
  assert.match(read("styles/tokens.css"), /--oc-font-display: var\(--font-libre-caslon-text\), Georgia, serif;/)
})

test("About's hero photo asks for its drawn (cover-cropped) width at each breakpoint", () => {
  const about = read("app/about/page.tsx")
  const sizes = about.match(/const ABOUT_HERO_SIZES = "([^"]+)"/)[1]
  assert.match(about, /<Image src="\/images\/campus\/colonnade-1600\.webp"[^>]*sizes=\{ABOUT_HERO_SIZES\} priority \/>/)
  // Evaluate the sizes list the way a browser does for this grammar: first matching max-width wins.
  const slot = viewport => {
    for (const part of sizes.split(/,(?![^(]*\))/).map(item => item.trim())) {
      const media = part.match(/^\(max-width: (\d+)px\) (.+)$/)
      const value = media ? (viewport <= +media[1] ? media[2] : null) : part
      if (!value) continue
      const min = value.match(/^min\(100vw, (\d+)px\)$/)
      if (min) return Math.min(viewport, +min[1])
      if (/vw$/.test(value)) return viewport * parseFloat(value) / 100
      return parseFloat(value)
    }
  }
  // Drawn width from public-information.css: frame = hero column (1.1fr / 1fr split of min(1120px, page)) minus 28px glass padding;
  // object-fit: cover of a 4:3 photo in a 4 / 4.6 frame (desktop) or a 5 / 4 frame (<= 800px, max 560px figure).
  const drawn = viewport => {
    const gutter = Math.min(40, Math.max(20, viewport * 0.04)) // --oc-public-gutter
    if (viewport <= 800) { const frame = Math.min(560, viewport - 2 * gutter) - 28; return frame * (4 / 5) * (4 / 3) }
    const page = Math.min(1120, viewport - 2 * gutter), gap = Math.min(80, Math.max(32, viewport * 0.06))
    const frame = (page - gap) / 2.1 - 28
    return frame * (4.6 / 4) * (4 / 3)
  }
  for (const viewport of [375, 414, 768, 1024, 1280, 1440, 1920]) {
    const ratio = slot(viewport) / drawn(viewport)
    assert.ok(ratio >= 0.95 && ratio <= 1.35, `${viewport}px: sizes ${Math.round(slot(viewport))} vs drawn ${Math.round(drawn(viewport))}`)
  }
})

test("My Clubs: the card grid never moves for the invitation check, and each card's status line holds its height", () => {
  const clubs = read("components/personal-clubs.tsx")
  const list = clubs.slice(clubs.indexOf('if (section !== "meetings" && section !== "tasks") return'))
  const line = list.slice(0, list.indexOf("\n"))
  assert.ok(line.indexOf('<ul className="oc-membership-grid">') < line.indexOf("<OrganizationOwnershipRequests enabled includeDismissed />"), "invitations follow the grid")
  assert.ok(line.indexOf("<OrganizationOwnershipRequests enabled includeDismissed />") < line.indexOf("<FindOrClaimClub />"), "and still precede Find or claim a club")
  assert.match(clubs, /<div className="mt-5 min-h-\[calc\(4rem\+1px\)\] border-t pt-4 text-sm leading-7">/, "rule + padding + two text lines reserved")
  // The card draws only the next meeting and the member's own work: the "club" projection carries both.
  assert.match(clubs, /getClubWorkspaceOverview\(clubId, "club"\)/)
  const overview = read("actions/club-overview.ts")
  assert.match(overview, /clubPart = view === "all" \|\| view === "club"/)
  assert.match(overview, /!clubPart \? null : prisma\.meeting\.findFirst/)
  assert.match(overview, /!clubPart \? \[\] : prisma\.taskAssignment\.findMany/)
  assert.match(read("app/api/workspace/route.ts"), /case "overview": \{ const \[clubId, view\] = z\.union\(\[clubArgs, z\.tuple\(\[z\.string\(\)\.uuid\(\), z\.enum\(\["all", "club", "recruiting", "strip"\]\)\]\)\]\)/)
})
