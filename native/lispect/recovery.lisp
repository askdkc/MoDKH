;; Retry requires an observed absence of effects and matching idempotency key.
(defun recovery ((state i64) (reconciled i64) (safe i64) (key i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (= state 8)
           (= reconciled 1)
           (= safe 1)
           (= key 1)) 1 0))

(defthm recovery-contract ((state i64) (reconciled i64) (safe i64) (key i64))
  (= (recovery state reconciled safe key)
     (if (or (not (= state 8))
             (not (= reconciled 1))
             (not (= safe 1))
             (not (= key 1))) 0 1)))

(print (if (= (argc) 4)
  (recovery
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1)) 0))
