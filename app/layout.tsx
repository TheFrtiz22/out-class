import { SupportSessionSync } from "@/components/support-session-sync"
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as"
import { platformViewSession } from "@/utils/platform-view-as"
import { PlatformViewBanner } from "@/components/platform-view-banner"
import type React from "react"
import type { Metadata, Viewport } from "next"
import localFont from "next/font/local"
import { Analytics } from "@vercel/analytics/next"
import { SpeedInsights } from "@vercel/speed-insights/next"
import { WebVitalsReporter } from "@/components/web-vitals-reporter"
import { Toaster } from "@/components/ui/sonner"
import { ConfirmProvider } from "@/components/ui/confirm-dialog"
import "./globals.css"
import { RouteContent } from "@/components/route-content"
import { ServiceWorkerRegistration } from "@/components/service-worker-registration"
import { PWA_THEME_COLOR } from "@/lib/pwa"
import { SiteNotices } from "@/components/site-notices"
import { getSiteNotices } from "@/utils/site-settings"
import { DEFAULT_MAINTENANCE_NOTICE } from "@/lib/site-settings"
import { campusNoticeDismissKey } from "@/lib/campus-notice-dismiss"
import { SITE_URL, SITE_TITLE, SITE_DESCRIPTION, LEGAL_ORGANIZATION_NAME, privateRobots, socialDefaults } from "@/lib/seo"

// One Caslon family, with real variable weights and a real italic face.
// Let rendered text request its faces; root preloads also download unused italics.
const libreCaslonText = localFont({
  src: [
    { path: "./fonts/libre-caslon-text/libre-caslon-text-variable.woff2", weight: "400 700", style: "normal" },
    { path: "./fonts/libre-caslon-text/libre-caslon-text-italic-variable.woff2", weight: "400 700", style: "italic" },
  ],
  variable: "--font-libre-caslon-text",
  display: "swap",
  preload: false,
  fallback: ["serif"],
  // A size-adjusted local Times New Roman face stands in until Caslon arrives, so the swap barely moves text (CLS).
  adjustFontFallback: "Times New Roman",
})

// Local variable faces keep interface typography consistent without a build-time font fetch.
const sourceSans = localFont({
  src: [
    { path: "./fonts/source-sans-3/source-sans-3-upright.woff2", weight: "200 900", style: "normal" },
    { path: "./fonts/source-sans-3/source-sans-3-italic.woff2", weight: "200 900", style: "italic" },
  ],
  variable: "--font-source-sans-3",
  display: "swap",
  preload: false,
  fallback: ["Arial", "sans-serif"],
})

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", interactiveWidget: "resizes-content", themeColor: PWA_THEME_COLOR }

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: SITE_TITLE, template: "%s · OutClass" },
  // Every page inherits a social card unless it sets its own (public pages do, with their title).
  ...socialDefaults(),
  description: SITE_DESCRIPTION,
  applicationName: "OutClass",
  publisher: LEGAL_ORGANIZATION_NAME,
  // Public pages opt in explicitly; new product routes stay out of search by default.
  robots: privateRobots,
  manifest: "/manifest.webmanifest",
  // Home-screen launch on iOS. The apple-touch-icon link comes from app/apple-icon.tsx (180x180 PNG).
  appleWebApp: { capable: true, title: "OutClass", statusBarStyle: "default" },
  formatDetection: { telephone: false },
  verification: {
    google: process.env.GOOGLE_SITE_VERIFICATION || undefined,
    other: process.env.BING_SITE_VERIFICATION ? { "msvalidate.01": process.env.BING_SITE_VERIFICATION } : undefined,
  },
}

import { getSessionUser } from "@/utils/auth"
import { getCurrentUser } from "@/utils/current-user"
import { isUvaEmail } from "@/lib/auth"
import { cookies } from "next/headers"
import { CorkboardProvider } from "@/contexts/corkboard-context"
import { AuthProvider } from "@/contexts/auth-context"
import { OrganizationInvitationsProvider } from "@/contexts/organization-invitations-context"
import { canAccessDemo, DEMO_COOKIE } from "@/lib/demo/access"
import { prisma } from "@/utils/prisma"
import { readDemoTemplate } from "@/lib/demo/validate"
import { DemoDataProvider } from "@/contexts/demo-context"

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  // Cached (60 s + Admin-save tag); started first so it overlaps the identity reads below.
  const noticesRead = getSiteNotices()
  const cookieStore = await cookies()
  const viewSession = cookieStore.has(PLATFORM_VIEW_COOKIE) ? await platformViewSession().catch(() => null) : null
  const { data: { user }, error: authError } = await getSessionUser()
  const target = viewSession ? await prisma.user.findUnique({ where: { id: viewSession.targetUserId }, select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } }) : null
  const demoAllowed = !cookieStore.has(PLATFORM_VIEW_COOKIE) && canAccessDemo(authError || !user?.email_confirmed_at ? undefined : user.email)
  const demoEnabled = demoAllowed && cookieStore.get(DEMO_COOKIE)?.value === "1"
  const initialUser = !demoEnabled && (viewSession || !authError && user?.email_confirmed_at && user.email && isUvaEmail(user.email))
    ? await getCurrentUser().catch(() => null) : null
  let template
  if (demoEnabled) {
    try {
      const content = await prisma.platformContent.findUnique({ where: { key: "demo.seed" } })
      if (content) template = readDemoTemplate(content.value)
    } catch { /* Demo stays available with its bundled fictional dataset. */ }
  }

  const notices = await noticesRead
  const maintenanceNotice = notices.maintenanceNotice || (notices.maintenanceMode ? DEFAULT_MAINTENANCE_NOTICE : "")
  // A campus notice dismissed this browser session (session cookie) is skipped here, so it never flashes.
  const campusNotice = notices.campusNotice && cookieStore.get(campusNoticeDismissKey(notices.campusNotice))?.value !== "1" ? notices.campusNotice : ""

  return (
    <html lang="en" className={`${libreCaslonText.variable} ${sourceSans.variable}`}>
      <body className="font-sans antialiased">
        {cookieStore.has(PLATFORM_VIEW_COOKIE) && <PlatformViewBanner label={target ? `${target.studentProfile ? `${target.studentProfile.firstName} ${target.studentProfile.lastName} · ` : ""}${target.email}` : "Expired or unavailable session"} expiresAt={viewSession?.expiresAt.toISOString()} />}
        <SupportSessionSync marker={cookieStore.has(PLATFORM_VIEW_COOKIE)} sessionId={viewSession?.id ?? null} />
        <DemoDataProvider template={template} allowed={demoAllowed} enabled={demoEnabled} clearStaleSession={!demoAllowed && cookieStore.has(DEMO_COOKIE)}>
          <AuthProvider initialUser={initialUser} isImpersonating={cookieStore.has(PLATFORM_VIEW_COOKIE)} hasSession={!!initialUser || cookieStore.has(PLATFORM_VIEW_COOKIE)}>
            <OrganizationInvitationsProvider>
            <CorkboardProvider>
              {/* Site-wide notices sit in flow above every page. Only a verified support session (already
                  under the fixed view-as banner) omits them; a bare or stale view-as cookie does not. */}
              {!viewSession && <SiteNotices notices={{ campusNotice, maintenanceNotice }} offsetForSupportBanner={cookieStore.has(PLATFORM_VIEW_COOKIE)} />}
              <ConfirmProvider>
              <RouteContent style={cookieStore.has(PLATFORM_VIEW_COOKIE) ? { paddingTop: "var(--support-banner-height, 120px)" } : undefined}>{children}</RouteContent>
              </ConfirmProvider>
            </CorkboardProvider>
            </OrganizationInvitationsProvider>
          </AuthProvider>
          <Toaster />
          {process.env.VERCEL && <><Analytics /><SpeedInsights /></>}
          {process.env.NEXT_PUBLIC_SENTRY_DSN && <WebVitalsReporter />}
          {/* Kill switch (docs/service-worker.md): OUTCLASS_SERVICE_WORKER=off unregisters instead of registering. */}
          {process.env.NODE_ENV === "production" && (process.env.OUTCLASS_SERVICE_WORKER === "off"
            ? <ServiceWorkerRegistration disabled />
            : !demoEnabled && !cookieStore.has(PLATFORM_VIEW_COOKIE) && <ServiceWorkerRegistration />)}
        </DemoDataProvider>
      </body>
    </html>
  )
}
