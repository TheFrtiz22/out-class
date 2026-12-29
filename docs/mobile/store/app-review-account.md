# The store reviewer's account

Apple and Google must be able to sign in, and OutClass accounts are limited to school email addresses.
One exact address, `appreview@out-class.net`, is the exception (`lib/app-review.ts`):

- It works only in the app. The website refuses it.
- It works only while `OUTCLASS_APP_REVIEW=true` is set in Vercel production. Unset it and redeploy to shut it off.
- It belongs to its own "OutClass Demo University" with two fictional clubs, so the reviewer's lists
  and searches show no real club or student, and students' lists show no demo club.
- It cannot sign up, reset its password or use an email code. The owner sets its password in Supabase.

## Turning it on (owner, once this is merged and deployed)
1. Make sure `appreview@out-class.net` is a mailbox OutClass controls, because Supabase can email it.
2. In the Supabase SQL editor for production, run `prisma/setup_auth_trigger.sql`. It replaces the sign-up trigger
   with the same one plus this address.
3. Supabase → Authentication → Users → Add user: that email, a long generated password, "Auto confirm" on.
4. In the SQL editor, run `scripts/app-review/demo-school.sql`. Run it again on the day of every
   submission: check-in for the members meeting stays open for 21 days from then, and the public event moves to next week.
5. Vercel production: `OUTCLASS_APP_REVIEW=true`, then redeploy.
6. Sign in with it in the release build. Leave two-step sign-in off, or the reviewer is locked out.
7. Put the email and password in App Store Connect and Play Console only. Never commit the password.

## What the reviewer can try
- **As a student:** Explore → Demo Debate Society → apply and submit; RSVP to "Demo open practice"; report the club.
- **As a leader:** Demo Outdoors Club → Leader tools → show the check-in code for "Demo members meeting".
- **Account deletion:** Profile → Settings → Account & Security. If a reviewer requests it, cancel it or repeat steps 3 and 4.

Not in the demo data: a live vote, a bookable interview and a decision letter. Leave those out of the review notes, or add them from the demo club first.

## After approval
Keep the account for later updates, which are reviewed too. Between reviews, turn the switch off
and change the password in Supabase, because the stores have the old one. Before the next submission, put the new
password in both consoles and repeat steps 4 to 6.
