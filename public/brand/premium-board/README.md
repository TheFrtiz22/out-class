# OutClass Premium Board SVGs

A separately preserved collection of the nine logo variants from the **OutClass Premium Brand Guidelines Board**, plus a bonus hero with a transparent background. Each SVG contains path-based vector artwork, not an embedded screenshot or a dependency on a hosted font.

| File | Intended use |
| --- | --- |
| `01_hero_on_navy.svg` | Full-color hero artwork on a navy backdrop |
| `02_primary_lockup.svg` | Primary navy/orange wordmark and curved sword, transparent |
| `03_stacked_lockup.svg` | Compact stacked composition with sword |
| `04_wordmark_no_sword.svg` | Two-tone serif wordmark without sword |
| `05_app_icon_primary.svg` | Rounded-square navy OC monogram |
| `06_app_icon_light.svg` | Light rounded-square OC monogram |
| `07_favicon.svg` | Circular navy OC monogram |
| `08_monogram_no_sword.svg` | Transparent OC monogram |
| `09_monochrome_lockup.svg` | One-color wordmark and sword |
| `10_hero_transparent.svg` | Hero artwork without backdrop |
| `11_app_icon_white.svg` | Rounded-square navy tile with the all-ivory OC monogram (the live app icon; not on the original board, built from the `07_favicon.svg` monogram) |

**Brand palette:** Navy `#0F2E56`, orange `#F26522`, ivory `#FFF9F1`.

## Using these files in Next.js

From a React component, reference files by paths beneath `/public`, for example:

```tsx
<img src="/brand/premium-board/02_primary_lockup.svg" alt="OutClass" />
```

Or use an equivalent `next/image` integration with fixed dimensions. The vector artwork scales cleanly. Use the transparent-background assets when compositing over your own surfaces.

## Relationship to existing live logos

These files **do not replace or rename** any previously used `/public/brand` identity assets. They are available for review and future site integration; existing components and favicon references are intentionally unchanged.

## Source and limitations

These are traced vector reconstructions based on a raster brand board. They are close visual matches but not original designer-authored editable master artwork, and fine details may differ from the source.

## Email compatibility

`email_wordmark.png` is a high-resolution, ivory-backed **PNG fallback** rendered from the board's sword-free wordmark SVG. It is pinned to a versioned GitHub URL in the shared transactional email template for Outlook and dark-mode legibility. Keep the SVG as the design source; use the PNG only where SVG isn't supported.

## JPEG counterparts

Every `01_...` through `10_...` SVG above also has a same-named `.jpg` copy in this directory, rasterized at 2×–6× dimensions with quality 95, full-color chroma, and 300-DPI metadata. JPEG cannot carry an alpha channel: ivory `#FFF9F1` is used behind navy and orange artwork, while the transparent ivory/orange hero uses a navy `#0F2E56` background. The SVGs remain the preferred format for logos on the live site.

To regenerate or update the JPEGs after editing SVGs, run `python scripts/export-premium-board-jpegs.py` after installing the pinned dependencies (`python -m pip install --require-hashes --only-binary=:all: -r scripts/export-premium-board-requirements.txt`, Python 3.12 on Linux x86_64). The "Export OutClass premium JPEG logos" GitHub Action does the same whenever the SVGs or generator change and uploads the JPEGs as the `premium-board-jpegs` artifact; commit them in a normal PR (the action no longer pushes to `main`).
