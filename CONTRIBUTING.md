# Contributing to fileage

## Branches and pull requests

- `main` holds stable releases.
- `develop` integrates features and bug fixes.
- Start every feature and bugfix branch from the latest `develop`. Open its pull request against `develop`.
- Promote a stable release through a separate pull request from `develop` to `main`.

For example, to start a feature after cloning the repository, use a new branch name for your issue.

```sh
git fetch origin
git switch develop
git pull --ff-only origin develop
git switch -c feat_1/foundational-cli
```

Make small commits that each explain one change. Add tests for changed behavior and update the usage examples as needed.

## Local checks

Use Node.js 18 or later and npm. Run `npm ci` for the development-only TypeScript compiler and Node declarations. Run `npm test` to execute the built-in Node.js tests. Symlink tests may skip when the host cannot create symbolic links.

Run `npm run check:package` to build the tarball with `npm pack`, verify its file list and install it in a temporary project. The check compiles strict CommonJS and ES module TypeScript consumers and runs both JavaScript formats against the installed API, checking for unwanted output, signal handlers and lingering handles. The check invokes the installed CLI with `--help`, `--version`, single and multiple files with known modification times, a missing path and a mixed JSON batch. It checks quiet and mixed activity results with a short observation window, verifies wait reports for quiet and missing files and rejects invalid timing, then runs the installed watch command through an append and a closed output pipe. It checks output and exit codes and removes the temporary project and tarball afterward.

Push your topic branch with `git push -u origin HEAD`. Open a draft PR against `develop`, reference the issue, describe the behavior and list the checks you ran. Include any skipped tests or platform limitations.

## Continuous integration

The [CI workflow](.github/workflows/ci.yml) runs both local checks on pull requests targeting `develop` or `main` and on pushes to either branch. It also supports manual dispatch.

Each combination of Ubuntu, macOS and Windows with Node.js 18, 22 and 24 has its own check, named `fileage (<os>, Node <major>)`, for example `fileage (macos, Node 22)`. Node.js 18 covers the package's declared minimum major version. Each job has a ten-minute timeout. If one job fails, the others continue so reviewers can see which platforms are affected.
