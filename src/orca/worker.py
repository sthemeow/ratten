"""Runs only as the lifetime process of one bubblewrap PID namespace."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ORCA = '/opt/orca/bin/orca-ide'
QUIET = dict(stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
             stdout=subprocess.PIPE, text=True, timeout=35)


def run(args):
    return subprocess.run(args, **QUIET)


def pss():
    total = 0
    for file in Path('/proc').glob('[0-9]*/smaps_rollup'):
        try:
            for line in file.read_text().splitlines():
                if line.startswith('Pss:'):
                    total += int(line.split()[1])
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            pass
    if total <= 0:
        raise RuntimeError()
    return (total + 1023) // 1024


def main():
    agent = sys.argv[1]
    if agent not in ('claude', 'codex'):
        return 1
    binary = '/opt/tools/bin/' + agent
    for args, version in (([ORCA, '--version'], '1.4.316'),
                          ([binary, '--version'], sys.argv[2])):
        out = run(args)
        if out.returncode or version not in out.stdout.strip().split():
            return 1
    if agent == 'claude':
        auth = run([binary, 'auth', 'status'])
        if auth.returncode or json.loads(auth.stdout).get('loggedIn') is not True:
            return 1
    elif run([binary, 'login', 'status']).returncode:
        return 1

    with subprocess.Popen([ORCA, 'serve', '--bind', '127.0.0.1', '--pairing-address',
                           '127.0.0.1', '--refuse-public', '--no-pairing'],
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL) as server:
        try:
            for _ in range(50):
                if server.poll() is not None:
                    return 1
                probe = run([ORCA, 'status', '--json'])
                if not probe.returncode and json.loads(probe.stdout)['result']['runtime']['reachable']:
                    break
                time.sleep(0.2)
            else:
                return 1
            for line in sys.stdin:
                args = json.loads(line)
                if (not isinstance(args, list) or not all(isinstance(a, str) for a in args)
                        or not args or args[-1] != '--json' or server.poll() is not None
                        or (args != ['status', '--json'] and tuple(args[:2]) not in {
                            ('repo', 'add'), ('agent', 'installed'), ('agent', 'models'),
                            ('account', 'list'), ('agent', 'launch'), ('agent', 'send'),
                            ('agent', 'wait'), ('agent', 'read')})):
                    return 1
                result = run([ORCA, *args])
                print(json.dumps(dict(code=result.returncode, stdout=result.stdout,
                                      memory=pss())), flush=True)
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
    return 0


if __name__ == '__main__':
    sys.exit(main())
