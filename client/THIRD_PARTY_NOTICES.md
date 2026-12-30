# Third-Party Notices

EchoPilot application code is offered under the AGPL-3.0-only. The application
also embeds and distributes third-party components under their respective
licenses.

## EchoAgent Agent Runtime (`echo-agent`)

- Runtime name: `echo-agent`
- Rust entry crate: `echo-agent-runtime`
- Source: https://github.com/fuyuxiang/echo-agent
- Imported revision: `c2ad97f87aea4303b6000a2c22128bc91ee76c9b`, recorded in `agent/SOURCE.json`
- Integration: maintained Agent workspace under `agent/`
- License: Apache License 2.0
- Copyright: Copyright 2023-2026 EchoAgent contributors
- Local license copy: `agent/LICENSE`
- Bundled dependency notices: `third-party/rust/agent-rendering/NOTICE`

EchoPilot Desktop consumes selected Rust crates from this `echo-agent` source
snapshot as in-process path dependencies. The maintained snapshot uses
EchoAgent crate names, Rust module names, configuration keys, environment
variables, protocol identifiers, and user-facing terminology throughout.
Modified files are maintained by EchoAgent contributors. Copyright, license,
and NOTICE material remain intact.

Additional dependency notices remain available in the embedded runtime source
tree and its crate-specific license files.

## Tauri NSIS installer template

- Source: https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.4/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi
- Version: Tauri CLI 2.12.4 (matching the lockfile)
- Integration: `src-tauri/windows/installer.nsi`
- License: MIT OR Apache-2.0
- Copyright: Tauri Programme within The Commons Conservancy
- Local license texts: `third-party/rust/tauri-plugin-updater/LICENSE_MIT`,
  `third-party/rust/tauri-plugin-updater/LICENSE_APACHE-2.0`
- EchoPilot changes validate durable installation directories and repair invalid
  legacy installation records and shortcuts. Review template changes whenever
  upgrading the pinned Tauri CLI.

## Tauri updater plugin

- Source: https://github.com/tauri-apps/plugins-workspace/tree/updater-v2.9.0/plugins/updater
- Version: `2.9.0` (unchanged from the original dependency)
- Integration: source snapshot under `third-party/rust/tauri-plugin-updater/`
- License: Apache-2.0 OR MIT
- Local licenses: `third-party/rust/tauri-plugin-updater/LICENSE_APACHE-2.0`,
  `third-party/rust/tauri-plugin-updater/LICENSE_MIT`
- Local patch and upstream package checksum: `third-party/rust/tauri-plugin-updater/ECHOAGENT_PATCH.md`

EchoPilot adds an opt-in installation method that returns control to the host
after starting a Windows installer, so recording and task persistence can finish
before the desktop application exits. Installer launch failures are returned to
the host. The default plugin API, update signature checks, TLS/CA validation,
and archive extraction protections remain intact.

## auto-launch

- Source: https://github.com/zzzgydi/auto-launch
- Version: `0.5.0` (unchanged transitive dependency of Tauri autostart)
- Integration: source under `third-party/rust/auto-launch/`, desktop Cargo source patch
- License: MIT; local copy `third-party/rust/auto-launch/LICENSE`
- Patch provenance/checksum: `third-party/rust/auto-launch/ECHOAGENT_PATCH.md`

The local patch quotes Windows login command arguments and escapes macOS
LaunchAgent XML, preserving paths with spaces, Chinese and XML characters.
Public APIs and other platform startup mechanisms remain unchanged.

## Node.js runtime

- Source: https://nodejs.org/
- Integration: the platform Node.js executable is staged for the Office worker
  into `src-tauri/resources/office/node/` during packaging.
- License: Node.js license and bundled third-party notices, copied from the
  selected Node.js distribution into `office/node/LICENSE` in the app resources.
- Fallback license copy for the pinned development runtime:
  `LICENSES/nodejs/LICENSE-22.23.4` or `LICENSES/nodejs/LICENSE-24.22.1`.

## CPAL

- Source: https://github.com/RustAudio/cpal, version `0.18.2`
- Integration: source under `third-party/rust/cpal-loopback/`
- License: Apache-2.0. The original text is at `third-party/rust/cpal-loopback/LICENSE`.
- Local change: make macOS system-output recording use the loopback path on
  duplex devices. See `third-party/rust/cpal-loopback/ECHOAGENT_PATCH.md`.

## Dependency security backports

These source copies retain their original licenses. `SOURCE.json` in each
directory records upstream versions, advisories and the local changes.

- `third-party/rust/glib/`: GLib Rust bindings 0.18.5, MIT, including the upstream
  `VariantStrIter` out-pointer fix while retaining GTK3 compatibility.
- `third-party/rust/lru-0.12/` and `third-party/rust/lru-0.16/`: lru 0.12.5 and 0.16.4, MIT,
  including upstream node-detachment and shared-key-reference safety fixes.
- `third-party/rust/eventsource-stream/`: eventsource-stream 0.2.3, used under the
  upstream MIT license option (`LICENSE-MIT`), with a UTF-8 stream-prefix fix for
  RUSTSEC-2026-0733.
- `third-party/rust/faster-hex/`: faster-hex 0.10.1, MIT, with the unused heapless 0.8
  dependency removed from the Gitoxide build. Upstream third-party license
  notices are included in that directory.

Rust patch entries select these copies. Their original license files are included alongside the sources.

## async-openai

- Source: https://github.com/our-forks/async-openai
- Pinned revision: `95b52ebdedf42143083cf3d6f0e0be7c84e9c808`
- Integration: Runtime model SDK source under `third-party/rust/async-openai/`
- License: MIT
- Copyright: Copyright 2022 Himanshu Neema
- Local license copy: `third-party/rust/async-openai/LICENSE`

The vendored source contains the `async-openai` and `async-openai-macros`
crates used by the embedded Runtime. Non-build example assets and generated API
reference input are intentionally excluded.

## nucleo

- Source: https://github.com/helix-editor/nucleo
- Pinned revision: `5b74652e482f7c07d827f18c6d21e7540c242c69`
- Integration: Runtime fuzzy matcher source under `third-party/rust/nucleo/`
- License: Mozilla Public License 2.0
- Local license copy: `third-party/rust/nucleo/LICENSE`

The vendored source contains the `nucleo` and `nucleo-matcher` crates used by
the embedded Runtime. The upstream license and source form are retained.

## Noto Sans CJK SC

- Source: https://github.com/notofonts/noto-cjk
- Integration: `src-tauri/resources/office/fonts/NotoSansCJKsc-Regular.otf` is
  bundled for offline Chinese PDF export.
- License: SIL Open Font License 1.1
- Local license copy: `src-tauri/resources/office/fonts/LICENSE`

The bundled Office worker uses the npm packages `docx`, `exceljs`, `jszip`, `pptxgenjs`,
`pdf-lib`, `@pdf-lib/fontkit`, and `marked`. The published license files are
staged into `office/licenses/` in the app resources during the build; remaining
MIT license metadata for `@pdf-lib/fontkit` is staged there from its published
package manifest. Exact package versions are pinned in `pnpm-lock.yaml`.

The Office worker's `glob`, `minimatch`, `@isaacs/nonrecursive-glob-match`,
`minipass`, `path-scurry`, and `lru-cache` dependencies are distributed under the
[Blue Oak Model License 1.0.0](https://blueoakcouncil.org/license/1.0.0).

The following Office worker dependencies are distributed under the MIT license.

- `balanced-match` and `brace-expansion`: Copyright Julian Gruber, with the
  TypeScript ports Copyright Isaac Z. Schlueter.
- `unzipper`: Copyright (c) 2012–2013 Near Infinity Corporation.
- `bluebird`: Copyright (c) 2013–2018 Petka Antonov.
- `fs-extra`: Copyright (c) 2011–2024 JP Richardson.
- `jsonfile`: Copyright (c) 2012–2015 JP Richardson.
- `universalify`: Copyright (c) 2017 Ryan Zimmerman.
- `node-int64`: Copyright (c) 2014 Robert Kieffer.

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

## Lobe Icons

- Source: https://github.com/lobehub/lobe-icons
- Distribution: `@lobehub/icons-static-svg` version `1.107.0`.
- Integration: `src/assets/model-providers/` contains the seven SVG marks used
  in model settings, with sizing and color adjustments for desktop themes.

MIT License

Copyright (c) 2023 LobeHub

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

## Noto Sans SC UI webfont

- Source: https://github.com/google/fonts/tree/main/ofl/notosanssc
- Webfont distribution: Google Fonts CDN `v41`, variable normal weights 100–900.
- Integration: 101 unmodified WOFF2 unicode-range subsets under
  `src/assets/fonts/noto-sans-sc/`, loaded locally by `src/styles/fonts.css` for
  offline desktop UI rendering. No font requests are made to Google at runtime.
- License: SIL Open Font License 1.1.
- Copyright: Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved
  Font Name 'Source'.
- Local license copy: `src/assets/fonts/noto-sans-sc/OFL.txt`; the full copyright
  and license are also retained in the UI font stylesheet's license comment.
- Download sources and SHA256 digests: `src/assets/fonts/noto-sans-sc/SOURCE.json`.

## Tiptap and ProseMirror

- Source: https://github.com/ueberdosis/tiptap and https://github.com/ProseMirror
- Tiptap version: `3.32.2`; exact dependency versions are in `pnpm-lock.yaml`.
- Integration: the document editor uses the MIT-licensed Tiptap React,
  StarterKit, table and text alignment extensions and ProseMirror packages.
- Copyright: Tiptap GmbH and the respective ProseMirror contributors.
- Published Tiptap, wrapper and third-party license files are copied from the
  installed packages into `office/licenses/` during the application build.

## Local document workbench preview

- `@office-kit/pptx` 0.28.0 and `@office-kit/pptx-preview` 0.21.0:
  https://github.com/office-kit/pptx (MIT). The browser SVG renderer is loaded
  when a PowerPoint file is opened.
- `@apollo-design/docx-preview` 0.9.0:
  https://github.com/apollocmh/docx-preview (Apache-2.0), based on
  https://github.com/VolodymyrBaydalka/docxjs. The local TypeScript source package
  under `third-party/docx-preview/` maintains section and explicit page breaks
  and waits for fonts in the rendering document. Its README records the source
  revision, release integrity and attribution. The upstream LICENSE and NOTICE
  are included. The renderer's `@noble/ciphers` and `@noble/hashes` 2.4.0
  dependencies are MIT licensed and retain their upstream versions.
- `pdfjs-dist` 6.5.438: https://github.com/mozilla/pdf.js (Apache-2.0).
  Its worker, CMaps, fonts, ICC profiles and WASM decoders are bundled locally.
- `ssf` 0.11.2: https://github.com/SheetJS/ssf (Apache-2.0), used with the
  existing ExcelJS reader for cached cell values and Excel number formats.

`scripts/stage-document-runtime.mjs` copies the published LICENSE and NOTICE
files into the distributed frontend's `document-runtime/licenses/` directory.
Rendering runs locally and does not upload documents to a preview service.

## Local retrieval inference and model assets

- `ort` 2.0.0-rc.10: https://github.com/pykeio/ort (MIT OR Apache-2.0).
- `ort-sys` 2.0.0-rc.10: source under `third-party/rust/ort-sys/` (MIT OR Apache-2.0),
  with Cargo output-layout and Windows checkout compatibility fixes. Upstream
  license copies and patch provenance are retained in that directory.
- ONNX Runtime 1.22.0: https://github.com/microsoft/onnxruntime/tree/v1.22.0 (MIT); CPU inference runtime linked into the desktop application.
- Hugging Face Tokenizers 0.22.2: https://github.com/huggingface/tokenizers/tree/v0.22.2 (Apache-2.0).
- BAAI BGE base zh v1.5: https://huggingface.co/BAAI/bge-base-zh-v1.5 (MIT).
- BAAI BGE reranker base: https://huggingface.co/BAAI/bge-reranker-base (MIT).
- Fixed INT8 ONNX conversions: `Xenova/bge-base-zh-v1.5` revision `71e50dc531959f9e04ebf190ea25b00261a0a186`, and `onnx-community/bge-reranker-base-ONNX` revision `f131ae72114cb18333648a2ee6b0942849e8ab95` on Hugging Face.

Weights are downloaded and verified at build time and bundled in application resources. At runtime, only explicit repair of missing or damaged files may download weights; users can also import a verified offline model package. Weights are not checked into this repository. The asset manifest retains exact upstream revisions and SHA256 digests. Bundled inference license copies are in `licenses/retrieval/` in application resources.

## Local meeting transcription

- X-ASR-zh-en INT8 with punctuation and ERes2Net-Base from 3D-Speaker (Apache-2.0).
- pyannote segmentation 3.0 (MIT).
- sherpa-onnx 1.13.8, including its native speech recognition and speaker diarization dependencies. The app links the upstream build without text-to-speech.

The model sources, licenses, and attribution are listed in `LICENSES/meeting-speech/`.
The app bundles verified model weights and a separate native inference executable.
