-- A grant represents an arbitrary set of operations on concrete resources.
def delegated {Op : Type} (parent : Op → Prop) : List (Op → Prop) → Op → Prop
  | [], op => parent op
  | child :: rest, op => child op ∧ delegated parent rest op

theorem boundedByAncestors {Op : Type} (parent : Op → Prop)
    (chain : List (Op → Prop)) (op : Op) (h : delegated parent chain op) :
    parent op ∧ ∀ ancestor ∈ chain, ancestor op := by
  induction chain with
  | nil => exact ⟨h, by simp⟩
  | cons child rest ih =>
    have both : child op ∧ delegated parent rest op := h
    obtain ⟨root, ancestors⟩ := ih both.2
    refine ⟨root, ?_⟩
    intro ancestor member
    rcases List.mem_cons.mp member with same | earlier
    · exact same.symm ▸ both.1
    · exact ancestors ancestor earlier

-- The operator supplies a plan and workspace independently of the grant.
structure QueueTarget where
  plan : String
  workspace : String

def mayClaim (stored : Option QueueTarget) (worker : QueueTarget)
    (parent : QueueTarget → Prop) (chain : List (QueueTarget → Prop)) : Prop :=
  stored = some worker ∧ delegated parent chain worker

theorem claimBound (job worker : QueueTarget) (parent : QueueTarget → Prop)
    (chain : List (QueueTarget → Prop)) (h : mayClaim (some job) worker parent chain) :
    job.plan = worker.plan ∧ job.workspace = worker.workspace ∧
    parent job ∧ ∀ ancestor ∈ chain, ancestor job := by
  have same : job = worker := Option.some.inj h.1
  subst worker
  exact ⟨rfl, rfl, boundedByAncestors parent chain job h.2⟩

theorem noLegacyClaim (worker : QueueTarget) (parent : QueueTarget → Prop)
    (chain : List (QueueTarget → Prop)) : ¬ mayClaim none worker parent chain := by
  intro h
  cases h.1
