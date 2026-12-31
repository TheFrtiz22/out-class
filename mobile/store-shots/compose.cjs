// Puts each raw picture under its caption at the size its store asks for, and makes the Google Play banner.
// node store-shots/compose.cjs <folder with iphone/, ipad/, duo-closed/, duo-open/ and android/> <output folder>   (needs Playwright)
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

const [raw, out] = process.argv.slice(2).map(folder => path.resolve(folder));
const mobile = path.resolve(__dirname, "..");
const captions = {
  "01-home": "Everything you have coming up",
  "02-explore": "Find your clubs",
  "03-club": "See what a club is about",
  "04-application": "Apply with one profile",
  "05-interview": "Pick a time that works",
  "06-calendar": "Interviews, meetings and events together",
  "07-check-in": "Check everyone in with one code",
  "08-vote": "Vote with your club",
};
// width, height, picture width, where the picture starts, caption size, corner radius, and whether to
// paint over the window-resize mark that iPadOS draws in the bottom-right corner (in
// Explore a card reaches it). Google Play asks for 9:16 and a
// caption within a fifth of the picture, so the tall Android screen runs off the bottom edge there.
const stores = {
  iphone: [1320, 2868, 1080, 440, 104, 120, false],
  // The one iPhone size Apple requires, from the same pictures.
  "iphone-6.3": [1206, 2622, 987, 402, 95, 110, false, "iphone"],
  ipad: [2064, 2752, 1660, 440, 120, 48, true],
  "duo-closed": [1398, 2034, 1050, 380, 96, 90, false],
  "duo-open": [2853, 2007, 2160, 340, 104, 90, false],
  android: [1080, 1920, 800, 340, 80, 64, false],
};
const fonts = `@font-face{font-family:Caslon;src:url(file://${mobile}/assets/fonts/LibreCaslonText-Regular.ttf)}
@font-face{font-family:Sans;src:url(file://${mobile}/assets/fonts/SourceSans3-Regular.ttf)}
*{margin:0;box-sizing:border-box}html,body{height:100%}body{overflow:hidden;position:relative;background:linear-gradient(#303d62,#232d4b 50%,#1a2239);color:#fff9f1}`;

const shot = (file, caption, [, , width, top, size, radius, mark]) => `<style>${fonts}
h1{position:absolute;inset:0 6% auto;height:${top}px;display:flex;align-items:center;justify-content:center;text-align:center;text-wrap:balance;font:400 ${size}px/1.16 Caslon;letter-spacing:-.02em}
div{position:absolute;top:${top}px;left:50%;width:${width}px;transform:translateX(-50%);overflow:hidden;border-radius:${radius}px;box-shadow:0 0 0 ${Math.round(width / 90)}px #10162a,0 40px 120px #0006}img{display:block;width:100%}
i{position:absolute;right:0;bottom:0;width:${width * 0.031}px;height:${width * 0.031}px;background:linear-gradient(90deg,${file.endsWith("02-explore.png") ? "#faf8f2" : "#e8e5dc"} 48%,#e8e5dc 48%);mask:radial-gradient(circle at 10% 10%,transparent ${width * 0.0184}px,#000 ${width * 0.0184}px)}</style>
<h1>${caption}</h1><div><img src="file://${file}">${mark ? "<i></i>" : ""}</div>`;

// The approved logo for dark backgrounds (components/outclass-logo.tsx).
const logo = fs.readFileSync(path.join(mobile, "assets/brand/10_hero_transparent.svg"), "utf8").replace(/^<\?xml.*?\?>/, "");
const banner = file => `<style>${fonts}
div{position:absolute;left:60px;top:0;height:500px;display:flex;flex-direction:column;justify-content:center;gap:26px}
svg{display:block;width:520px;height:auto}p{font:400 34px Sans;color:#d5dfe8}
img{position:absolute;left:640px;top:64px;width:320px;border-radius:28px;box-shadow:0 24px 60px #0007}</style>
<div>${logo}<p style="padding-left:12px">Find, apply, interview, join.</p></div><img src="file://${file}">`;

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage();
  const html = path.join(out, ".page.html");
  const save = async (markup, width, height, name) => {
    fs.mkdirSync(path.dirname(path.join(out, name)), { recursive: true });
    fs.writeFileSync(html, `<!doctype html><meta charset="utf-8">${markup}`);
    await page.setViewportSize({ width, height });
    await page.goto(`file://${html}`);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(out, name) });
  };
  for (const [store, layout] of Object.entries(stores)) {
    for (const [name, caption] of Object.entries(captions)) {
      const file = path.join(raw, layout[7] ?? store, `${name}.png`);
      if (fs.existsSync(file)) await save(shot(file, caption, layout), layout[0], layout[1], `${store}/${name}.png`);
      else console.log(`missing ${store}/${name}.png`);
    }
  }
  const explore = path.join(raw, "android", "02-explore.png");
  if (fs.existsSync(explore)) await save(banner(explore), 1024, 500, "google-play-banner.png");
  fs.rmSync(html, { force: true });
  await browser.close();
})();
