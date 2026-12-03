// The clickwrap answer for the current Terms and Privacy versions (lib/legal-versions.ts), as the
// sign-up form sends it. End-to-end fixtures pass it wherever a real person would tick the box.
const fs = require('node:fs')
const path = require('node:path')
const source = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'legal-versions.ts'), 'utf8')
const version = name => source.match(new RegExp(`export const ${name} = "([^"]+)"`))[1]
const termsAnswer = Object.freeze({ acceptTerms: true, termsVersion: version('TERMS_VERSION'), privacyVersion: version('PRIVACY_VERSION') })
module.exports = { termsAnswer }
