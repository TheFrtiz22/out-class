# Store screenshots

The App Store and Google Play screenshots show the real app running on made-up data. `server.mjs` answers the
app's API calls and sign-in from `content.ts`: no database, no real club or student, and no university named.

1. `node store-shots/server.mjs` (Node 22.18 or later).
2. Build a release version for a simulator that talks to it:
   `EXPO_PUBLIC_API_URL=http://localhost:4010 EXPO_PUBLIC_SUPABASE_URL=http://localhost:4010 EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=screenshots EXPO_PUBLIC_SENTRY_DSN=off`
   with `npx expo run:ios --configuration Release` or `npx expo run:android --variant release`. Never submit this build.
3. Set the clock to 9:41 with a full battery (`xcrun simctl status_bar <device> override`, or Android's demo mode).
4. `maestro --device <device> test store-shots/capture.yaml`, from the folder the pictures should go in. For the iPad, add `-e DEVICE=ipad`; for an open iPhone Duo, `-e DEVICE=duo-open`.
   Home greets by the device's own clock ("Still up?" at night), so give the simulator a time zone where it is morning.

5. `node store-shots/compose.cjs <raw folder> <output folder>` adds the captions and makes the Google Play banner.

Raw sizes: 6.9-inch iPhone (1320 x 2868), 13-inch iPad (2064 x 2752) and an Android phone (1080 x 2424).
`__tests__/render/store-shots.test.tsx` fails when a screen starts reading something `content.ts` does not have.
