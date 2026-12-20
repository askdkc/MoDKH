// Process ownership adapted from askdkc/kiokuko-dsh 89a2ef11 (MIT, skills/kiokuko-dsh/LICENSE).
// stdin monitors parent liveness. Only this helper can write status to fd 3.
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, mkdtempSync, readdirSync, rmdirSync, writeFileSync, openSync, closeSync, writeSync, readFileSync } from 'node:fs'

let child, terminal, ownershipError
const unconfirmed = (reason = 'supervision_failed') => { ownershipError ??= reason }
const send = frame => {
  try { writeSync(3, JSON.stringify(frame) + '\n') } catch { /* parent exited */ }
}
// A delegated v2 subtree can contain the normal user shell without changing
// its mounts, credentials or PID view. Join before exec, never after a fork.
function delegatedGroup() {
  if (process.platform !== 'linux') return
  let directory
  try {
    const relative = /^0::(\/.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1]
    if (!relative || relative.split('/').includes('..')) return
    directory = mkdtempSync('/sys/fs/cgroup' + relative + '/modkh-')
    accessSync(directory + '/cgroup.kill', constants.W_OK)
    const fd = openSync(directory + '/cgroup.procs', 'w')
    return {
      kind: 'cgroup-v2',
      fd,
      kill() {
        // Stop the launcher too if EOF arrived before it joined the group.
        try { if (!terminal) child.kill('SIGKILL') }
        finally { writeFileSync(directory + '/cgroup.kill', '1') }
      },
      empty() { return /^populated 0$/m.test(readFileSync(directory + '/cgroup.events', 'utf8')) },
      dispose() { rmdirSync(directory) },
    }
  } catch {
    if (directory) rmdirSync(directory)
  }
}

// Retain detached descendants across reparenting. A random inherited marker
// also finds short-lived parents' orphans between samples. Never log ps output.
function processTable() {
  const rows = new Map()
  if (process.platform === 'darwin') {
    const listing = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,state=,lstart='], psOptions)
    for (const line of listing.trim().split('\n')) {
      const [pid, parent, group, state, ...birth] = line.trim().split(/\s+/)
      if (!Number(pid) || !birth.length) throw Error('Invalid process table')
      if (!state.startsWith('Z')) rows.set(+pid, { parent:+parent, group:+group, birth:birth.join(' ') })
    }
  } else {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue
      try {
        const stat = readFileSync('/proc/' + name + '/stat', 'utf8')
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        if (!fields[19]) throw Error('Invalid process stat')
        if (!['Z','X'].includes(fields[0])) rows.set(+name, { parent:+fields[1], group:+fields[2], birth:fields[19] })
      } catch (error) { if (!['ENOENT','ESRCH'].includes(error.code)) throw error }
    }
  }
  if (!rows.has(process.pid)) throw Error('Incomplete process table')
  return rows
}

const psOptions = { encoding:'utf8', timeout:500, maxBuffer:8*1024*1024, stdio:['ignore','pipe','ignore'], env:{LC_ALL:'C',TZ:'UTC'} }
function markedOrphans(pids, marker) {
  if (!pids.length) return []
  if (process.platform === 'darwin') {
    try {
      const lines = execFileSync('/bin/ps', ['-Eww','-p',pids.join(','),'-o','pid=,command='], psOptions)
      return lines.split('\n').filter(line => line.split(/\s+/).includes(marker))
        .map(line => parseInt(line,10)).filter(pid => pids.includes(pid))
    } catch (error) { if (error.status === 1) return []; throw error }
  }
  return pids.filter(pid => {
    try { return readFileSync('/proc/' + pid + '/environ','utf8').split('\0').includes(marker) }
    catch (error) { if (['ENOENT','ESRCH','EACCES'].includes(error.code)) return false; throw error }
  })
}

function trackTree(token) {
  const known = new Map()
  const baseline = processTable()
  const scanOnce = () => {
    const rows = processTable(), candidates = []
    for (const [pid,birth] of known) if (rows.get(pid)?.birth !== birth) known.delete(pid)
    for (const [pid,row] of rows) {
      if (pid <= 1 || pid === process.pid) continue
      if (row.group === child.pid || (pid === child.pid && !terminal)) known.set(pid,row.birth)
      else if (baseline.get(pid)?.birth !== row.birth && !known.has(pid)) {
        // Linux can reparent to an ancestor acting as a subreaper instead of init.
        if (row.parent === 1 || (process.platform === 'linux' && baseline.has(row.parent))) candidates.push(pid)
      }
    }
    for (const pid of markedOrphans(candidates, 'MODKH_EXEC_OWNER=' + token)) {
      const row = rows.get(pid)
      if (row) known.set(pid,row.birth)
    }
    let before
    do {
      before = known.size
      for (const [pid,row] of rows) if (known.has(row.parent)) known.set(pid,row.birth)
    } while (known.size !== before)
    return rows
  }
  // A process may disappear mid-snapshot. Retry the observation, never the command.
  const scan = () => {
    try { return scanOnce() } catch { return scanOnce() }
  }
  const poll = setInterval(() => {
    try { scan() } catch { unconfirmed('tree_scan_failed') }
  }, 100)
  return {
    kind: 'process-tree',
    kill() {
      clearInterval(poll)
      try { scan() } finally {
        try { process.kill(-child.pid,'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    },
    occupied() { scan(); return known.size > 0 },
    empty() {
      const rows = scan()
      if (!known.size) return true
      for (const [pid,birth] of known) {
        if (performance.now() >= deadline) break
        if (rows.get(pid).group === child.pid) continue
        if (processTable().get(pid)?.birth !== birth) continue
        try { process.kill(pid,'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
      return false
    },
    dispose() { clearInterval(poll) },
  }
}


// A restricted host can forbid process-table access. Report the narrower
// guarantee explicitly and still supervise the detached process group.
function processGroup() {
  return {
    kind: 'process-group',
    empty() {
      try { process.kill(-child.pid, 0); return false }
      catch (error) { if (error.code === 'ESRCH') return true; throw error }
    },
    kill() { signalGroup('SIGKILL') },
    dispose() {},
  }
}

function signalGroup(signal) {
  try { process.kill(-child.pid, signal) }
  catch (error) { if (error.code !== 'ESRCH') unconfirmed() }
}

let scope = delegatedGroup()
let [command, ...args] = process.argv.slice(2)
const stdio = ['ignore', 'inherit', 'inherit']
if (scope) {
  stdio.push(scope.fd)
  args = ['-c', 'echo 0 >&3 || exit 70; exec 3>&-; exec "$@"', 'modkh', command, ...args]
  command = '/bin/sh'
} else {
  const token = randomUUID()
  try {
    scope = trackTree(token)
    process.env.MODKH_EXEC_OWNER = token
  } catch { scope = processGroup() }
}

let deadline, escalation, timer, descendants = false, interrupted = false
function complete(confirmed) {
  try { scope.dispose() } catch { unconfirmed('scope_release_failed') }
  send({ stopped: confirmed && !ownershipError, reason: ownershipError ?? (confirmed ? undefined : 'no_confirmation'), code: terminal?.code ?? null, signal: terminal?.signal ?? null, descendants, interrupted })
  process.exit(0)
}

function check() {
  clearTimeout(timer)
  if (performance.now() >= deadline) return complete(false)
  try {
    if (terminal && (scope.occupied ? !scope.occupied() : scope.empty())) return complete(true)
    if (performance.now() >= escalation) {
      scope.kill()
      if (terminal && scope.empty()) return complete(true)
    }
  } catch { unconfirmed('cleanup_failed') }
  timer = setTimeout(check, 40)
}

function stop() {
  if (!child?.pid || deadline) return
  interrupted = !terminal
  signalGroup('SIGTERM')
  escalation = performance.now() + 1000
  deadline = escalation + 2000
  check()
}

try { child = spawn(command, args, { stdio, detached: true }) }
finally { if (scope.fd !== undefined) closeSync(scope.fd) }
child.once('error', () => complete(false))
child.once('spawn', () => send({ started: child.pid, scope: scope.kind }))
child.once('exit', (code, signal) => {
  terminal = { code, signal }
  if (deadline) return check()
  try {
    if (scope.occupied ? !scope.occupied() : scope.empty()) return complete(true)
    descendants = true
  } catch { unconfirmed('exit_scan_failed') }
  stop()
})
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
process.stdin.on('end', stop)
process.stdin.on('error', stop)
process.stdin.resume()
