"use client"
import { useTimeZone } from "@/contexts/time-zone"
import { formatDateTime } from "@/lib/time-format"
import { clubAssetSource } from "@/lib/club-assets"

import { readMarketing } from "@/lib/club-marketing"
import { MemberOutcomes, ProfileStatistics } from "@/components/clubs/marketing-profile"
import { useState, type ReactNode, type CSSProperties } from "react"
import Image from "next/image"
import { ArrowRight } from "@/components/icons"
import { IconButton } from "@/components/ui/icon-button"
import { DirectoryLogo } from "@/components/clubs/directory-logo"
import { clubRecruitment } from "@/lib/recruitment-presentation"
import type { DirectoryClub } from "@/lib/club-directory"

/** Use club-owned imagery when available; never invent a club photograph. */
export function DiscoveryCard({ club, entry, onOpen, action, now = Date.now() }: {
  now?: number
  club: DirectoryClub
  entry: string
  onOpen: () => void
  action?: ReactNode
}) {
  const timeZone = useTimeZone()
  const [failedBanner, setFailedBanner] = useState<string | null>(null)
  const hasBanner = !!club.bannerUrl && failedBanner !== club.bannerUrl
  const m = readMarketing(club.marketing)
  const recruitment = clubRecruitment(club, now)
  return <li className="oc-explore-card" style={{ "--oc-club-accent": club.color || "var(--primary)" } as CSSProperties}>
    <article>
      <div className="oc-explore-card-cover" data-has-banner={hasBanner}>
        {hasBanner && <Image src={clubAssetSource(club.bannerUrl!)} alt="" style={{ objectPosition: `${m.bannerPosition.x}% ${m.bannerPosition.y}%` }} fill unoptimized={!club.bannerUrl!.startsWith("/") || club.bannerUrl!.startsWith("//")} sizes="(max-width: 640px) 100vw, (max-width: 1200px) 50vw, 33vw" onError={() => setFailedBanner(club.bannerUrl!)} />}
        <div className="oc-explore-card-logo"><DirectoryLogo club={club} size="lg" /></div>
        <span className="oc-explore-category">{club.category || "Student organization"}</span>
      </div>
      <div className="oc-explore-card-body">
        <h3><button data-club-id={club.id} data-directory-entry={entry} onClick={onOpen}>{club.name}</button></h3>
        <p className="oc-explore-pitch">{club.pitch || club.description || "Get to know this club and explore its profile."}</p>
        {club.source === "preview" ? <p className="oc-explore-directory-note">Demo profile · not a participating organization</p> : null}
        <ProfileStatistics profile={club} compact />
        <MemberOutcomes profile={club} compact />
        <div className="oc-explore-card-footer">
          <div className="oc-explore-recruitment"><span data-available={recruitment.available}>{recruitment.label}</span>{recruitment.showDeadline && (recruitment.deadline ? <time dateTime={recruitment.deadline.toISOString()}>{recruitment.expired ? "Closed" : "Deadline"} · {formatDateTime(recruitment.deadline, timeZone, { zone: "short" })}</time> : <small>Deadline not published</small>)}{club.timeCommitment && <small>{club.timeCommitment} hours / week</small>}</div>
          <IconButton size="icon-lg" className="oc-explore-open" aria-label={`View ${club.name} club page`} onClick={onOpen}><ArrowRight size={20} className="size-5" aria-hidden="true" /></IconButton>
        </div>
        {action && <div className="relative z-10 mt-3">{action}</div>}
      </div>
    </article>
  </li>
}
