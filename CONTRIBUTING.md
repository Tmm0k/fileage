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

Use Node.js 18 or later and npm. Run `npm test` to execute the built-in Node.js tests. Symlink tests may skip when the host cannot create symbolic links.

Run `npm pack` and inspect the file list. Install the tarball in a temporary project following the [README](README.md). Check the installed command with a known file, a missing path, `--help` and `--version`.

Push your topic branch with `git push -u origin HEAD`. Open a draft PR against `develop`, reference the issue, describe the behavior and list the checks you ran. Include any skipped tests or platform limitations.
