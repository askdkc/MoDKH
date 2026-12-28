"""Replay the current TerminalUI and three frame intervals on a POSIX PTY."""
import bisect, fcntl, json, math, os, pathlib, pty, re, select, shutil, struct, subprocess, sys, tempfile, termios, time

root = pathlib.Path(__file__).resolve().parents[1]
clock = getattr(time, 'CLOCK_UPTIME_RAW', time.CLOCK_MONOTONIC)
# macOS libuv uses mach_absolute_time, matching CLOCK_UPTIME_RAW.
sparse = '--sparse' in sys.argv
pairs, spacing = (16, 124.5) if sparse else (128, 15.5)

def now():
    return time.clock_gettime_ns(clock)/1e6

def stats(values):
    v = sorted(values)
    return [round(v[math.ceil(len(v)*p)-1], 4) for p in (.5, .95, .99, 1)]

def run(path, mode):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH',32,110,0,0))
    flags = termios.tcgetattr(slave)[3]
    result = path/'data.json'
    proc = subprocess.Popen(['node','scripts/benchmark-stream.mjs',mode,result],cwd=path,
        stdin=slave,stdout=slave,stderr=slave,start_new_session=True,env=dict(os.environ,TERM='xterm-256color'))
    chunks, keys = [], []
    raw = bytearray()
    deadline = now()+15000
    start = None
    sent = 0
    try:
        while True:
            assert now()<deadline, raw[-500:]
            delay = 20
            if start and sent<2*pairs:
                delay = start+sent*spacing-now()
                if delay<=0:
                    key = b'ZQXV'[(sent//2)%4:(sent//2)%4+1] if sent%2==0 else b'\x7f'
                    if sent%2==0:
                        keys.append((len(raw),now(),key))
                    os.write(master,key)
                    sent+=1
                    continue
            if select.select([master],[],[],delay/1000)[0]:
                data = os.read(master,65536)
                at = now()
                raw.extend(data)
                chunks.append((len(raw), at))
                if not start and mode=='stream' and b'READY' in raw:
                    start = at+63
                if mode=='cancel' and not sent and b'head' in raw:
                    os.write(master,b'\x03')
                    sent=1
            elif proc.poll() is not None:
                break
        assert proc.returncode==0 and (flags ^ termios.tcgetattr(slave)[3]) & (termios.ICANON | termios.ECHO | termios.ISIG) == 0, (mode,proc.returncode,flags,termios.tcgetattr(slave)[3],raw[-60:])
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        os.close(master)
        os.close(slave)
    if mode!='stream':
        check = subprocess.check_output(['node','--input-type=module','-e',
            "import {screenFrom,screenText} from './test/tui.screen.ts'; import {readFileSync} from 'node:fs'; console.log(screenText(screenFrom(readFileSync(0,'utf8'),32)))"],input=raw,cwd=root).decode()
        assert mode=='close' or ('STOP' if mode=='cancel' else 'DONE') in check
        return check.count('head途中tail')==1
    def when(end):
        return chunks[bisect.bisect_left(chunks,(end,))][1]
    timings=json.loads(result.read_text())
    shown={}
    for m in re.finditer(rb'd(\d{4})',raw):
        shown.setdefault(int(m[1]),when(m.end()))
    arrivals=timings['arrivals']
    lag=[shown[i]-at for i,at in enumerate(arrivals)]
    assert min(lag)>=0 and len(keys)==pairs, (min(lag),len(keys))
    echo=[]
    for pos,at,key in keys:
        end=raw.index(key,pos)+1
        echo.append(when(end)-at)
    gc=timings['gc']
    return dict(first=stats(lag[::128]), lag=stats(lag), echo=stats(echo), render=stats(timings['renders']),
        frames=len(timings['renders']), cpu=round(timings['cpu'],2), duration=round(timings['elapsed'],2),
        gc=len(gc), gcSum=round(sum(gc),3), gcMax=round(max(gc,default=0),3))

with tempfile.TemporaryDirectory() as temp:
    path=pathlib.Path(temp)
    shutil.copytree(root/'src',path/'src')
    (path/'node_modules').symlink_to(root/'node_modules')
    shutil.copy(root/'package.json',path)
    (path/'scripts').mkdir()
    shutil.copy(root/'scripts/benchmark-stream.mjs',path/'scripts')
    file=path/'src/cli/terminal.ts'
    current=file.read_text()
    base=subprocess.check_output(['git','show','411b389:src/cli/terminal.ts'],cwd=root).decode()
    for n in range(int(sys.argv[1]) if len(sys.argv)>1 and sys.argv[1].isdigit() else 4):
        order=[0,16,50,33]
        for ms in order[n%4:]+order[:n%4]:
            file.write_text(re.sub(r'const ANSWER_FRAME_MS = \d+;',f'const ANSWER_FRAME_MS = {ms};',current) if ms else base)
            row=dict(round=n+1,ms=ms,keys=pairs)
            for mode in ('finish','cancel','close','stream'):
                row[mode]=run(path,mode)
            print(json.dumps(row), flush=True)
