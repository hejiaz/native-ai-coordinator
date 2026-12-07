const { execFileSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const path = require('node:path');

/** Ad-hoc sign every packaged macOS app so Apple Silicon runs the downloaded DMG/ZIP build. The signature names no
 * developer; the user opens the app once through Privacy & Security, as for any unnotarized download. */
function adHocSignApps(platform, outputPaths, run = (bin, args) => execFileSync(bin, args, { stdio: 'inherit' })) {
  if (platform !== 'darwin') return;
  for (const outputPath of outputPaths) {
    const apps = readdirSync(outputPath).filter((name) => name.endsWith('.app'));
    if (apps.length === 0) throw new Error(`no packaged .app in ${outputPath}`);
    for (const app of apps) run('codesign', ['--force', '--deep', '--sign', '-', path.join(outputPath, app)]);
  }
}

module.exports = { adHocSignApps };
