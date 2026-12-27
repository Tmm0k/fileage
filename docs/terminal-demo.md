# Regenerate the README terminal demo

The GIF is an animated rendering of a real CLI session, with the Fileage
commands and their captured output on the left and the shell commands that
modify the sample project on the right. The timestamps, paths, event
counts, byte sizes and log contents come directly from Fileage; the prompt,
typing animation, scene titles and Ctrl-C indicator are presentation elements.

## Prerequisites

- macOS with Swift (Xcode or Apple's Command Line Tools)
- Python 3.9+, Node.js 18+ and npm
- FFmpeg with the standard GIF encoder and palette filters

From the repository root, run:

```sh
python3 scripts/terminal-demo/record.py
```

No npm registry access or global installation on your machine is required.
The script packs the current checkout, installs the tarball into an isolated
temporary npm prefix, creates a disposable project, and executes the installed
`fileage` binary. The opening `npm install -g fileage-cli` command illustrates
how users install the released package; the recorded Fileage output is from
the current checkout instead. The script never fabricates event records or
rewrites their contents.

Each monitoring session waits for the real readiness message before mutating
files and waits for the matching observed event before continuing. It stops
each watcher cleanly and checks that the output of `cat` exactly matches the
live records. The project, npm cache, prefix and intermediate frames are removed
automatically. The script replaces only `docs/assets/terminal-demo.gif` in the
repository.

The GIF loops continuously and uses a reduced global color palette. Review the
rendered GIF at README width before committing a regeneration. Timestamps and
age values naturally vary between recordings.

## Release

The README uses a repository-relative image path so GitHub can render the
demo on any branch. npm's README renderer resolves repository-relative image
paths using the package's GitHub repository metadata. Keep the GIF at this
path on the release branch when publishing; no recording tools or demo assets
are needed in the installed package. Verify the image on the npm package page
after publishing the release.
