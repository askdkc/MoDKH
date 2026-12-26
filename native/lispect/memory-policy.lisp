;; Only 1 grants permission. Unknown inputs fail closed.
(defun memory-policy ((approved i64) (intact i64) (active i64) (now i64) (expires i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (= approved 1)
           (= intact 1)
           (= active 1)
           (>= now 0)
           (< now expires)) 1 0))

(defthm memory-policy-contract ((approved i64) (intact i64) (active i64) (now i64) (expires i64))
  (= (memory-policy approved intact active now expires)
     (if (or (not (= approved 1))
             (not (= intact 1))
             (not (= active 1))
             (not (>= now 0))
             (not (< now expires))) 0 1)))

(print (if (= (argc) 5)
  (memory-policy
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1) (arg-int-or 4 -1)) 0))
