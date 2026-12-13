# GitHub issue example · Thousands separator appears inside the fractional part

This example uses a public formatting bug in `bytes.js`. Read the reply here without installing Bug RCA. [Original issue · visionmedia/bytes.js#51](https://github.com/visionmedia/bytes.js/issues/51)

## Sample Issue reply

This shortened reply was assembled for the guide from historical local RCA evidence. A new `/rca` run generates its own report for the target repository’s workflow commit and includes its own run ID. [Action Quickstart](../github-action/README.md#quickstart)

> ### Bug RCA
>
> **🟡 Pending review** · The formatting defect reproduced at the pinned revision. The source supports the cause below. Fix verification remains pending.
>
> **Revision.** `visionmedia/bytes.js` (`bytes` 3.1.0), commit `1d09eb71cc2f8488c03f730178f512d11846b14f`. The check used Node.js 24. [Pinned commit](https://github.com/visionmedia/bytes.js/commit/1d09eb71cc2f8488c03f730178f512d11846b14f)
>
> **Reproduction.** Format `10241456` bytes with `decimalPlaces: 4`, `fixedDecimals: false`, and `unitSeparator: ' '`.
>
> | Options | Expected | Recorded actual |
> | --- | --- | --- |
> | `unit: 'KB'`, `thousandsSeparator: ','` | `10,001.4219 KB` | `10,001.4,219 KB` |
> | `unit: 'KB'`, separator omitted (control) | `10001.4219 KB` | `10001.4219 KB` |
> | `unit: 'GB'`, `thousandsSeparator: ','` | `0.0095 GB` | `0.0,095 GB` |
>
> The observation check recorded the outputs and exited `0`. A separate regression assertion expected `10,001.4219 KB` and exited `1` on the pinned revision.
>
> **Root cause.** The formatter rounds the number to a string, then applies the grouping regex to the entire string. The regex can match inside the fractional digits, so `10001.4219` becomes `10,001.4,219`. [Regex definition · `index.js:24`](https://github.com/visionmedia/bytes.js/blob/1d09eb71cc2f8488c03f730178f512d11846b14f/index.js#L24) · [Rounding and replacement · `index.js:112–123`](https://github.com/visionmedia/bytes.js/blob/1d09eb71cc2f8488c03f730178f512d11846b14f/index.js#L112-L123)
>
> **Fix verification.** A string-level experiment that grouped only the integer part produced `10,001.4219 KB`. A patched formatter and full regression suite remain unverified in this historical record.

The original issue specifies `unit: 'GB'` but shows a `KB` result. The explicit `KB` call reproduces the displayed string. The `GB` call reproduces the same defect in a different string. The reporter’s installed version and exact options remain unknown. [Original issue](https://github.com/visionmedia/bytes.js/issues/51)

## Reproduce the recorded defect locally

1. With Node.js 24 on `PATH`, download the standalone formatter at the pinned commit into an empty directory. In Windows PowerShell, invoke `curl.exe` explicitly.

   ```sh
   curl --fail --location --output bytes-51-index.cjs https://raw.githubusercontent.com/visionmedia/bytes.js/1d09eb71cc2f8488c03f730178f512d11846b14f/index.js
   ```

2. Save the following as `repro.cjs` in the same directory.

   ```js
   const assert = require('node:assert/strict')
   const bytes = require('./bytes-51-index.cjs')

   const size = 10241456
   const options = { decimalPlaces: 4, fixedDecimals: false, unitSeparator: ' ' }
   const expected = { kbWithComma: '10,001.4219 KB' }
   const actual = {
     kbWithComma: bytes(size, { ...options, unit: 'KB', thousandsSeparator: ',' }),
     kbWithoutSeparator: bytes(size, { ...options, unit: 'KB' }),
     gbWithComma: bytes(size, { ...options, unit: 'GB', thousandsSeparator: ',' }),
   }

   console.log(JSON.stringify({ expected, actual }, null, 2))
   assert.equal(actual.kbWithComma, expected.kbWithComma)
   ```

3. Run `node repro.cjs`. The script prints both cases and the control, then fails the KB assertion with exit status `1` on the pinned revision. It runs without installed dependencies or network access after the source download.
