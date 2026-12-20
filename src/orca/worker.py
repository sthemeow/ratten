"""Runs only as the lifetime process of one bubblewrap PID namespace."""
import json
import os
import re
import select
import subprocess
import sys
import threading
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


def serve_args():
    return [ORCA, 'serve', '--bind', '127.0.0.1', '--port', '0',
            '--pairing-address', '127.0.0.1', '--refuse-public', '--no-pairing', '--json']


def discard_output(fd):
    # Drain bounded chunks, including unterminated lines, without retaining any logs.
    try:
        while os.read(fd, 65536):
            pass
    finally:
        os.close(fd)


def ready(stream):
    # v1.4.316 emits one readiness record. Do not log the raw server output.
    buf = bytearray()
    deadline = time.monotonic() + 25
    while len(buf) < 65536:
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([stream], [], [], left)[0]:
            break
        chunk = os.read(stream.fileno(), 4096)
        if not chunk:
            break
        buf.extend(chunk)
        if b'\n' not in buf:
            continue
        data = json.loads(buf.split(b'\n', 1)[0])
        endpoint = re.fullmatch(r'ws://127[.]0[.]0[.]1:([1-9][0-9]{0,4})/?',
                                data.get('boundEndpoint') or '')
        pairing = data.get('pairing') or {}
        if (data.get('type') == 'orca_server_ready' and data.get('schemaVersion') == 1
                and endpoint and int(endpoint[1]) <= 65535 and data.get('runtimeId')
                and pairing.get('available') is False and pairing.get('reason') == 'disabled_by_operator'):
            # Own a duplicate so closing Popen.stdout cannot race a reused descriptor.
            fd = os.dup(stream.fileno())
            try:
                threading.Thread(target=discard_output, args=(fd,), daemon=True).start()
            except RuntimeError:
                os.close(fd)
                raise
            return int(endpoint[1]), data['runtimeId']
        break
    raise RuntimeError('BAD_READINESS')


def main():
    agent = sys.argv[1]
    if agent not in ('claude', 'codex'):
        return 1
    binary = '/opt/tools/bin/' + agent
    for args, version in (([ORCA, '--version'], '1.4.316'),
                          ([binary, '--version'], sys.argv[2])):
        out = run(args)
        if out.returncode or version not in out.stdout.strip().split():
            return 20
    if agent == 'claude':
        auth = run([binary, 'auth', 'status'])
        if auth.returncode or json.loads(auth.stdout).get('loggedIn') is not True:
            return 21
    elif run([binary, 'login', 'status']).returncode:
        return 21

    with subprocess.Popen(serve_args(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as server:
        try:
            port, runtime = ready(server.stdout)
            for _ in range(50):
                if server.poll() is not None:
                    return 1
                probe = run([ORCA, 'status', '--json'])
                if not probe.returncode:
                    status = json.loads(probe.stdout)['result']['runtime']
                    if status['reachable'] and status['runtimeId'] == runtime:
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
                                      memory=pss(), port=port)), flush=True)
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
