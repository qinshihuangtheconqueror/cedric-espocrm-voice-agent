// Renders docs/technical-notes.html to the PDF the deployed Worker serves at /technical-notes.pdf.
//   node scripts/render-notes.mjs
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Same fallback as the driver: any installed Playwright Chromium build.
const exe = [chromium.executablePath(), ...['chromium-1248', 'chromium-1228', 'chromium-1217'].map((d) => path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright', d, 'chrome-win64', 'chrome.exe'))].find((p) => p && fs.existsSync(p));
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
try {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(path.join(root, 'docs', 'technical-notes.html')).href);
  await page.pdf({
    path: path.join(root, 'cloudflare', 'public', 'technical-notes.pdf'),
    format: 'A4',
    printBackground: true,
    preferCSSPageSize: true,
  });
  console.log('Wrote cloudflare/public/technical-notes.pdf');
} finally {
  await browser.close();
}
