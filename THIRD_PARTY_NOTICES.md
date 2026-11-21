# Third-party notices

Fingerprint Lab is built on the open-source **lm-detector** project. This file lists the third-party
code that ships with the plugin or was ported into it.

## lmfpd-sdk / lm-detector

- Project: <https://github.com/Ikaleio/lm-detector> (homepage <https://lm.ikale.io>)
- npm package: `lmfpd-sdk`
- License: MIT, Copyright (c) 2026 xqy2006

Used in two ways:

1. **Vendored, unmodified** — `vendor/lmfpd-sdk/` is the published `lmfpd-sdk` 0.2.0 package
   (`index.js`, `package.json`, `README.md`, `LICENSE`). It provides challenge generation, request
   construction, number parsing and the detector that scores replies. When a newer version is
   published, the plugin can download it from the npm registry into its data directory
   (`<data dir>/sdk/<version>/`); that copy is under the same license.
2. **Ported** — parts of the upstream `shared/` sources were rewritten from TypeScript to plain
   JavaScript, keeping their behaviour:

   | File in this repository | Ported from |
   |---|---|
   | `lib/engine/sampler.mjs` | `shared/detect-request.ts`, `shared/sample-distribution.ts` |
   | `lib/engine/meter.mjs` | `shared/throughput.ts` |

   `lib/engine/challenges.mjs` recognises the prompt languages defined in
   `shared/challenge-browser.js` but contains no code from it.

The reference data (`data.bin`, downloaded at run time from the URLs in the SDK's
`DEFAULT_DATA_URLS`) is published by the same project and is not redistributed with this plugin.

```
MIT License

Copyright (c) 2026 xqy2006

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## fzstd

- Project: <https://github.com/101arrowz/fzstd>
- Version: 0.1.1, bundled inside `vendor/lmfpd-sdk/index.js` (it decompresses the reference data)
- License: MIT, Copyright (c) 2020 Arjun Barrett

The license text is the MIT License reproduced above, with the copyright line
`Copyright (c) 2020 Arjun Barrett`. The copyright holder is taken from the upstream fzstd
repository; the SDK bundle itself does not carry fzstd's license header.

## Client request shapes

The built-in client presets in `lib/engine/clients.mjs` reproduce request headers and a few body
fields based on requests sent by the Claude Code and Codex command-line clients. They contain no
code from those products. "Claude Code" is a product of Anthropic and "Codex" is a product of
OpenAI; the names are used only to describe which client a preset imitates.
