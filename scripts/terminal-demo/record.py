#!/usr/bin/env python3
"""Capture a real installed Fileage CLI session and render an animated README GIF."""
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / "docs/assets/terminal-demo.gif"


def run(command, cwd, env):
    return subprocess.check_output(command, cwd=cwd, env=env, text=True)


class Timeline:
    def __init__(self):
        self.frames = []
        self.left, self.right = [], []
        self.title = ""

    def frame(self, seconds):
        self.frames.append(dict(title=self.title, left=self.left[:],
                                right=self.right[:], seconds=seconds))

    def scene(self, title):
        self.title = title
        self.left, self.right = [], []
        self.frame(0.2)

    def command(self, pane, command):
        lines = getattr(self, pane)
        # Only the prompt/typing animation is staged; results come from the CLI.
        for end in range(4, len(command), 4):
            lines.append(dict(text="$ " + command[:end], kind="command"))
            self.frame(0.1)
            lines.pop()
        lines.append(dict(text="$ " + command, kind="command"))
        self.frame(0.3)

    def output(self, pane, output, kind="output", seconds=0.5):
        getattr(self, pane).extend(dict(text=line, kind=kind)
                                  for line in output.rstrip("\n").splitlines())
        self.frame(seconds)


def watch(timeline, project, env, args, changes, log=None):
    timeline.command("left", "fileage " + " ".join(args))
    child = subprocess.Popen(["fileage", *args], cwd=project, env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    selector = selectors.DefaultSelector()
    buffers = {"stdout": b"", "stderr": b""}
    records = []
    queues = {"stdout": [], "stderr": []}
    for name in buffers:
        stream = getattr(child, name)
        selector.register(stream, selectors.EVENT_READ, name)

    def next_line(name):
        deadline = time.monotonic() + 10
        while not queues[name]:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("Timed out waiting for " + name)
            for key, _ in selector.select(remaining):
                data = os.read(key.fileobj.fileno(), 65536)
                if not data:
                    selector.unregister(key.fileobj)
                    raise RuntimeError("Watcher exited unexpectedly")
                channel = key.data
                buffers[channel] += data
                while b"\n" in buffers[channel]:
                    line, buffers[channel] = buffers[channel].split(b"\n", 1)
                    queues[channel].append(line.decode("utf-8") + "\n")
        return queues[name].pop(0)

    try:
        ready = next_line("stderr")
        if "monitoring ready" not in ready:
            raise RuntimeError(ready)
        timeline.output("left", ready, "muted", 0.4)
        for command, path, event in changes:
            timeline.command("right", command)
            run(["sh", "-c", command], project, env)
            line = next_line("stdout")
            if "-j" in args:
                record = json.loads(line)
                assert (record["path"], record["event"]) == (path, event), line
            else:
                assert f'"{path}" {event} ' in line, line
            records.append(line)
            timeline.output("left", line, "output", 0.6)
        child.send_signal(signal.SIGINT)
        if child.wait(timeout=10) != 130:
            raise RuntimeError("Watcher did not stop cleanly")
        timeline.output("left", "^C", "muted", 0.2)
        if log:
            timeline.command("left", "cat " + log)
            contents = run(["cat", log], project, env)
            assert contents == "".join(records), "Saved log differs from the live stream"
            timeline.output("left", contents, seconds=3.5 if "-j" in args else 3.0)
        else:
            timeline.frame(1.6)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        selector.close()
        child.stdout.close()
        child.stderr.close()


def main():
    with tempfile.TemporaryDirectory(prefix="fileage-demo-") as directory:
        work = Path(directory)
        project = work / "project"
        (project / "src").mkdir(parents=True)
        env = dict(os.environ, npm_config_cache=str(work / "npm-cache"),
                   npm_config_prefix=str(work / "prefix"))
        env.pop("NODE_OPTIONS", None)
        env["PATH"] = str(work / "prefix/bin") + os.pathsep + env["PATH"]
        # Install the current source, not a possibly older registry release.
        package = json.loads(run(["npm", "pack", "--json", "--pack-destination",
                                  str(work)], ROOT, env))[0]["filename"]
        run(["npm", "install", "-g", "--offline", "--ignore-scripts",
             "--no-audit", "--no-fund", str(work / package)], work, env)
        timeline = Timeline()
        timeline.scene("Install and check file age")
        timeline.command("left", "npm install -g fileage-cli")
        timeline.output("left", "# Demo uses the current package build", "muted", 0.5)
        create = "echo '// hello' > src/app.js"
        timeline.command("right", create)
        run(["sh", "-c", create], project, env)
        timeline.command("left", "fileage src/app.js")
        timeline.output("left", run(["fileage", "src/app.js"], project, env), seconds=2.5)

        timeline.scene("Watch the project")
        watch(timeline, project, env, ["watch"], [
            ("touch src/new.js", "src/new.js", "created"),
            ("echo hi >> src/new.js", "src/new.js", "changed"),
            ("rm src/new.js", "src/new.js", "deleted"),
        ])
        timeline.scene("Watch a directory")
        watch(timeline, project, env, ["watch", "src/"], [
            ("echo hi >> src/app.js", "src/app.js", "changed"),
        ])
        timeline.scene("Save a readable activity log")
        watch(timeline, project, env, ["watch", "-o", "activity.log"], [
            ("echo hi >> src/app.js", "src/app.js", "changed"),
        ], "activity.log")
        timeline.scene("Save a machine-readable log")
        watch(timeline, project, env, ["watch", "-j", "-o", "activity.ndjson"], [
            ("echo hi >> src/app.js", "src/app.js", "changed"),
        ], "activity.ndjson")
        seconds = sum(frame["seconds"] for frame in timeline.frames)
        if not 25 <= seconds <= 35:
            raise RuntimeError(f"Unexpected demo duration: {seconds:.1f}s")
        (work / "frames.json").write_text(json.dumps(timeline.frames))
        subprocess.run(["swift", "-module-cache-path", str(work / "swift-cache"),
                        str(Path(__file__).with_name("render.swift")),
                        str(work / "frames.json"), str(work)], check=True)
        # A variable-duration frame list avoids encoding identical frames individually.
        with (work / "frames.txt").open("w") as manifest:
            for index, frame in enumerate(timeline.frames):
                manifest.write(f"file '{index:04}.png'\nduration {frame['seconds']:.1f}\n")
            manifest.write(f"file '{len(timeline.frames)-1:04}.png'\n")
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                        "-f", "concat", "-safe", "0", "-i", "frames.txt",
                        "-filter_complex", "fps=10,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
                        "-loop", "0", "-t", f"{seconds:.1f}", str(OUTPUT)],
                       cwd=work, check=True)
        print(f"{OUTPUT.relative_to(ROOT)}: {seconds:.1f}s, {OUTPUT.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
