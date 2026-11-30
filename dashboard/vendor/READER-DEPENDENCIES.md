# Reader dependencies

The reader uses actual published npm package files, copied unchanged after a pinned `npm install` into a temporary directory. No CDN or runtime package manager is required.

| Local file | Published package file | License |
| --- | --- | --- |
| `marked-15.0.12.umd.js` | `marked@15.0.12/lib/marked.umd.js` | MIT, see `MARKED-LICENSE.md` |
| `purify-3.4.17.min.js` | `dompurify@3.4.17/dist/purify.min.js` | Apache-2.0 OR MPL-2.0, see `DOMPURIFY-LICENSE` |

Package archives:

- <https://registry.npmjs.org/marked/-/marked-15.0.12.tgz>
- <https://registry.npmjs.org/dompurify/-/dompurify-3.4.17.tgz>

SHA-256 of the vendored JavaScript:

```text
d7931d1cd7bf727dd756c871637edcc9e0f8538003b927368400ec1ee47a9dd9  marked-15.0.12.umd.js
cd37898f9782adf54820c413191b5691803f0f137c799d6edcfd38523b4c2c31  purify-3.4.17.min.js
```

To update, download an explicitly pinned release, copy the published browser bundle and license, update reader HTML references and tests, record the new hash here, then run both reader test commands.

## Mermaid.js

`npm run build:reader-assets` copies the standalone browser bundle and MIT license from the exact `mermaid` version in the npm lockfile into the Pages artifact. No external CDN is used; only notes containing a `mermaid` fence load it. The reader renders the fences in an opaque-origin, script-only iframe under a restrictive CSP, then displays the results as SVG images (not inline SVG). Invalid diagrams and per-diagram configuration (frontmatter or init directives) fall back to their source blocks. Interactive Mermaid links are not enabled.

## Reader verification

Pure tests require only Node:

```sh
node --test dashboard/*.test.js
```

Browser tests use the lockfile-pinned Playwright and Mermaid packages:

```sh
npm ci --include=dev
npm run build:reader-assets
npx playwright install chromium
npm run test:browser
```

The browser suite starts and stops its own loopback HTTP server. Test notes and assets are in-memory HTTP responses, never member files or modifications to `data.json`.

The opaque-origin sandbox is for Mermaid rendering only. Trusted HTML notes still load the exported original in the existing same-origin iframe, independently from Markdown sanitization.
