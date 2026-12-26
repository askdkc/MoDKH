;; Only 1 grants permission. Unknown inputs fail closed.
(defun delegation ((parent i64) (child i64) (revoked i64) (now i64) (expiry i64) (generation i64) (issued i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (= parent 1)
           (= child 1)
           (= revoked 0)
           (>= now 0)
           (< now expiry)
           (>= generation 0)
           (= generation issued)) 1 0))

(defthm delegation-contract ((parent i64) (child i64) (revoked i64) (now i64) (expiry i64) (generation i64) (issued i64))
  (= (delegation parent child revoked now expiry generation issued)
     (if (or (not (= parent 1))
             (not (= child 1))
             (not (= revoked 0))
             (not (>= now 0))
             (not (< now expiry))
             (not (>= generation 0))
             (not (= generation issued))) 0 1)))

(print (if (= (argc) 7)
  (delegation
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1) (arg-int-or 4 -1) (arg-int-or 5 -1)
    (arg-int-or 6 -1)) 0))
