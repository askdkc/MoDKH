;; Only 1 grants permission. Unknown inputs fail closed.
(defun lease ((owner i64) (presented i64) (current i64) (now i64) (expires i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (= owner 1)
           (> current 0)
           (= current presented)
           (>= now 0)
           (< now expires)) 1 0))

(defthm lease-contract ((owner i64) (presented i64) (current i64) (now i64) (expires i64))
  (= (lease owner presented current now expires)
     (if (or (not (= owner 1))
             (not (> current 0))
             (not (= current presented))
             (not (>= now 0))
             (not (< now expires))) 0 1)))

(print (if (= (argc) 5)
  (lease
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1) (arg-int-or 4 -1)) 0))
