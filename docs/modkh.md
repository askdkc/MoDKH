# MoDKH: trusted Common Lisp microagents

MoDKH (Mixture of DKH) is distributed as `modkh`, exposing only the `modkh` command so an existing `dkh` installation is not overwritten. Configuration uses `MODKH_HOME` or `~/.config/modkh`; workspace records and skill configuration use `.modkh`. Legacy DKH data is not read, migrated or removed automatically. Lisp configuration uses the `:modkh` package. No npm publication or global installation is required to test this checkout.

## Run

See [Lisp presets](presets.md) for a single-preset example.

Ordinary `modkh` includes language-specific observation roles alongside the generic agents and installed plugins. In ordinary chat the parent uses its own language tools and handles reproduction, edits and verification. It can request an independent review by sending the diff, acceptance criteria and scope to a child with no tools. Use `/agents route` or `/agents run` to select a specialist explicitly. Loading a custom `--lisp-config` requires SBCL. In that session the supplied roles replace the default catalog, the head has read/language/delegation tools only, and editing/formal checking is delegated. Hermes cannot be used as the custom Lisp head because its remote tools bypass this boundary. Normal input goes through the head model unless `--routing auto` is explicitly supplied.

The trusted Lisp file is **arbitrary OS code**, not sandboxed configuration. Its input bytes are snapshotted, hash checked, and evaluated with startup files disabled in a private temporary HOME/TMPDIR and a minimal environment. Additional files loaded by that trusted code are not recursively covered by the hash. Relative loads resolve in the snapshot directory. Review any absolute dependencies separately. There is no implicit reload or workspace discovery.

Limits: input 64 KiB, combined process output 256 KiB, evaluation 10 seconds, 64 simultaneous definitions, 1–32 turns per microagent. These are host ceilings, not model options. POSIX process groups are stopped on timeout/abort; processes that deliberately escape the group are outside this guarantee. Unconfirmed cleanup is reported as unknown.

## Verification isolation policy

`--verification-isolation required` is a host-owned requirement for delegated edit acceptance. Plugins, child prompts and skill contents cannot lower it. There is currently no verified OS enforcement backend: this mode returns `not-executed`, `isolation: unavailable`, and a structured `not-started` receipt, without launching the fixed checker or applying the edited snapshot. The receipt digest includes the isolation policy. This is refusal when isolation is unavailable, not an implementation of OS isolation.

The compatibility default is `--verification-isolation integrity-only`. It retains the existing snapshot/digest/freshness checks and explicitly reports `private-snapshot-not-os-sandbox`; it is suitable only for trusted checker/input code. It does not protect host secrets or prevent arbitrary OS writes. No mode currently reports `os-enforced`. This option does not sandbox evaluation of the trusted Lisp configuration itself.

## Configuration API

```lisp
(in-package :modkh)
(defmicroagent micro-ts-outline
  :title "TypeScript構造担当"
  :tool "code_outline" :language "ts" :task-kind "outline"
  :instruction "指定ファイルを調べ、根拠と未確認事項を返す。"
  :max-turns 4)
(register-agent "micro-example" :tool "code_hover" :instruction "型情報を調べる。")
(disable-agent "micro-example")
(remove-agent "micro-example")
(list-agents)
```

The eight presets contain 30 observation roles and 8 editors. Editors remain disabled until BOTH a fixed check and an owner-controlled source/verifier manifest are present. `formal.lisp` adds 前鬼 (`micro-zenki`) and 後鬼 (`micro-goki`).

Every role receives the full manifest-verified `kiokuko-single-purpose-functions/SKILL.md` and `one-shot-software-completion/SKILL.md`. The bundled upstream revision and per-file SHA256 are in `skills/kiokuko-dsh/manifest.json`. A second bundle, `skills/pstack/`, carries the pstack workflow; its `manifest.json` records the upstream revision, version and per-file SHA256 the same way. Other generic automatic skill injection is disabled for these children. Referenced documents are not implicitly read. Roles cannot add tools beyond host/user permissions; missing tools prevent model execution.

## One-file edit and independent acceptance

```lisp
(defmicroagent micro-js-edit
  :title "JavaScript編集担当"
  :tool "edit_file" :workflow "edit-verify"
  :language "js" :task-kind "edit"
  :instruction "指定ソースだけを修正する。受入テストを変更しない。"
  :max-turns 8)
(set-agent-check "micro-js-edit" "node --test test/addition.test.mjs"
  :sources '("src/addition.mjs")
  :protected '("test/addition.test.mjs" "package.json"))
```

The manifest must explicitly include the trusted check's project inputs/dependencies. The model cannot supply the manifest or command. `targetPaths` must be an exact subset of owner-approved sources and cannot include protected files. Paths must be relative; existing single-link regular files only; symlinks, creation, rename, deletion and multi-file edits are refused. The request format allows up to eight paths for future workflows, but this workflow currently accepts exactly one.

During editing, the child gets a private snapshot containing only the approved target and tools that list the exact permitted path. Give the child behavioral acceptance criteria in the assignment. In a configured head workflow, the host also supplies the current user request and preloads the approved source. When the child stages a change, the host pauses editing and runs the fixed command against the candidate and pinned verifier inputs in a separate workspace, through the existing approval path, with a 30-second limit and no job promotion. After a settled test failure, the same child can revise its candidate within its remaining turns. The child receives the verdict without protected file contents or test output. Exit state/code come from the host process handle; stdout cannot fabricate them. On success, current source/verifier hashes and source inode identity are checked before applying the single-file change through a no-follow file descriptor. Concurrent changes produce stale/unknown instead of a pass for another revision. Checks that fail leave the original source unchanged. Successful no-ops are `no-change/verified`; failed or unexecuted checks cannot verify a no-op.

**Security limitation:** the private snapshot is not an OS sandbox. Arbitrary checker or tested source code may execute OS operations, and pre/post hashes do not prove the verifier stayed unchanged throughout execution. External executable/dependency closures and hostile filesystem races are not fully protected. A process can interfere with its own test execution. `passed` means this fixed command exited zero for the recorded unchanged snapshots, not a proof against adversarial code or proof of the task's semantics. Use reviewed trusted execution inputs. Strong hostile-input isolation remains unfinished; see `modkh-verification.md`.

### Ordinary chat: owner-configured final check

A normal `modkh chat` turn can end with one fixed check that the model cannot choose. Add it by hand to `config.json`; it never comes from model output.

```json
{
  "workspaceVerification": {
    "root": "/absolute/real/path/to/project",
    "command": "sh verify.sh",
    "sources": ["candidate.txt"],
    "protected": ["verify.sh"]
  }
}
```

`root` must equal the real path of the session directory, so a project with the same file names elsewhere never triggers it. `sources` lists the files the model may change; `protected` lists the checker and its dependencies. Each array holds up to 32 relative paths, and no path may be absolute, contain `..`/`.git`, or appear in both lists. Every listed file must be an existing single-link regular file of at most 2 MiB; symlinks fail the whole check. Files outside these lists are not inspected, so a project-wide pass is not implied.

The check runs in a fresh temporary copy built only from the listed files, through the ordinary approval path, with a 30-second limit and a restricted environment. It is not an OS sandbox. `--verification-isolation required` skips it and reports `not-executed`, and a configured Lisp head check keeps its own verdict.

For an accepted turn the completion line names the SHA-256 of the command, input paths and file contents, and is only shown when this turn ended on the same fingerprint that exited zero. A failed check returns its output (marked as data, not instructions) to the model once for one revision; the same candidate is never re-run, a third candidate is not executed, and a denied approval is not retried. Reused evidence is limited to the same fingerprint. Verdicts are `passed`, `failed`, `unverified` (no change), `not-executed` (no approval or required isolation), `stale` (candidate or verifier changed during the run) and `unknown` (exit state or cleanup could not be settled). A still-running background job blocks the check. Provisional model prose is withheld until the check settles, but the journal still records the transcript.

Examples inside the chat:

```text
/head Fix src/addition.mjs and delegate the edit with targetPaths.
/agents
/agents run micro-js-edit --target src/addition.mjs Fix addition.
/agents route ts outline Inspect src/example.ts.
/pstack on
/pstack on --save
```

`/pstack on` keeps the bundled pstack workflow in every turn, whether or not the request mentions it. `/pstack off` returns to keyword selection, and `/pstack` alone reports the current state. `/pstack on --save` also writes `pstack: true` to the config so the next start begins switched on. Because the pstack body is a 7 KB index, the on state costs about 7 KB of system input per turn; the principles, playbooks and helper procedures stay unread until the model calls `read_skill('pstack', 'references/<name>.md')`.

`--routing auto` is an optional conservative deterministic router, not LLM judgment. Unsupported/ambiguous requests go back to the head. Mixed intents, negation, conditionals, multiple files, URLs and outside paths do not directly dispatch a role. If the trusted configuration uses `set-head-instruction`, normal chat input always goes to the head so its workflow can coordinate multiple roles. Explicit `/agents` commands still dispatch directly.

## Formal tools

The host discovers Lean from `.modkh/elan` under the workspace root. In chat, use `/lean install` to install Lean and `/lean status` to check it without restarting or connecting a model. From the shell, use `modkh lean install` to set it up, `modkh lean status` to inspect it, or `--install-lean` to install it if missing when starting chat. An explicit `--lean PATH` selects an alternative binary. Only use trusted workspaces and verifier binaries.

```sh
modkh chat --lisp-config experiments/presets/formal.lisp --trust-lisp-sha256 REVIEWED_SHA256 \
  --install-lean
```

Install the front verifier with `modkh stateright install` (Rust/Cargo required at installation). Normal chat automatically registers `modkh-micro-zenki` when installed. The Lisp preset uses `micro-zenki`. Both tools require command approval, snapshot bounded inputs, omit API credentials from the environment, and bound time/output. Stateright checks explicit finite-state JSON models; a complete exploration and matching input digest are required for success. Counterexamples are replayed by the host. See [installation, schema and migration](stateright.md). Model checking does not establish equivalence to application code.

To check a proof, create a separate workspace file such as `Expected.lean` with an owner-reviewed proposition, for example `def modkhExpected : Prop := ∀ n : Nat, n + 0 = n`. Add `--lean-contract Expected.lean --lean-theorem Examples.addZero` to the command. Delegate the proof source to 後鬼 and let the host load the expected proposition. The theorem name must be declared in the proof source. In the parent receipt, `proofPath` identifies the proof source and `target.expectedPropositionPath` identifies the expectation.

Compiler exit zero records `status: accepted`. With a configured target, a separate Lean process loads the compiled declarations, replays the candidate additions through the kernel, and checks the named theorem against the expected proposition using kernel definitional equality. It also checks transitive axioms, allowing Lean's standard `propext`, `Classical.choice` and `Quot.sound`. The receipt distinguishes `proofStatus: proved`, `rejected` (including missing declarations, different statements and disallowed axioms), and `unverified`. Without a configured target, even a successful compile remains `PROOF_UNVERIFIED`. The parent receives the proof verdict, target, input hashes and execution receipts in `formalEvidence`.

The contract and proof must be standalone Lean files. Project imports and universe-polymorphic target declarations are unsupported. Keep both inputs reviewed because Lean metaprograms can execute OS code during compilation. The verdict covers the configured proposition. The parent still checks whether that proposition addresses the user request and how it relates to any implementation.

## Language tooling and verification

Children now receive language tools within the host ceiling. Tailwind semantic roles force the explicit `server: "tailwind"` selector; ordinary HTML servers are not substituted. Cold position queries initialize the selected server. Unavailable/waiting diagnostics return an error, not zero diagnostics. Dynamic registration acknowledgments do not implement continuous filesystem watching.

Npm installers use `latest`, the official npm registry, private runtime environment, process-group timeout, disk reserve, initialize-before-publish and a 60-second retry cooldown. TypeScript must expose `typescript/lib/tsserver.js`; if latest lacks that API, the installer makes one fallback attempt using an unambiguous numeric TypeScript package recommendation from the installed official server README. It never hardcodes a major version. Missing or conflicting recommendations fail closed. The actual language service must produce a known semantic diagnostic, and LSP initialization must succeed before publication. The receipt records the selected specifier, resolved version, and README/API hashes. Failed staging directories are removed. The control flow is fixture-tested; real registry cold installation remains unverified. PHP native installation selects an official OS/CPU release asset with SHA256 metadata, verifies bytes before extraction, rejects links/traversal, and initializes the binary before publishing. This path has not been exercised against downloaded releases here. Common Lisp bootstrap and real CL/Svelte grammar bundling are still pending.

Run focused/source tests and built-entry checks:

```sh
npm run typecheck
npm run build
npm run lean:install
node --test test/lisp*.test.ts test/formal*.test.ts test/language.overlay.test.ts test/language.install-platform.test.ts
MODKH_TEST_CHAT="file://$PWD/dist/cli/chat.js" MODKH_TEST_FIXED="file://$PWD/dist/model/fixed.js" node --test test/lisp.cli.test.ts
node scripts/modkh-mutation-check.mjs /tmp/modkh-mutations.json
npm test
```

Real-server probe (explicit installed binary; does not install or touch a real project):

```sh
node scripts/modkh-language-probe.mjs typescript /path/to/typescript-language-server /tmp/ts-result.json --stdio
node scripts/modkh-language-probe.mjs tailwind /path/to/tailwindcss-language-server /tmp/tailwind-result.json --stdio
node scripts/modkh-language-probe.mjs commonlisp /path/to/cl-lsp /tmp/cl-result.json
```

The probe reports initialize-only separately from semantic success. In particular, the current CL probe does not establish global-function runtime definitions. Full PLAN.md acceptance has not been reached; consult the evidence report before relying on unsupported capabilities.

## Common Lisp diagnostics and current verification limits

When CL-LSP diagnostics are unavailable, `code_diagnostics` also runs a bounded SBCL reader check with a private HOME and disabled startup files. It reads forms as data; it never evaluates, compiles, macroexpands, or loads the project. Read-time evaluation and unresolved project packages remain unverified. This supplemental result **does not change the LSP_UNVERIFIED tool status**, even for readable input. It is neither CL-LSP semantic diagnostics nor a replacement for the required CL-LSP acceptance test.

After building, the real CL probe is:

```sh
node scripts/modkh-language-probe.mjs commonlisp /absolute/path/to/cl-lsp /absolute/path/to/result.json
```

It checks lexical definition coordinates and a separate malformed document, records push notifications and supported pull requests, and returns nonzero unless both checks succeed. It never loads/evaluates the project to manufacture a global definition result. CL-LSP private cold installation remains unimplemented.

Each edit verification receipt applies to its tested candidate. Acceptance pauses the edit tools and only a settled test failure reopens them for revision in the same child. Changed or restored original files and changed snapshot dependencies invalidate acceptance. These checks do not establish OS isolation: arbitrary executed source can still access resources outside the snapshot, and complete verifier dependency isolation is not implemented. See `modkh-verification.md` for remaining acceptance failures.
