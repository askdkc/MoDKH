;; Only 1 grants permission. Unknown inputs fail closed.
(defun acceptance ((exited i64) (code i64) (settled i64) (intact i64) (isolated i64) (required i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (= exited 1)
           (= code 0)
           (= settled 1)
           (= intact 1)
           (or (= isolated 0) (= isolated 1))
           (or (= required 0) (and (= required 1) (= isolated 1)))) 1 0))

(defthm acceptance-contract ((exited i64) (code i64) (settled i64) (intact i64) (isolated i64) (required i64))
  (= (acceptance exited code settled intact isolated required)
     (if (or (not (= exited 1))
             (not (= code 0))
             (not (= settled 1))
             (not (= intact 1))
             (not (or (= isolated 0) (= isolated 1)))
             (not (or (= required 0) (and (= required 1) (= isolated 1))))) 0 1)))

(print (if (= (argc) 6)
  (acceptance
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1) (arg-int-or 4 -1) (arg-int-or 5 -1)) 0))
