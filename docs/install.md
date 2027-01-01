# Install and run locally

Requirements: Rust 1.91 or later with the `wasm32-unknown-unknown` target, and Node 22 or later.

```sh
rustup target add wasm32-unknown-unknown
npm ci --ignore-scripts
npm run engine   # cargo build engine/ -> web/public/sorograft.wasm, copies fixtures/ to web/public/examples/
npm run dev      # Vite dev server
npm run build    # type-check and build the static site into dist/
npm run preview  # serve dist/
```

Re-run `npm run engine` after changing anything in `engine/`, or after bumping the sorograft commit in `engine/Cargo.toml`.

`--ignore-scripts` keeps npm from running dependency install hooks. CI uses it too; see SECURITY.md.

## Deploying

`dist/` is a static site: `index.html`, one JS bundle, one CSS file, `sorograft.wasm` and the example contracts. Any static host works. This repository deploys to GitHub Pages from `.github/workflows/pages.yml` once Pages is enabled with "GitHub Actions" as the source.

## Devcontainer

Opening the repo in a devcontainer (VS Code "Reopen in Container", or GitHub Codespaces) gives you Rust with the `wasm32-unknown-unknown` target and Node 24, installs dependencies with `--ignore-scripts` and builds the engine. Then run `npm run dev`.
