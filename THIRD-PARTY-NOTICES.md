# Third-Party Notices

## Scope

Miopa declares its direct runtime dependencies in `package.json`. The package
manager installs them separately. Miopa's npm archive contains no bundled
copies of these packages.

The versions below come from this repository's `package-lock.json`. Other
installations can resolve different versions within the declared ranges.
Consult the license files of the packages installed in your application
for their exact terms.

This list excludes transitive dependencies, Node.js, and tools used only
for development, testing or CI, such as TypeScript, Vitest and Verdaccio.

## Direct runtime dependencies

| Package and upstream project | Locked version | SPDX license | Use in Miopa |
| --- | --- | --- | --- |
| [ajv](https://github.com/ajv-validator/ajv) | 8.18.0 | MIT | Validate allowlists against the JSON Schema |
| [fastify](https://github.com/fastify/fastify) | 5.12.10 | MIT | Serve registry requests |
| [npm-package-arg](https://github.com/npm/npm-package-arg) | 13.0.2 | ISC | Parse npm package names and specifiers |
| [picomatch](https://github.com/micromatch/picomatch) | 4.0.7 | MIT | Match release asset names against glob patterns |
| [semver](https://github.com/npm/node-semver) | 7.8.6 | ISC | Compare package versions and evaluate ranges |
| [tar](https://github.com/isaacs/node-tar) | 8.2.3 | BlueOak-1.0.0 | Inspect npm archives |
| [yaml](https://github.com/eemeli/yaml) | 2.8.3 | ISC | Read pnpm lockfiles and workspace settings |
| [yauzl](https://github.com/thejoshwolfe/yauzl) | 3.4.0 | MIT | Read malware records from OSV ZIP archives |

## License notices

The copyright notices and shared terms below come from the `LICENSE` files
of the listed MIT and ISC packages.

### [MIT License](https://opensource.org/license/mit)

- `ajv` — `Copyright (c) 2015-2021 Evgeny Poberezkin`
- `fastify` — `Copyright (c) 2016-present The Fastify team <https://github.com/fastify/fastify#team>`
- `picomatch` — `Copyright (c) 2017-present, Jon Schlinkert.`
- `yauzl` — `Copyright (c) 2014 Josh Wolfe`

```text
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

### [ISC License](https://www.isc.org/licenses/)

- `npm-package-arg` — `Copyright (c) npm, Inc.`
- `semver` — `Copyright (c) Isaac Z. Schlueter and Contributors`
- `yaml` — `Copyright Eemeli Aro <eemeli@gmail.com>`

```text
Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### Blue Oak Model License 1.0.0

The `tar` package includes the [Blue Oak Model License 1.0.0](https://blueoakcouncil.org/license/1.0.0)
in `LICENSE.md`.

## Trademarks

Third-party names and trademarks belong to their respective owners.
Their use here does not imply sponsorship, endorsement or affiliation.

## Updating these notices

When direct runtime dependencies or their locked versions change, review
their license files, copyright notices and any additional attribution
requirements. Update this document in the same change.
