"""One fixed CLI inside a disposable seat. EOF cancels the whole PID namespace."""
import json
import re
import os
import subprocess
import sys
import threading
from pathlib import Path

# No free text, file names, arguments, credentials or URLs in diagnostics.
def redact(tail):
    text=tail[-16384:].decode('utf-8','replace').lower().replace('_',' ').replace('-',' ')
    phrases=re.findall(r'\b(?:invalid api key|unexpected argument|unknown option|unknown model|invalid model|model not found|not logged in|login required|authentication failed|unauthorized|forbidden|permission denied|connection refused|connection reset|network error|timed out|certificate verify failed|rate limit|quota exceeded|billing error|sandbox error|401|403|429|502|503|504)\b',text)
    return ' '.join([*phrases[:16],'[redacted]']) if text.strip() else ''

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
    agent,version=sys.argv[1:]
    if agent not in ('claude','codex'):
        return 1
    binary='/opt/tools/bin/'+agent
    def probe(args):
        return subprocess.run([binary,*args], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, text=True,timeout=30)
    out=probe(['--version'])
    if out.returncode or version not in out.stdout.strip().split():
        return 20
    auth=probe(['auth','status'] if agent=='claude' else ['login','status'])
    if auth.returncode or (agent=='claude' and json.loads(auth.stdout).get('loggedIn') is not True):
        return 21
    # stdin is reserved for the arena. The model receives only the current prompt.
    def listen():
        for line in sys.stdin:
            cmd=json.loads(line)
            if cmd=={'check':True}:
                print(json.dumps(dict(code=0,stdout='',memory=pss())),flush=True)
                continue
            args=cmd['args']
            if not args or args[0]!=('-p' if agent=='claude' else 'exec'):
                os._exit(1)
            out=subprocess.Popen([binary,*args],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE,cwd='/work')
            diagnostic=bytearray()
            def drain(proc=out,tail=diagnostic):
                while chunk:=proc.stderr.read(8192):
                    tail.extend(chunk)
                    del tail[:-16384]
            reader=threading.Thread(target=drain,daemon=True)
            reader.start()
            def feed(prompt=cmd['prompt'],proc=out):
                try:
                    proc.stdin.write(prompt.encode())
                    proc.stdin.close()
                except BrokenPipeError:
                    pass
            threading.Thread(target=feed,daemon=True).start()
            limit=cmd['stdoutBytes']
            if not 65536 <= limit <= 32*1024*1024:
                os._exit(1)
            data=out.stdout.read(limit+1)
            overflow=len(data)>limit
            if overflow:
                out.kill()
                data=b''
            code=out.wait()
            reader.join(1)
            quota=code!=0 and bool(re.search(rb'billing_error|credit balance is too low|usage limit|rate.limit|out of credits|quota exceeded|insufficient.quota|reached your .*limit|hit your .*limit',diagnostic,re.I))
            print(json.dumps(dict(code=code,stdout=data.decode('utf-8','replace'),memory=pss(),noQuota=quota,stderr='stdout limit' if overflow else redact(diagnostic))),flush=True)
        os._exit(0)
    # Monitor controller EOF while listen waits on model output. A separate
    # inherited descriptor is unnecessary: poll reports HUP even during reads.
    import select
    monitor=select.poll()
    monitor.register(sys.stdin,select.POLLHUP|select.POLLERR|select.POLLRDHUP)
    def stop():
        monitor.poll()
        os._exit(0)
    threading.Thread(target=stop,daemon=True).start()
    listen()

if __name__=='__main__':
    sys.exit(main())
