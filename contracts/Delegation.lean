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
