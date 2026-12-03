import { LEGAL_ORGANIZATION_NAME } from "@/lib/seo"
import { ACCOUNT_DELETION_GRACE_DAYS } from "@/lib/account-deletion"

/**
 * Privacy Policy, Terms of Service, Cookie Policy and the Legal (business details) page, for
 * /privacy, /terms, /cookies and /legal (one source; no dialogs).
 *
 * NOT PUBLIC YET (owner decision 2026-11-07). While LEGAL_PAGES_PUBLIC is false, all four routes
 * return 404, are absent from the sitemap and the footer shows no Legal column. Before turning it
 * on: have counsel review this text (docs/legal-review-checklist.md lists every placeholder and
 * open question), set OUTCLASS_POSTAL_ADDRESS, fill every LEGAL_PLACEHOLDERS value and set
 * LEGAL_EFFECTIVE_DATE to the publication date.
 *
 * The text describes what the product does today. Update it whenever those facts change: a new
 * processor, a new profile field, or a new cookie (tests/public-seo-legal.test.cjs scans the source
 * for cookies and fails when one is missing from SITE_COOKIES).
 */
export const LEGAL_PAGES_PUBLIC = false
export const CONTACT_EMAIL = "hello@out-class.net"
export const CONTACT_HREF = `mailto:${CONTACT_EMAIL}`
/**
 * Placeholders (owner, 2026-11-22: the Terms and Privacy Policy are not finished). While LEGAL_PAGES_PUBLIC
 * is off, /terms and /privacy show a clearly marked placeholder instead of a 404, so sign-up, the footer,
 * Settings and the mobile app can link to them. The drafts below stay unpublished; /cookies and /legal stay 404.
 * The placeholders make no legal promises: replace them by turning LEGAL_PAGES_PUBLIC on after counsel review.
 */
export type LegalPlaceholder = { title: string; summary: string }
export const legalPlaceholders: Record<"terms" | "privacy", LegalPlaceholder> = {
  terms: { title: "Terms of Service", summary: "Placeholder. The OutClass Terms of Service are still being written and are not in effect yet. This page will show them once they are published." },
  privacy: { title: "Privacy Policy", summary: "Placeholder. The OutClass Privacy Policy is still being written. This page will show it once it is published." },
}
const COMPANY = LEGAL_ORGANIZATION_NAME
const SERVICE = "OutClass"

/** Every value counsel or the owner must supply. Bracketed so an unfilled one is obvious on the page. */
export const LEGAL_PLACEHOLDERS = {
  effectiveDate: "[effective date]",
  mailingAddress: "[mailing address: set OUTCLASS_POSTAL_ADDRESS]",
} as const
/** How the company is described everywhere (About, FAQ, /universities and the policies say the same). */
const ENTITY_DESCRIPTION = "a Virginia limited liability company"
export const LEGAL_EFFECTIVE_DATE = LEGAL_PLACEHOLDERS.effectiveDate
/** Promise in Privacy §8 and §12: deletion and other privacy requests are finished within this many days of the request. */
export const DELETION_COMPLETION_DAYS = 45

/**
 * The DMCA designated agent, as filed with the U.S. Copyright Office (registration DMCA-1087353, owner 2026-11-24).
 * 17 U.S.C. § 512(c)(2) requires the agent's name, address, phone number and email to be public on the site;
 * /copyright shows them, and the Terms and /legal repeat them. Every value must match the Copyright Office
 * filing: change one here only together with the filing.
 * A value still in [brackets] is not decided yet; tests/copyright-page.test.cjs fails until none is left.
 */
export const DMCA_AGENT = {
  name: "Copyright Agent",
  serviceProvider: COMPANY,
  addressLines: ["301 15th St NW, Apt 1005", "Charlottesville, VA 22903"] as readonly string[],
  phone: "240-812-1683",
  email: CONTACT_EMAIL,
} as const
export const DMCA_AGENT_ADDRESS = DMCA_AGENT.addressLines.join(", ")
const dmcaPhoneDigits = DMCA_AGENT.phone.replace(/\D/g, "")
/** A tel: link for a 10-digit U.S. number, or null while the number is not set. */
export const DMCA_AGENT_PHONE_HREF: string | null = dmcaPhoneDigits.length === 10 ? `tel:+1${dmcaPhoneDigits}` : null
/** True once every agent detail is filled in (no [bracketed] placeholder left). */
export const DMCA_AGENT_COMPLETE = ![DMCA_AGENT.name, DMCA_AGENT.phone, DMCA_AGENT.email, ...DMCA_AGENT.addressLines].some(value => /\[|\]/.test(value))
export const DMCA_AGENT_EMAIL_HREF = `mailto:${DMCA_AGENT.email}`
/** The public page with the agent's details and the notice and counter-notice steps. */
export const COPYRIGHT_PAGE_PATH = "/copyright"

export type LegalSection = { heading: string; paragraphs?: string[]; list?: string[] }
export type LegalDocument = { title: string; summary: string; sections: LegalSection[] }

/** Every cookie OutClass sets, by exact name or name pattern. Keep in step with the code (a test scans it). */
export type SiteCookie = { name: string; category: "Essential" | "Preference"; setBy: "Server" | "Browser"; duration: string; purpose: string; who: string }
export const SITE_COOKIES: SiteCookie[] = [
  { name: "sb-<project>-auth-token (and numbered parts .0, .1, and -code-verifier)", category: "Essential", setBy: "Server", duration: "Session, refreshed while you stay signed in", purpose: "Keeps you signed in and secures your session (set through our authentication provider, Supabase).", who: "Signed-in users" },
  { name: "oc-outlook-busy", category: "Essential", setBy: "Server", duration: "10 minutes", purpose: "Protects the Outlook calendar connection against forgery while you import busy times; deleted when the import finishes.", who: "Users who import Outlook busy times" },
  { name: "outclass-demo-session", category: "Essential", setBy: "Server", duration: "8 hours", purpose: "Marks a read-only demonstration session so it can never write real data.", who: "Approved demo users" },
  { name: "outclass-platform-view", category: "Essential", setBy: "Server", duration: "Until the support view is exited", purpose: "Marks an audited, read-only support view by OutClass staff.", who: "OutClass staff only" },
  { name: "outclass-admin-elevation", category: "Essential", setBy: "Server", duration: "Session", purpose: "Records that an OutClass administrator completed password and multi-factor verification.", who: "OutClass staff only" },
  { name: "outclass-admin-challenge", category: "Essential", setBy: "Server", duration: "5 minutes", purpose: "Holds a pending administrator verification challenge.", who: "OutClass staff only" },
  { name: "outclass-landing-audience", category: "Preference", setBy: "Browser", duration: "1 year", purpose: "Remembers whether our homepage shows the student or the club leader view.", who: "Visitors who choose a view" },
  { name: "oc-campus-notice-<id>", category: "Preference", setBy: "Browser", duration: "Until the browser closes", purpose: "Remembers that you dismissed a campus notice, so it does not reappear.", who: "Visitors who dismiss a notice" },
]
const cookieLine = (c: SiteCookie) => `${c.name} (${c.category.toLowerCase()}; ${c.duration.toLowerCase()}): ${c.purpose} Used for: ${c.who.toLowerCase()}.`

/** Service providers that process personal information for us. Verified against the code. */
const PROCESSORS = [
  "Supabase: authentication, sign-in sessions, our database and file storage (resumés, photos, flyers, club images, task submissions and application attachments).",
  "Vercel: website hosting and server logs, Vercel Web Analytics (aggregate page views, without cookies) and Vercel Speed Insights (page performance measurements).",
  "Resend: delivery of email, including sign-in codes, invitations, notifications and digests.",
  "Sentry: error reports from our servers and your browser, used to find and fix faults. We remove request bodies, cookies, headers, query strings, console output and anything you type before a report is sent, and we do not record sessions.",
  "Microsoft: if you choose Microsoft sign-in, Microsoft confirms your university account. If you choose to import Outlook busy times, Microsoft returns only the start, end and free/busy status of your calendar events for the week you select; we do not read event titles or attendees and do not store your Microsoft access token.",
  "Cloudflare: Cloudflare Turnstile checks that sign-up, sign-in, password recovery and school-request forms are used by a person rather than an automated program. Turnstile receives technical information about your browser and device.",
  "Typesense (when enabled): search of the public club directory. It receives only public club information, never applicant or profile data.",
  "GitHub: images in our emails (such as our logo) are served from GitHub, which receives your IP address and email client details when your email client loads them.",
  "Expo, Apple and Google: if you turn on push notifications in the OutClass app, Expo's push service relays each notification (its title, a short summary and the page it opens) to Apple Push Notification service or Google Firebase Cloud Messaging, which deliver it to your device. They receive your device's push token, not your name or email address.",
  "Browser push services: if you turn on notifications in your web browser, the browser's vendor (for example Google, Apple or Mozilla) delivers them. The notification content is encrypted so the vendor cannot read it.",
]

export const privacyPolicy: LegalDocument = {
  title: "Privacy Policy",
  summary: `This Privacy Policy explains how ${COMPANY} collects, uses, discloses and protects personal information in connection with ${SERVICE}.`,
  sections: [
    { heading: "1. Who we are and scope", paragraphs: [
      `${SERVICE} is operated by ${COMPANY}, ${ENTITY_DESCRIPTION} ("${SERVICE}", "we", "us" or "our"). Our contact details and mailing address are on our Legal page (/legal). This Privacy Policy applies to personal information we process when you visit our websites, create an account, receive our emails, or use the ${SERVICE} platform and related services (together, the "Services").`,
      `${SERVICE} is independent. It is not an official service of the University of Virginia or any other institution and is not owned, sponsored or endorsed by any university. Student organizations ("Clubs") that use ${SERVICE} are responsible for their own recruiting decisions and for how their authorized members use information made available to them through the Services.`,
    ] },
    { heading: "2. Information we collect", paragraphs: ["We collect the following categories of personal information. Fields marked optional in the product are optional: you can leave them blank, and a blank field is never shared."], list: [
      "Account information: your name, your university email address, your university computing ID, sign-in credentials (passwords are stored by our authentication provider in hashed form) and, if you use Microsoft sign-in, the identifiers your university account provides.",
      "Profile information you provide: major, expected graduation year, a phone number and, if you choose to add them, a photograph (headshot), a resumé, a LinkedIn profile link, a short bio, prior experience, high school, transfer-student status, scholar program, gender, pronouns, grade point average (GPA), SAT score and ACT composite and section scores. GPA and test scores are self-reported; we do not obtain them from your university or a testing agency.",
      "Optional interests you choose in the club-interest survey, used only to suggest clubs to you; clubs cannot see them.",
      "If you tell us when you graduate, optionally where you are going to work and your role or title, and your choices about sharing them with your former clubs.",
      "Application information: answers, files and other materials you submit to a Club, interview availability and bookings, offer responses, and the status of your applications.",
      "Recruiting records created by Clubs: interview schedules, evaluations, notes, comments on resumés, scores, votes and decisions recorded by a Club's authorized members about applications submitted to that Club.",
      "Club and membership information: memberships and roles, Club profiles, events, RSVPs and saved events, announcements, messages between you and a Club, tasks and task submissions, meeting attendance recorded by QR check-in, and participation in live voting.",
      "Calendar information: availability you enter, and if you choose to import them, the busy times from your Outlook calendar for a selected week. If you subscribe to your OutClass calendar feed, we issue a private feed link that you can reset.",
      "Communications: messages and requests you send to us or through the Services, including school requests submitted through our website, and records of the emails we send you and your email preferences.",
      "Issue reports and feedback: when you report an issue or send feedback, your message is stored with the page you were on, your browser and device type, screen size, the app version and any screenshot you choose to attach.",
      "Technical and usage information: IP address, browser and device information, pages viewed, performance measurements, error reports (including crash reports from the OutClass app) and security logs collected automatically when you use the Services.",
      "Notification tokens: if you turn on push notifications on a phone or in a browser, the push token or subscription that lets us deliver them, and which device or browser it belongs to. Turning notifications off, or deleting your account, removes it.",
    ] },
    { heading: "3. How we use personal information", paragraphs: ["We use personal information to:"], list: [
      "provide, operate and maintain the Services, including creating and managing your account and profile;",
      "submit your applications to the Clubs you choose and enable those Clubs to review applications, schedule interviews, record evaluations and decisions and manage their members;",
      "send service communications, such as sign-in codes, invitations, interview confirmations, decision notices, Club announcements and, if you choose, daily digests;",
      "secure the Services, verify identity and university affiliation, prevent fraud, spam and misuse, and enforce our Terms of Service;",
      "measure, troubleshoot and improve the performance and reliability of the Services; and",
      "comply with legal obligations and respond to lawful requests.",
    ] },
    { heading: "4. What Clubs see", paragraphs: [
      "When you apply to or join a Club, that Club's authorized members can see the information needed to run its recruiting and membership, and nothing about your applications to other Clubs. Specifically:",
    ], list: [
      `Profile fields: your name, photo, major, academic year, GPA, SAT and ACT scores, experience, resumé and LinkedIn link, but only the fields the Club has chosen to show its reviewers and only fields you filled in. Reviewers see your profile as it is now, so a resumé you replace after applying is the one they see. A Club may set minimum GPA or test-score requirements, or require attendance at one of its recruiting events, and use them to flag applications submitted to it. A member of the Club, not ${SERVICE}, decides what happens to a flagged application.`,
      "Your phone number is required to submit an application. It is shown only to a Club that accepts you, and only to the members of that Club who manage its decisions, so they can call you about the offer. Reviewers and interviewers do not see it. We do not use it to send text messages.",
      "Gender is shown only in rounds where the Club has explicitly turned it on. In anonymous review rounds, your name and photo are hidden from reviewers.",
      "Your application answers and files for that Club, your interview bookings, and your attendance at that Club's events and meetings.",
      "Your university email address and computing ID, in the Club's member roster and in applicant lists that its leaders export for their records.",
      "Evaluations, notes, scores and votes are visible to the Club's members according to the roles the Club assigns. They are not shown to applicants.",
      "After you graduate, your name, university email address, employer, role and graduation year are shown to the current members of the Clubs you were a member of, in each Club's alumni list, unless you turn off \"Show me in my clubs' alumni list\" in your profile. Your phone number is not shown there.",
      "If you add an employer, its name (without your name or any other detail about you) is added to the public \"Where members go\" list on the profile of each Club you were a member of, once per Club, unless you turn sharing off. In a small Club, members may be able to tell who it is. A Club's leaders can edit or remove entries on that list. Changing your employer later updates your profile and the alumni list only, and turning sharing off later does not remove a name already listed.",
    ] },
    { heading: "5. How we disclose personal information", paragraphs: ["We do not sell personal information and we do not share it for cross-context behavioral advertising. We disclose personal information only as follows:"], list: [
      "To Clubs you apply to or join, as described in section 4.",
      "To service providers that process information on our behalf under contractual obligations. They are listed in section 6.",
      "To OutClass staff who need it to support the Services; staff access to Club workspaces is read-only, verified and recorded in an audit log.",
      "To comply with law, regulation, legal process or an enforceable governmental request, or to protect the rights, property or safety of our users, the public or us.",
      "In connection with a merger, acquisition, financing or sale of all or part of our business, subject to this Privacy Policy.",
      "With your consent or at your direction.",
    ] },
    { heading: "6. Service providers", paragraphs: ["We use these service providers (processors). Each receives only what it needs to provide its service to us."], list: PROCESSORS },
    { heading: "7. Cookies, analytics and Do Not Track", paragraphs: [
      "We use cookies that are strictly necessary to sign you in, secure your session and operate the Services, and two preference cookies (the homepage view you chose and a dismissed campus notice). We also use browser storage for interface preferences and unsaved drafts. We do not use advertising or cross-site tracking cookies, and our analytics do not use cookies. Our Cookie Policy (/cookies) lists every cookie.",
      "Do Not Track: some browsers send a \"Do Not Track\" signal. There is no common standard for responding to it, so the Services do not change their behavior when they receive one. Because we do not track you across other websites or allow third parties to do so through the Services, there is no cross-site tracking for the signal to stop.",
    ] },
    { heading: "8. Retention and account deletion", paragraphs: [
      "We keep personal information while your account is active and as long as needed to provide the Services. You can turn off optional features, remove optional profile fields and replace your resumé or photo at any time.",
      `When you ask to delete your account, you have ${ACCOUNT_DELETION_GRACE_DAYS} days to cancel. After that we delete your profile, resumé, photo, files, applications still in progress, private messages with Clubs, saved clubs and events, availability, notification settings and push tokens, and we replace your name and email address on the records we keep with an anonymized placeholder. We complete deletion within ${DELETION_COMPLETION_DAYS} days of your request.`,
      "We keep the following records, linked only to that anonymized placeholder: for applications a Club has already decided, the Club's own review notes and its decision (your answers are removed); decision letters and interview copies of your resumé that the Club already holds; content you created for a Club as one of its members, such as announcements, messages sent on the Club's behalf and reviewer notes; event attendance; audit and security logs; content reports; and a record of which versions of our Terms and this Privacy Policy you accepted and when. We also keep your university identifier (such as your computing ID) linked to that placeholder, so the same university account cannot be used to take over those records. An employer name you added to a Club's \"Where members go\" list stays on that list because it does not identify you.",
      "Copies in our service providers' backups are deleted as those backups expire on the providers' regular schedules, and providers keep logs and error reports for limited periods under their own retention schedules. We may also keep information where the law requires it, or as needed to resolve disputes and enforce our agreements.",
    ] },
    { heading: "9. Security", paragraphs: [
      "We use administrative, technical and physical safeguards designed to protect personal information, including access controls that limit Club data to that Club's authorized members, encryption in transit, and verified, logged staff access. No method of transmission or storage is completely secure, and we cannot guarantee absolute security.",
      "If a security incident affects your personal information, we will notify you and the relevant authorities as required by applicable law.",
    ] },
    { heading: "10. Where we process information", paragraphs: [
      `${COMPANY} is based in the United States, and we and our service providers process personal information in the United States. Some service providers may also process it in other countries where they operate. If you use the Services from outside the United States, you understand that your information will be transferred to and processed in the United States, where data protection laws may differ from those in your country.`,
    ] },
    { heading: "11. Your choices and rights", paragraphs: [
      "You have the following rights, which we honor for every user regardless of where you live:",
    ], list: [
      `Access: you can see your profile in the Services at any time, and you can ask us for a copy of the personal information we hold about you by emailing ${CONTACT_EMAIL}.`,
      "Correction: you can edit your profile in the Services, or ask us to correct information you cannot edit yourself.",
      `Deletion: you can delete your account in Settings, under Account & Security, on the website or in the OutClass app, or ask us by emailing ${CONTACT_EMAIL}. Deletion follows the steps and exceptions in section 8, including the ${ACCOUNT_DELETION_GRACE_DAYS}-day period in which you can cancel. It does not remove copies of application materials that a Club has exported into its own records outside the Services.`,
      `Export: you can ask for a copy of your profile and application information in a commonly used, machine-readable format by emailing ${CONTACT_EMAIL}.`,
      "Email choices: you can turn off optional email, such as Club announcements, task reminders and daily digests, in your email preferences or with the unsubscribe link in those emails. Unsubscribing does not stop email about your applications, decisions and interviews, which you can manage separately in your preferences, or emails needed to operate your account, such as sign-in codes and security notices.",
    ] },
    { heading: "12. How we handle requests and appeals", paragraphs: [
      `We may need to verify your identity before acting on a request, usually by confirming control of your university email address. We respond within the time required by applicable law, and in any case within ${DELETION_COMPLETION_DAYS} days. We will not discriminate against you for exercising your rights.`,
      `If we decline your request, in whole or in part, we will tell you why. You can appeal by replying to our decision or by emailing ${CONTACT_EMAIL} with "Privacy appeal" in the subject line. We will answer your appeal within 60 days and explain the outcome. If we deny your appeal, you may contact your state attorney general (for Virginia residents, the Office of the Attorney General of Virginia).`,
    ] },
    { heading: "13. Your California privacy rights", paragraphs: [
      "California residents may have additional rights under California law. If the California Consumer Privacy Act (CCPA) applies to us, you have the right to know what personal information we collect, use and disclose; to delete it; to correct it; to opt out of its sale or sharing for cross-context behavioral advertising; and to limit our use of sensitive personal information. We do not sell or share personal information, and we use sensitive personal information (such as your account credentials) only to provide the Services. You will not be treated differently for exercising these rights.",
      `To make a request, email ${CONTACT_EMAIL}. You may use an authorized agent; we will ask the agent for proof of your permission and may ask you to verify your identity directly. In the past 12 months we collected the categories of personal information described in section 2 (identifiers; education and professional information you provide; characteristics you choose to provide, such as gender; internet and network activity; and account log-in credentials) from you, from Clubs and from your devices, for the purposes in section 3, and disclosed them for business purposes to the recipients in sections 4 to 6. We keep them as described in section 8.`,
      "Under California's \"Shine the Light\" law, we do not disclose personal information to third parties for their own direct marketing purposes.",
    ] },
    { heading: "14. Other U.S. state privacy laws", paragraphs: [
      "Residents of Virginia, Colorado, Connecticut and other states with comprehensive privacy laws may have rights similar to those in sections 11 and 13, including the right to appeal described in section 12. Whether or not those laws apply to us, we offer the rights in section 11 to every user. We do not sell personal information, use it for targeted advertising, or use it for profiling that produces legal or similarly significant effects.",
    ] },
    { heading: "15. Students and education records", paragraphs: [
      `${SERVICE} is offered directly to students and student organizations and is not operated on behalf of a university. We do not receive records from university systems. Information you provide to ${SERVICE} is governed by this Privacy Policy and is not an education record maintained by your institution.`,
    ] },
    { heading: "16. Children and students under 18", paragraphs: [
      "The Services are intended for college and university students and are not directed to children under 13. We do not knowingly collect personal information from children under 13. If you believe a child under 13 has given us personal information, contact us and we will delete it.",
      "Some students are under 18 when they start college. They may use the Services only as described in section 2 of our Terms of Service, and a parent or legal guardian may contact us to exercise the rights in section 11 on their behalf.",
    ] },
    { heading: "17. Changes and effective date", paragraphs: [`This Privacy Policy is effective as of ${LEGAL_EFFECTIVE_DATE}. We may update it from time to time and will post the updated version with a new effective date. If a change is material, we will notify you through the Services or by email and ask you to review the updated policy before you continue using the Services. We will not use personal information we already hold in a materially different way without your consent.`] },
    { heading: "18. Contact", paragraphs: [`Questions and requests about this Privacy Policy: ${CONTACT_EMAIL}, or by mail to ${COMPANY} at the address on our Legal page (/legal).`] },
  ],
}

export const termsOfService: LegalDocument = {
  title: "Terms of Service",
  summary: `These Terms of Service govern your access to and use of ${SERVICE}, operated by ${COMPANY}.`,
  sections: [
    { heading: "1. Agreement", paragraphs: [
      `These Terms of Service (the "Terms") are a binding agreement between you and ${COMPANY} ("${SERVICE}", "we", "us" or "our") governing your use of our websites, platform and related services (the "Services"). By creating an account, accepting these Terms when asked, or using the Services, you agree to these Terms and acknowledge our Privacy Policy. If you do not agree, do not use the Services. If you use the Services on behalf of a student organization, you represent that you are authorized to accept these Terms for it.`,
      "IMPORTANT: SECTION 21 CONTAINS AN ARBITRATION AGREEMENT AND A CLASS ACTION WAIVER. EXCEPT FOR THE CLAIMS IT EXCLUDES, AND UNLESS YOU OPT OUT WITHIN 30 DAYS AS IT DESCRIBES, DISPUTES BETWEEN YOU AND US WILL BE RESOLVED BY BINDING INDIVIDUAL ARBITRATION, AND YOU WAIVE THE RIGHT TO A JURY TRIAL AND TO TAKE PART IN A CLASS ACTION.",
    ] },
    { heading: "2. Eligibility and accounts", paragraphs: [
      "The Services are available to current students of participating colleges and universities who sign up with an email address issued by their institution (at launch, the University of Virginia and @virginia.edu addresses), and to people a participating Club or OutClass invites. You may not use the Services if we have previously terminated your account.",
      "You must be at least 13 years old. If you are under 18 (for example, a first-year student aged 17), you may use the Services only if you are enrolled at a participating institution and your parent or legal guardian has reviewed these Terms and agrees to them on your behalf. By using the Services while under 18, you confirm that this is the case. A parent or legal guardian who agrees on your behalf is responsible for your use of the Services.",
      "You must provide accurate information and keep it current, and you may have only one account. You are responsible for safeguarding your sign-in credentials and for all activity under your account. Notify us promptly of any unauthorized use.",
    ] },
    { heading: "3. Clubs and recruiting", paragraphs: [
      "Student organizations (\"Clubs\") use the Services to publish profiles, accept applications, schedule interviews, evaluate applicants and manage members. Each Club independently determines its own recruiting criteria, process and decisions. We do not guarantee admission to any Club, the accuracy of any Club's content, or any outcome of a recruiting process. Statistics marked \"Club-reported\" are provided by the Club.",
      "Club leaders and members who access applicant information may use it only for their Club's recruiting and membership purposes, must keep it confidential, and must comply with these Terms, applicable law and their institution's policies.",
      "If you lead or manage a Club, you are responsible for whom you give access to the Club's workspace and for removing access when someone leaves the Club or no longer needs it. You must run recruiting in line with your institution's policies, including its non-discrimination and anti-hazing policies, and keep the information your Club publishes, including statistics marked \"Club-reported\", accurate. Applicant information you export from the Services stays subject to these Terms, and you must delete it when your Club no longer needs it for recruiting or membership.",
    ] },
    { heading: "4. Your content", paragraphs: [
      "You retain ownership of the content you submit to the Services, such as your profile, applications, resumé, photos, flyers and Club content (\"Your Content\"). You grant us a worldwide, non-exclusive, royalty-free license to host, store, reproduce, display and transmit Your Content solely to operate, secure and improve the Services, including sharing your applications with the Clubs you choose and displaying Club content to the audiences the Club selects.",
      "You represent that you own or have the rights necessary to submit Your Content, including the rights to any photographs, logos or artwork and the permission of any identifiable person shown, and that it is accurate and does not violate any law or the rights of others.",
    ] },
    { heading: "5. Acceptable use", paragraphs: ["You agree not to:"], list: [
      "access or attempt to access accounts, applications, Club workspaces or data you are not authorized to access, or share your account;",
      "misuse, disclose or retain applicant or member information beyond your Club's legitimate purposes;",
      "submit false, misleading, infringing, harassing, threatening, hateful, sexually explicit, discriminatory or unlawful content, or impersonate any person, Club or institution;",
      "use the Services to send spam or unsolicited promotions, or to collect other users' contact information;",
      "upload malicious code, or interfere with or disrupt the Services, circumvent security, rate limits or access controls;",
      "scrape, crawl or harvest data from the Services by automated means, or reverse engineer the Services except as permitted by law; or",
      "use the Services in violation of any applicable law or your institution's policies.",
    ] },
    { heading: "6. Reporting content", paragraphs: [
      `If you see content on ${SERVICE} that breaks these Terms, infringes your rights, or puts someone at risk, report it to ${CONTACT_EMAIL} with a link to or description of the content and why you are reporting it. We review reports promptly and may contact the Club or user involved. If you believe someone is in immediate danger, contact local emergency services first. Copyright complaints follow the process in section 8.`,
    ] },
    { heading: "7. Content removal", paragraphs: [
      "We may, without prior notice, remove or restrict access to any content, or decline to publish an event or flyer, if we reasonably believe it violates these Terms or the law, infringes someone's rights, or could harm users or the Services. Clubs may moderate content within their own workspace. Where reasonable we will tell the person who posted the content what was removed and why, and they may ask us to reconsider by writing to " + CONTACT_EMAIL + ". We are not obligated to monitor content and are not responsible for content posted by users or Clubs.",
    ] },
    { heading: "8. Copyright and DMCA notices", paragraphs: [
      "We respect intellectual property rights and respond to notices of alleged copyright infringement under the Digital Millennium Copyright Act (17 U.S.C. § 512). If you believe content on the Services infringes your copyright, send a written notice to our designated agent that includes: (a) your physical or electronic signature; (b) identification of the copyrighted work; (c) identification of the material you claim is infringing and information reasonably sufficient for us to locate it, such as a link; (d) your name, address, telephone number and email address; (e) a statement that you have a good-faith belief that the use is not authorized by the copyright owner, its agent or the law; and (f) a statement, under penalty of perjury, that the information in your notice is accurate and that you are the copyright owner or authorized to act on its behalf.",
      `Designated agent: ${DMCA_AGENT.name}, ${COMPANY}, ${DMCA_AGENT_ADDRESS}; telephone ${DMCA_AGENT.phone}; email ${DMCA_AGENT.email}. The same details and steps are on our Copyright page (${COPYRIGHT_PAGE_PATH}).`,
      "When we receive a valid notice we will remove or disable access to the material and notify the person who posted it. If you believe material was removed by mistake or misidentification, you may send our designated agent a counter-notice that includes your signature, identification of the removed material and its former location, a statement under penalty of perjury that you have a good-faith belief it was removed by mistake or misidentification, and your name, address and telephone number with your consent to the jurisdiction of the federal court for your district (or, if you are outside the United States, any district in which we may be found) and to accept service from the person who sent the notice. We may restore the material in 10 to 14 business days unless the complainant tells us it has filed a court action.",
      "We will terminate, in appropriate circumstances, the accounts of users who are repeat infringers. Sending a knowingly false notice or counter-notice may make you liable for damages.",
    ] },
    { heading: "9. Our intellectual property", paragraphs: [`The Services, including software, design, text and graphics (excluding Your Content and Club content), are owned by ${COMPANY} or its licensors and are protected by intellectual property laws. We grant you a limited, revocable, non-transferable license to use the Services in accordance with these Terms. ${SERVICE} names and logos may not be used without our prior written permission.`] },
    { heading: "10. Feedback", paragraphs: ["If you send us ideas, suggestions or issue reports, we may use them to improve the Services without restriction or payment to you. We are not required to use them or to keep them confidential, except that personal information in them is handled under our Privacy Policy."] },
    { heading: "11. Communications", paragraphs: [
      "By creating an account, you agree that we may send you email about your account and the Services, including sign-in codes, security notices, application and interview updates, decisions, invitations and messages from Clubs you apply to or join. You can turn off optional email, such as Club announcements and daily digests, in your email preferences; email needed to operate your account and your applications continues while your account is open.",
      "Push notifications on your phone or in your browser are optional and you can turn them off at any time. We do not send text messages. A Club that accepts you may phone you about its offer using the number on your profile.",
    ] },
    { heading: "12. Third-party services", paragraphs: [`Some features connect to services we do not control, such as Microsoft sign-in and Outlook calendar import, and app stores and push notification services. Your use of those services is governed by their own terms and privacy policies, and ${COMPANY} is not responsible for them. Links to other websites are provided for convenience only.`] },
    { heading: "13. Mobile apps", paragraphs: [
      `If you download the ${SERVICE} app from the Apple App Store or Google Play, these Terms apply to it, together with the store's own terms of use. You may use the app only on devices you own or control.`,
      `For the iOS app: these Terms are between you and ${COMPANY}, not Apple Inc. ("Apple"). We, not Apple, are solely responsible for the app and its content, maintenance, support, any product warranties that cannot be disclaimed under law, and any claims about it, including product liability claims, claims that it fails to meet legal or regulatory requirements, consumer protection or privacy claims, and claims that it infringes a third party's intellectual property. Apple has no obligation to provide maintenance or support for the app. To the extent permitted by law, Apple has no other warranty obligation for the app. You represent that you are not located in a country subject to a U.S. Government embargo or designated as a \"terrorist supporting\" country, and that you are not on any U.S. Government list of prohibited or restricted parties. Apple and its subsidiaries are third-party beneficiaries of these Terms and may enforce them against you as they relate to the iOS app.`,
    ] },
    { heading: "14. Fees", paragraphs: ["The Services are currently free for students and Clubs. If we introduce fees for any part of the Services, we will tell you in advance, and you will not be charged unless you agree to pay them."] },
    { heading: "15. Independence", paragraphs: [`${SERVICE} is not an official service of the University of Virginia or any other institution and is not owned, sponsored or endorsed by any university. University names are used only to identify the campus communities the Services support.`] },
    { heading: "16. Changes to the Services", paragraphs: ["We may add, change, suspend or discontinue features of the Services, temporarily or permanently. If we discontinue a feature in a way that materially affects you, we will try to give you reasonable notice and a chance to request a copy of your information. The Services may sometimes be unavailable for maintenance or for reasons outside our control."] },
    { heading: "17. Suspension and termination", paragraphs: ["You may stop using the Services at any time and may delete your account as described in our Privacy Policy. We may suspend or terminate your access, or a Club's workspace, if we reasonably believe you have violated these Terms, to protect users or the Services, or as required by law. Where reasonable we will tell you why and give you a chance to respond. Sections that by their nature should survive termination will survive, including sections 4, 9, 10 and 18 to 23."] },
    { heading: "18. Disclaimers", paragraphs: [`THE SERVICES ARE PROVIDED "AS IS" AND "AS AVAILABLE." TO THE FULLEST EXTENT PERMITTED BY LAW, ${COMPANY.toUpperCase()} DISCLAIMS ALL WARRANTIES, EXPRESS OR IMPLIED, INCLUDING WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE AND NON-INFRINGEMENT, AND ANY WARRANTY THAT THE SERVICES WILL BE UNINTERRUPTED, SECURE OR ERROR-FREE. WE ARE NOT RESPONSIBLE FOR ANY CLUB'S RECRUITING DECISIONS OR CONDUCT.`] },
    { heading: "19. Limitation of liability", paragraphs: [
      `TO THE FULLEST EXTENT PERMITTED BY LAW, ${COMPANY.toUpperCase()} WILL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL OR PUNITIVE DAMAGES, OR ANY LOSS OF DATA, OPPORTUNITY OR GOODWILL, ARISING FROM OR RELATED TO THE SERVICES OR ANY CLUB'S DECISIONS. OUR TOTAL LIABILITY FOR ANY CLAIM RELATING TO THE SERVICES WILL NOT EXCEED ONE HUNDRED U.S. DOLLARS (US $100).`,
      "SOME JURISDICTIONS DO NOT ALLOW THE EXCLUSION OR LIMITATION OF CERTAIN DAMAGES, SO SOME OF THESE LIMITATIONS MAY NOT APPLY TO YOU. NOTHING IN THESE TERMS LIMITS LIABILITY THAT CANNOT BE LIMITED UNDER APPLICABLE LAW, SUCH AS LIABILITY FOR FRAUD OR FOR GROSS NEGLIGENCE OR WILLFUL MISCONDUCT.",
    ] },
    { heading: "20. Indemnification", paragraphs: [`To the extent permitted by law, you agree to indemnify and hold harmless ${COMPANY} from claims, losses and expenses (including reasonable attorneys' fees) arising from Your Content, your misuse of the Services, your violation of these Terms or, if you manage a Club, your Club's use of applicant or member information in violation of these Terms.`] },
    { heading: "21. Dispute resolution, arbitration and class action waiver", paragraphs: [
      `Informal resolution. Before starting an arbitration or court case against the other, you and ${COMPANY} each agree to try to resolve the dispute informally. Send a written notice by email (to ${CONTACT_EMAIL} if you are writing to us, or to your account email address if we are writing to you) with your name, a description of the dispute and the outcome you want. If the dispute is not resolved within 30 days after the notice is received, either of us may start a proceeding as described below. Any deadline for bringing a claim is paused during those 30 days.`,
      "Agreement to arbitrate. Except for the claims excluded below, you and we agree that any dispute, claim or controversy arising out of or relating to these Terms, the Services or your relationship with us, whether based on contract, statute, tort or any other legal theory, will be resolved by final and binding individual arbitration rather than in court. The Federal Arbitration Act governs the interpretation and enforcement of this section. The arbitrator, not a court, decides questions about the scope, validity and enforceability of this agreement to arbitrate, except that a court decides any question about the class action waiver below.",
      "Claims not covered. Either of us may instead (a) bring an individual claim in a small claims court that has jurisdiction, as long as it stays in that court and is brought only on an individual basis; and (b) ask a court for an injunction or other equitable relief to stop the infringement or misuse of intellectual property, or unauthorized access to the Services or to other users' data.",
      `How arbitration works. The American Arbitration Association (AAA) will administer the arbitration under its Consumer Arbitration Rules then in effect, which are available at www.adr.org, as modified by this section. A single arbitrator will decide the dispute. Unless you and we agree otherwise, any hearing will take place by video or phone, or in person in the county where you live. If your claim is for $10,000 or less, it will be decided on written submissions unless the arbitrator decides a hearing is needed. The arbitrator may award the same individual relief a court could award, including damages and injunctive or declaratory relief, but only in favor of the individual party seeking relief and only to the extent needed for that party's individual claim. The arbitrator's decision is final, and judgment on it may be entered in any court with jurisdiction.`,
      "Costs. For a claim you start, you pay no more in AAA filing fees than the filing fee you would pay to bring the claim in a court of general jurisdiction, and we pay the rest of the AAA's filing, administration and arbitrator fees. Each party pays its own attorneys' fees and costs unless the law or the arbitrator's award provides otherwise. If the arbitrator finds a claim was frivolous or brought for an improper purpose, the AAA rules on fees apply instead.",
      "CLASS ACTION WAIVER. YOU AND WE EACH AGREE TO BRING CLAIMS AGAINST THE OTHER ONLY IN AN INDIVIDUAL CAPACITY, AND NOT AS A PLAINTIFF OR CLASS MEMBER IN ANY CLASS, COLLECTIVE, CONSOLIDATED OR REPRESENTATIVE PROCEEDING, IN ARBITRATION OR IN COURT. The arbitrator may not combine more than one person's claims or preside over any form of class, collective or representative proceeding. If a court decides that this waiver cannot be enforced for a particular claim or request for relief (such as a request for public injunctive relief), that claim or request will be severed and decided by a court as described below, after the individual claims have been arbitrated, and will not be arbitrated on a class basis.",
      "Mass filings. If 25 or more similar demands for arbitration are filed against us, or by us, by or with the help of the same or coordinated counsel, the AAA's Mass Arbitration Supplementary Rules apply, and the demands may be administered in batches. This does not affect anyone's right to an individual decision on their own claim.",
      "JURY TRIAL WAIVER. TO THE EXTENT PERMITTED BY LAW, YOU AND WE WAIVE ANY RIGHT TO A JURY TRIAL FOR ANY DISPUTE THAT IS DECIDED IN COURT.",
      `Your right to opt out. You may opt out of this agreement to arbitrate by emailing ${CONTACT_EMAIL} within 30 days after you first accept these Terms, with the subject line "Arbitration opt-out" and your name and the email address of your account. Opting out does not affect any other part of these Terms, and it does not affect an arbitration agreement you made with us earlier. If you opt out, the class action waiver and jury trial waiver above still apply to the extent the law allows.`,
      "Changes to this section. If we change this section after you have accepted it, the change will not apply to a dispute you have already notified us of. You may reject a material change to this section by emailing us within 30 days after the change takes effect, in which case the previous version continues to apply to you.",
      "Governing law and courts. Apart from this section, which is governed by the Federal Arbitration Act, these Terms are governed by the laws of the Commonwealth of Virginia, without regard to its conflict-of-laws rules. Any claim that is not arbitrated, including a claim severed from arbitration and an opted-out claim, will be brought exclusively in the state or federal courts located in Virginia, and you and we consent to their jurisdiction. This section survives the end of your account and these Terms.",
    ] },
    { heading: "22. Changes to these Terms", paragraphs: [`These Terms are effective as of ${LEGAL_EFFECTIVE_DATE}. We may modify them and will post the updated Terms with a new effective date. If a change is material, we will notify you through the Services or by email and ask you to accept the updated Terms before you continue using the Services. Until you accept, you can still open your account settings to request a copy of your information or delete your account. Changes that are not material take effect when posted.`] },
    { heading: "23. General", paragraphs: [
      `These Terms and the Privacy Policy are the entire agreement between you and us regarding the Services. If any provision is unenforceable, the remaining provisions remain in effect. Our failure to enforce a provision is not a waiver. You may not assign these Terms without our consent; we may assign them in connection with a merger, acquisition or sale of assets. We are not liable for delays or failures caused by events beyond our reasonable control.`,
      `We may send you notices by email to your account address or through the Services. You can send notices to ${CONTACT_EMAIL} or by mail to ${COMPANY} at the address on our Legal page (/legal).`,
    ] },
  ],
}

export const cookiePolicy: LegalDocument = {
  title: "Cookie Policy",
  summary: `This Cookie Policy lists every cookie ${SERVICE} sets and why. All of them are first-party; none is used for advertising or cross-site tracking.`,
  sections: [
    { heading: "1. Essential cookies", paragraphs: ["These cookies are strictly necessary to sign you in, keep the Services secure and protect sign-in flows. The Services cannot work without them, so they cannot be switched off."], list: SITE_COOKIES.filter(c => c.category === "Essential").map(cookieLine) },
    { heading: "2. Preference cookies", paragraphs: ["These cookies remember a choice you made. Blocking them only means the choice is not remembered."], list: SITE_COOKIES.filter(c => c.category === "Preference").map(cookieLine) },
    { heading: "3. Analytics and other technologies", paragraphs: [
      "Vercel Web Analytics and Vercel Speed Insights measure aggregate page views and page performance without setting cookies. Error reports sent to Sentry do not use cookies, and we do not record sessions. Cloudflare Turnstile, when it runs on a sign-in or request form, may use its own technologies to tell people from automated programs; it is used only for security.",
      "We also use your browser's local and session storage for interface preferences (such as a chosen view), unsaved drafts and sign-in flows. This information stays on your device.",
    ] },
    { heading: "4. Your choices", paragraphs: ["You can block or delete cookies in your browser settings. If you block essential cookies you will not be able to sign in. We do not respond differently to Do Not Track signals; see our Privacy Policy (/privacy)."] },
    { heading: "5. Changes", paragraphs: [`This Cookie Policy is effective as of ${LEGAL_EFFECTIVE_DATE}. We update it whenever we add or change a cookie.`] },
  ],
}

/** Business details for /legal. The address comes from OUTCLASS_POSTAL_ADDRESS (server only). */
export function legalDetails(postalAddress: string | null | undefined): LegalDocument {
  const address = postalAddress?.trim() || LEGAL_PLACEHOLDERS.mailingAddress
  return {
    title: "Legal",
    summary: `Business details for ${SERVICE} and links to our policies.`,
    sections: [
      { heading: "Operator", list: [
        `${SERVICE} is operated by ${COMPANY}, ${ENTITY_DESCRIPTION}.`,
        `Mailing address: ${address}`,
        `Email: ${CONTACT_EMAIL}`,
      ] },
      { heading: "Policies", list: ["Privacy Policy: /privacy", "Terms of Service: /terms", "Cookie Policy: /cookies", `Copyright and DMCA notices: ${COPYRIGHT_PAGE_PATH}`] },
      { heading: "Reporting content", paragraphs: [`To report content that breaks our Terms, email ${CONTACT_EMAIL} (Terms section 6).`] },
      { heading: "Copyright agent", paragraphs: [`DMCA notices: ${DMCA_AGENT.name}, ${DMCA_AGENT_ADDRESS}; ${DMCA_AGENT.phone}; ${DMCA_AGENT.email} (see ${COPYRIGHT_PAGE_PATH} and Terms section 8).`] },
      { heading: "Independence", paragraphs: [`${SERVICE} is not an official service of the University of Virginia or any other institution and is not owned, sponsored or endorsed by any university.`] },
    ],
  }
}
