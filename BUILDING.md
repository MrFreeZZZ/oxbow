# Build Oxbow from source

Use the source archive linked in the release notes or check out the exact
commit shown there. Run the commands below from the extracted project root.
Local builds use the version in `app/src-tauri/tauri.conf.json`. They do not
require a release signing key, a private repository or an Apple developer account.

## Requirements

Install [Rust with rustup](https://rustup.rs/), Node.js 26.15.1, npm 12.2.3
and Git 2.34 or later. Rustup reads the toolchain from `rust-toolchain.toml`.
Follow the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
for your operating system.

- On macOS, install the Xcode command line tools.
- On Windows x64, use the MSVC Rust toolchain, Visual Studio C++ Build Tools
  with the Windows SDK, and the WebView2 Runtime.
- On Ubuntu 22.04 x64, install the build dependencies with
  `sudo apt-get install build-essential pkg-config libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev patchelf`.

## Build

The first build needs internet access to fetch the locked dependencies.

```sh
npm ci --prefix app
npm run tauri --prefix app -- build --ci --no-bundle
```

The executable is `target/release/oxbow` (`oxbow.exe` on Windows).
To build a package, replace `--no-bundle` with `--bundles app` on macOS,
`--bundles nsis` on Windows or `--bundles deb` on Ubuntu. Look in
`target/release/bundle/` for the result.

## Dependency sources

The build runs `scripts/third-party-notices.mjs` before compiling the frontend.
See `target/notices/THIRD-PARTY-NOTICES.txt` for component versions, licenses
and source archive links. Use `Cargo.lock` and `app/package-lock.json` for
the complete dependency lists and checksums, including build tools.
The [Debian package notices](app/src-tauri/deb/THIRD-PARTY-NOTICES.txt)
also identify the prebuilt Tauri GStreamer plugin and its sources.
