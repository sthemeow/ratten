"""Two concurrent CLI stand-ins, actual TCP binding on the shared loopback."""
import contextlib
import json
import runpy
import socket
import subprocess
import sys

worker = runpy.run_path('src/orca/worker.py')
command = worker['serve_args']()
assert '--no-pairing' in command and '--refuse-public' in command and '--json' in command
assert command[command.index('--port') + 1] == '0'

if len(sys.argv) > 1:
    with socket.socket() as sock:
        sock.bind((sys.argv[sys.argv.index('--bind') + 1], int(sys.argv[sys.argv.index('--port') + 1])))
        sock.listen()
        print(json.dumps(dict(type='orca_server_ready', schemaVersion=1, runtimeId=sys.argv[1],
                              pairing=dict(available=False, reason='disabled_by_operator'),
                              boundEndpoint='ws://%s:%s' % sock.getsockname())), flush=True)
        # A stalled reader would block here before responding to the probe.
        sys.stdout.buffer.write(b'x' * (4 * 1024 * 1024))
        sys.stdout.buffer.flush()
        sock.settimeout(5)
        with sock.accept()[0] as conn:
            conn.sendall(b'Y')
        sys.stdin.read()
else:
    with contextlib.ExitStack() as stack:
        children = [stack.enter_context(subprocess.Popen(
            [sys.executable, '-I', '-S', '-B', __file__, name, *command[1:]],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)) for name in ('first', 'second')]
        results = [worker['ready'](child.stdout) for child in children]
        assert [name for _, name in results] == ['first', 'second']
        assert results[0][0] != results[1][0]
        for port, _ in results:
            with socket.create_connection(('127.0.0.1', port), timeout=2) as conn:
                assert conn.recv(1) == b'Y'
