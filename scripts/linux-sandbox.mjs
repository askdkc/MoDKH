// Network filter adapted from askdkc/kiokuko-dsh (MIT, skills/kiokuko-dsh/LICENSE).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function networkFilter(arch) {
  if (!['x64', 'arm64'].includes(arch)) throw Error('Unsupported seccomp architecture');
  const audit = arch === 'x64' ? 0xc000003e : 0xc00000b7;
  const sockets = arch === 'x64' ? [41, 53] : [198, 199];
  // Reject other ABIs, socket creation, socketpair and io_uring.
  const instructions = [
    [0x20, 0, 0, 4], [0x15, 1, 0, audit], [0x06, 0, 0, 0x80000000],
    [0x20, 0, 0, 0], [0x45, 0, 1, 0x40000000], [0x06, 0, 0, 0x00050001],
    ...[...sockets, 425, 426, 427].flatMap(nr => [[0x15, 0, 1, nr], [0x06, 0, 0, 0x00050001]]),
    [0x06, 0, 0, 0x7fff0000],
  ];
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([code, yes, no, value], i) => {
    bytes.writeUInt16LE(code, i*8);
    bytes[i*8+2] = yes;
    bytes[i*8+3] = no;
    bytes.writeUInt32LE(value, i*8+4);
  });
  return bytes;
}

const dir = mkdtempSync('/tmp/modkh-seccomp-');
let fd;
try {
  const file = join(dir,'filter');
  writeFileSync(file, networkFilter(process.arch), { flag:'wx', mode:0o600 });
  fd = openSync(file,'r');
} finally { rmSync(dir, { recursive:true }); }
try {
  const child = spawnSync('/usr/bin/bwrap', ['--seccomp','3', ...process.argv.slice(2)],
    { stdio:['ignore','inherit','inherit',fd] });
  process.exitCode = child.status ?? 125;
} finally { closeSync(fd); }
