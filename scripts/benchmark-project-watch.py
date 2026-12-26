#!/usr/bin/env python3
"""Optional POSIX development benchmark (child resource usage via Node preload). Uses only Python's standard library."""
import argparse
import json
from pathlib import Path
import queue
import statistics
import subprocess
import tempfile
import threading
import time

parser = argparse.ArgumentParser()
parser.add_argument('--json', action='store_true')
parser.add_argument('--directories', type=int, default=320)
parser.add_argument('--cli', type=Path, help='Compare a different checkout')
parser.add_argument('--output', action='store_true', help='Enable an in-tree watch log')
args = parser.parse_args()
cli = args.cli.resolve() if args.cli else Path(__file__).resolve().parents[1] / 'bin/fileage.js'


with tempfile.TemporaryDirectory(prefix='fileage-benchmark-') as temp:
    root = Path(temp) / 'project'
    root.mkdir()
    metrics = Path(temp) / 'metrics.json'
    preload = Path(temp) / 'metrics.cjs'
    preload.write_text(
        "process.on('exit', () => require('node:fs').writeFileSync("
        + json.dumps(str(metrics))
        + ", JSON.stringify({cpu: process.cpuUsage(), rss: process.resourceUsage().maxRSS})));"
    )
    for i in range(args.directories):
        directory = root / 'packages' / f'package-{i}' / 'src'
        directory.mkdir(parents=True)
        for j in range(10):
            (directory / f'module-{j}.ts').write_text('export const x = 1;\n')
    for directory in ['src', 'tests', 'node_modules', '.git', '.next']:
        (root / directory).mkdir()
    (root / 'src' / 'middleware.ts').write_text('old')
    (root / 'src' / 'legacy.ts').write_text('legacy')
    (root / 'package.json').write_text('{}')
    (root / 'node_modules' / 'noise.js').write_text('ignored')
    events = queue.Queue()
    started = time.monotonic()
    command = ['node', '--require', str(preload), str(cli), '--watch', '--recursive',
               '--exclude', '.git', '--exclude', 'node_modules', '--exclude', '.next']
    if args.json:
        command.append('--json')
    if args.output:
        command.extend(['--output', 'activity.log'])
    child = subprocess.Popen(command + ['.'], cwd=root, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, bufsize=1)

    def read(stream, channel):
        for line in stream:
            events.put((channel, time.monotonic(), line.rstrip('\n')))
    readers = []
    for stream, channel in [(child.stdout, 'stdout'), (child.stderr, 'stderr')]:
        thread = threading.Thread(target=read, args=(stream, channel), daemon=True)
        readers.append(thread)
        thread.start()

    output, latency = [], []

    def await_events(expected, at):
        pending = set(expected)
        deadline = time.monotonic() + 15
        while pending:
            channel, timestamp, line = events.get(timeout=max(0.01, deadline - time.monotonic()))
            if channel != 'stdout':
                continue
            output.append(line)
            if args.json:
                record = json.loads(line)
                key = (record['path'], record['event'])
            else:
                _, remaining = line.split(' ', 1)
                path, offset = json.JSONDecoder().raw_decode(remaining)
                key = (path, remaining[offset:].strip().split(' ')[0])
            if key in pending:
                pending.remove(key)
                latency.append(round((timestamp - at) * 1000, 2))

    def act(fn, *expected):
        at = time.monotonic()
        fn()
        await_events(expected, at)

    try:
        while True:
            channel, timestamp, line = events.get(timeout=15)
            if channel == 'stderr' and 'monitoring ready' in line:
                startup = (timestamp - started) * 1000
                break
            if channel == 'stdout':
                raise RuntimeError(f'Unexpected baseline output: {line}')
        act(lambda: (root / 'src/auth.ts').write_text('new auth'), ('src/auth.ts', 'created'))
        act(lambda: (root / 'src/middleware.ts').write_text('edited middleware'), ('src/middleware.ts', 'changed'))
        act(lambda: (root / 'tests/auth.test.ts').write_text('test auth'), ('tests/auth.test.ts', 'created'))
        act(lambda: (root / 'package.json').write_text('{"scripts": {}}'), ('package.json', 'changed'))

        def nested():
            (root / 'src/features/deep').mkdir(parents=True)
            (root / 'src/features/deep/new.ts').write_text('nested')
        act(nested, ('src/features/deep/new.ts', 'created'))
        act(lambda: (root / 'src/auth.ts').rename(root / 'src/session.ts'),
            ('src/auth.ts', 'deleted'), ('src/session.ts', 'created'))
        act(lambda: (root / 'src/legacy.ts').unlink(), ('src/legacy.ts', 'deleted'))

        def replace():
            (root / 'temp').write_text('replacement')
            (root / 'temp').replace(root / 'package.json')
        act(replace, ('package.json', 'replaced'))
        for name in ['node_modules/noise.js', '.next/bundle.js', '.git/log']:
            (root / name).write_text('ignored build artifact')
        # A burst is intentionally not counted as individual write events.
        for i in range(100):
            (root / 'packages/package-0/src/module-0.ts').write_text(str(i))
        act(lambda: (root / 'src/burst-done.ts').write_text('done'), ('src/burst-done.ts', 'created'))
        time.sleep(2)
        while not events.empty():
            channel, _, line = events.get_nowait()
            if channel == 'stdout':
                output.append(line)
        assert not any(any(name in line for name in ['node_modules', '.next', '.git']) for line in output)
        duration = time.monotonic() - started
        child.terminate()
        assert child.wait(timeout=5) == 143
        # Drain readers after process shutdown to include accepted output.
        for thread in readers:
            thread.join(timeout=5)
        while not events.empty():
            channel, _, line = events.get_nowait()
            if channel == 'stdout':
                output.append(line)
        if args.output:
            assert (root / 'activity.log').read_text().splitlines() == output
            assert not any('activity.log' in line for line in output)
        usage = json.loads(metrics.read_text())
        cpu = (usage['cpu']['user'] + usage['cpu']['system']) / 1_000_000
        rss = usage['rss'] / 1024
        print(json.dumps({
            'mode': 'NDJSON' if args.json else 'human',
            'logging': args.output,
            'files_at_start': args.directories * 10 + 3,
            'startup_to_ready_ms': round(startup, 2),
            'latency_ms': latency,
            'median_latency_ms': round(statistics.median(latency), 2),
            'max_latency_ms': max(latency),
            'duration_seconds': round(duration, 2),
            'peak_rss_mib': round(rss, 2),
            'cpu_seconds': round(cpu, 3),
            'average_cpu_percent_one_core': round(cpu / duration * 100, 2),
            'event_count': len(output),
            'excluded_observations': 0,
            'representative_output': output[:12],
        }, indent=2))
    finally:
        if child.poll() is None:
            child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
