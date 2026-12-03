# Legal review checklist (for counsel)

> **Published 2026-12-03 (owner decision, before counsel review).** `LEGAL_PAGES_PUBLIC = true`, effective date December 3, 2026, `TERMS_VERSION`/`PRIVACY_VERSION` = `2026-12-03`. Sign-up acceptance is live on every account-creating path (email sign-up, Microsoft first sign-in, the app, invitation claims): the box must be ticked and acceptance is recorded before a profile can exist. Only the one-time prompt for accounts created before publication is held back (`TERMS_GATE_DEFERRED = true`; there were no real users then). The open questions below remain for counsel; a material change after review means a new date and versions, and users accept again.

Drafts: `lib/legal-content.ts` (Privacy Policy, Terms of Service, Cookie Policy, Legal page). Routes `/privacy`, `/terms`, `/cookies`, `/legal` return 404 until the owner sets `LEGAL_PAGES_PUBLIC = true` after this review. Drafted 2026-11-11 on branch `legal/policy-pack`; facts were checked against the code at `b2476112`.

## Placeholders to fill

| Placeholder (exact text on the page) | Where | Who |
|---|---|---|
| `[mailing address: set OUTCLASS_POSTAL_ADDRESS]` | `/legal` when the env var is unset | Owner: set `OUTCLASS_POSTAL_ADDRESS` in Vercel (also used in every email footer) |

DMCA designated agent: registered with the U.S. Copyright Office on 2026-11-24 (DMCA-1087353, agent "Copyright Agent", OutClassPlatforms LLC; amendment active 2026-11-24). The details live in `DMCA_AGENT` (`lib/legal-content.ts`) and are public now on `/copyright`, which does not wait for `LEGAL_PAGES_PUBLIC` because 17 U.S.C. § 512(c)(2) needs them on the site. Change them only together with the filing, and renew the designation every three years. The agent email is the shared contact address, `hello@out-class.net`.

Also confirm `hello@out-class.net` is monitored: it is the contact for privacy requests, content reports and removal appeals.

## Revision of 2026-12-03 (drafted wording, still for counsel)

The three counsel/owner placeholders were replaced with drafted text. Please confirm or change each:

- **Formation state.** Privacy §1 and `/legal` now say "a Virginia limited liability company", matching the About page, FAQ and `/universities`, which already say so publicly. Owner: confirm against the LegalZoom filing.
- **Under 18 (Terms §2).** Drafted: 13+; under-18 users only if enrolled at a participating institution and a parent or guardian has reviewed and agrees to the Terms; the guardian is responsible. Still no age question at signup (see open question 2).
- **Retention (Privacy §8).** Drafted from the code (`lib/account-deletion.ts`, `components/settings/account-deletion.tsx`): a 14-day cancellation window, then deletion completed within 45 days of the request (`DELETION_COMPLETION_DAYS`, also the request deadline in §12). Deletion is completed by a platform admin today, not a cron: the 45-day promise needs an owner-run process until it is automated. The policy discloses that the university identifier (computing ID) stays linked to the tombstone, because `outclass_school_identity_guard` forbids unlinking it; removing it needs a migration.

Sections added: Privacy §10 (where information is processed), §12 appeals (Virginia CDPA style), §14 other U.S. state laws, §16 students under 18; Terms §10 feedback, §11 communications, §12 third-party services, §13 mobile apps (Apple's minimum EULA terms for the App Store), §14 fees (free), §16 changes to the Services, §21 disputes (informal step, Virginia courts, small claims, class action and jury waivers; no arbitration). Terms §22 now matches the product: a material change asks users to accept again (the Terms gate), and account settings stay reachable until they do. Terms §1 to §8 keep their numbers, because `lib/content-reports.ts`, the report button and `/copyright` cite §6 and §8.

## Open questions

1. **CCPA applicability.** Privacy §13 is written "if the CCPA applies to us". OutClass likely falls below every CCPA threshold today ($25M+ revenue, 100,000+ consumers, or 50% of revenue from selling data). Keep, trim or expand §12? CalOPPA applies regardless; the Do Not Track statement is in Privacy §7. Also consider the Virginia CDPA thresholds.
2. **Students aged 17.** Signup is limited to `@virginia.edu` addresses and the Terms set a 13+ minimum, but some first-years are 17. Terms §2 (drafted 2026-12-03) requires a parent or guardian to review and agree for under-18 users, which may be impractical. Options: 18+ only; 17-year-olds with guardian consent; or rely on university enrollment. There is no age question at signup. The clickwrap exists (`TermsAcceptance`) and turns on with `LEGAL_PAGES_PUBLIC`; an age line on it is a small follow-up once counsel picks the rule.
3. **FERPA.** Privacy §15 says OutClass contracts directly with students and Clubs, receives no university records, and holds self-reported GPA and test scores. Confirm this wording, and advise before any agreement with UVA or any data feed from university systems, which could make OutClass a "school official".
4. **UVA trademark use.** The product and emails use "University of Virginia", "UVA", "Beginning at Virginia", UVA colours and Rotunda imagery, with independence disclaimers (Privacy §1, Terms §15, footer). Is this nominative use acceptable, or is a licence or rewording needed before scale-out?
5. **Image rights.** Several campus photos (opening images, `lawn-aerial.jpg`, `sunset-rotunda-*`, also used on every social share card) have no licence record (`public/images/campus/README.md`). They need written licences or replacement, and CC-licensed images need visible credits.
6. **Clubs as independent controllers.** Terms §3 and Privacy §4 make Clubs responsible for their own use of applicant data and their exports (which include email and computing ID). Is that allocation adequate, or should Club leaders accept separate Club terms?
7. **Deletion and export.** Privacy §11 offers access, correction and export by email request, and self-service deletion in Settings (14-day cancellation window). Confirm the 45-day commitment (§8 and §12), the 60-day appeal window (§12), and that retaining Club recruiting records and the computing ID on the anonymized placeholder after deletion (§8) is acceptable.
8. **Liability cap, disputes and clickwrap.** Terms §19 caps liability at US $100 (with a carve-out for liability that cannot be limited). Terms §21 (owner decision 2026-12-03: no arbitration, because AAA registration and per-case fees cost money) keeps disputes in Virginia courts after a 30-day informal step, with a small-claims option, a class action waiver and a jury trial waiver; Terms §1 carries a capitalized notice. Questions for counsel: (a) a class action waiver outside arbitration is often not enforced in court, so is it worth keeping; (b) whether a jury waiver in consumer clickwrap holds up in Virginia; (c) revisit arbitration if the budget allows (the clause drafted 2026-12-03 is in git history, commit "add arbitration agreement"). The clickwrap turns on with `LEGAL_PAGES_PUBLIC`.
9. **Email.** All current email is transactional or relationship mail (no marketing). Digests and Club announcements now carry `List-Unsubscribe` with one-click unsubscribe; every email footer carries the preferences link and, once `OUTCLASS_POSTAL_ADDRESS` is set, the mailing address. Confirm no CAN-SPAM commercial-message obligations remain.
10. **Email images via GitHub.** Email artwork loads from `raw.githubusercontent.com`, so GitHub receives recipients' IP addresses when images load. Disclosed in Privacy §6; consider moving to an owned asset host.
11. **App stores.** Terms §13 includes Apple's minimum end-user terms so the standard Apple EULA need not be used. Confirm before the App Store submission, and confirm Google Play needs nothing more.

## Owner configuration before publication

- Set `OUTCLASS_POSTAL_ADDRESS` (Vercel, Production). Then regenerate the Auth email templates (`node scripts/email-audit.cjs build` with the variable set) and upload them to Supabase Auth, so sign-in emails carry the address too.
- Set `EMAIL_UNSUBSCRIBE_SECRET` (32+ random characters, server-only) to enable one-click unsubscribe. Without it, `List-Unsubscribe` points to the preferences page only.

## One-click unsubscribe: what it changes, audit and key rotation

- **What stops.** A digest unsubscribe stops the daily digest (DAILY becomes INSTANT) and turns off the optional categories: Club announcements, task reminders and OutClass platform news. An announcement unsubscribe turns off announcement email only. Neither ever turns off application, decision, offer or interview email, messages from Clubs or invitations, and neither ever sets email frequency to OFF (which would block every category). The schema already has per-category toggles, so no migration was needed. The confirmation page says what stops and that decision and interview emails continue.
- **Audit.** Each unsubscribe writes an `AuditLog` row: action `email.unsubscribe`, actor and target = the user, `details.scope`, `details.method` (`one-click` for an RFC 8058 provider POST, `confirmation-page` for the button) and the fields changed. The token is never stored.
- **Tokens.** Format `v1.<keyId>.<payload>.<HMAC>`; `keyId` is the first 8 hex characters of SHA-256 of the secret, so it changes whenever the secret does. Tokens are signed with `EMAIL_UNSUBSCRIBE_SECRET` only.
- **Rotation.** Replace `EMAIL_UNSUBSCRIBE_SECRET`. Every link in email already sent stops working at once (the page says the link is invalid and points to preferences). For a grace period, set `EMAIL_UNSUBSCRIBE_SECRET_PREVIOUS` to the old value: links signed with it keep working, and new email uses the new key. Remove `EMAIL_UNSUBSCRIBE_SECRET_PREVIOUS` to end the grace period. Rotate immediately if the secret may have leaked; a leaked secret lets someone stop another user's optional email, never read data or sign in.
- In the hosted Supabase Auth settings, change the confirmation email subject to "Verify your UVA email for OutClass" (the repo copy in `supabase/config.toml` is updated; the hosted setting is not changed by this branch).
- After counsel signs off: fill every placeholder above, set `LEGAL_EFFECTIVE_DATE`, and flip `LEGAL_PAGES_PUBLIC`.
