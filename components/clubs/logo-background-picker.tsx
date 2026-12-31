"use client"
import { ClubLogo } from "@/components/club-logo"
import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { useLogoAnalysis } from "@/hooks/use-logo-analysis"
import { clubAssetSource, clubMonogram } from "@/lib/club-assets"
import { LOGO_NAVY, LOGO_IVORY, type LogoBackground } from "@/lib/club-logo-background"
import type { ClubMarketing } from "@/lib/club-marketing"
import { DEFAULT_CLUB_COLOR } from "@/lib/club-colors"

export function LogoBackgroundPicker({ logoUrl, name, color, marketing, onChange }: {
  logoUrl: string | null; name: string; color: string; marketing: ClubMarketing; onChange: (value: LogoBackground) => void
}) {
  const { analysis, ready } = useLogoAnalysis(clubAssetSource(logoUrl, true))
  const setting = marketing.logoBackground
  const mode = setting?.mode ?? (marketing.logoOnBrand ? "legacy" : "auto")
  return <fieldset className="space-y-3 rounded-lg border p-4">
    <legend className="px-1 text-sm font-medium">Logo background</legend>
    <div className="flex flex-wrap items-center gap-4">
      <ClubLogo logoUrl={logoUrl} text={clubMonogram(name)} color={color} marketing={marketing} assetPreview size="xl" alt={`${name || "Club"} logo preview`} />
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground" role="status">
        {!logoUrl ? "Upload a logo to preview its background." : !ready ? "Checking your artwork…" : !analysis ? "Choose a background using the preview." : !analysis.transparent ? "This image has its own background, so the color won’t show." : analysis.light ? `Light artwork detected. Automatic recommends OutClass navy (${DEFAULT_CLUB_COLOR.toUpperCase()}).` : "Dark artwork detected. Automatic recommends a light ivory background."}
      </p>
    </div>
    <SegmentedControl label="Logo background choices" size="compact" value={mode}
      // The legacy brand color can only be kept, not chosen again.
      onChange={value => { if (value !== "legacy") onChange({ mode: value, ...(value === "custom" ? { color: setting?.color ?? LOGO_NAVY } : {}) }) }}
      options={[
        ...(mode === "legacy" ? [{ value: "legacy" as const, label: "Current brand color" }] : []),
        ...([['auto','Automatic'],['navy','Navy'],['ivory','Ivory / white'],['transparent','No background'],['custom','Custom']] as const).map(([value, label]) => ({ value, label })),
      ]} />
    {mode === "custom" && <div className="flex flex-wrap items-center gap-3"><label className="flex items-center gap-2 text-sm">Custom background color<input type="color" value={/^#[0-9a-f]{6}$/i.test(setting?.color ?? "") ? setting!.color : LOGO_IVORY} onChange={e => onChange({mode:"custom",color:e.target.value})} className="size-10 cursor-pointer rounded border" /></label><Input aria-label="Custom background hex color" className="max-w-36" value={setting?.color ?? ""} maxLength={7} placeholder={DEFAULT_CLUB_COLOR} onChange={e => onChange({mode:"custom",color:e.target.value})} /></div>}
    {analysis && !analysis.transparent && analysis.lowContrast && <p role="note" className="text-xs leading-relaxed text-muted-foreground">This logo is hard to see. Upload a transparent PNG or a higher-contrast version.</p>}
    <p className="text-xs text-muted-foreground">Applies when you publish.</p>
  </fieldset>
}
