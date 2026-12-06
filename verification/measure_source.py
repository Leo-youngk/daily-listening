"""Comparable physical source lines; excludes assets, JSON, lockfiles and generated code."""
import argparse
import io
import json
from pathlib import Path
import subprocess
import tarfile

parser = argparse.ArgumentParser()
parser.add_argument('--base', default='38bfc0d04e8dbce1cf3bb610a60a3dbab057d7d7')
parser.add_argument('--output')
args = parser.parse_args()
extensions = {'.ts', '.tsx', '.css', '.py', '.js', '.mjs', '.cjs'}
with tarfile.open(fileobj=io.BytesIO(subprocess.check_output(['git', 'archive', args.base]))) as archive:
    before = {entry.name: archive.extractfile(entry).read() for entry in archive.getmembers()
              if entry.isfile() and Path(entry.name).suffix in extensions}
paths = subprocess.check_output(['git', 'ls-files', '--cached', '--others', '--exclude-standard'], text=True).splitlines()
after = {name: Path(name).read_bytes() for name in paths if Path(name).suffix in extensions and Path(name).is_file()}
def count(files, include):
    return sum(data.count(b'\n') + int(bool(data) and not data.endswith(b'\n')) for name, data in files.items() if include(name))
def runtime(name):
    return name == 'server.ts' or name.startswith(('app/src/', 'app/functions/'))
scopes = {'all_source_including_tests_and_verification': lambda _: True,
          'runtime': runtime, 'backend': lambda p: p == 'server.ts' or p.startswith('app/functions/'),
          'local_server': lambda p: p == 'server.ts'}
results = {'base': args.base, 'unit': 'physical lines (blank lines and comments included)', 'scopes': {}}
for name, include in scopes.items():
    old, new = count(before, include), count(after, include)
    results['scopes'][name] = {'before': old, 'after': new, 'removed_net': old - new, 'reduction_percent': (old - new) * 100 / old}
text = json.dumps(results, indent=2) + '\n'
if args.output: Path(args.output).write_text(text)
print(text)
