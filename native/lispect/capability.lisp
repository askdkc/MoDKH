;; Only 1 grants permission. Unknown inputs fail closed.
(defun capability ((known i64) (resource i64) (action i64) (denied i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (= known 1)
           (= resource 1)
           (= action 1)
           (= denied 0)) 1 0))

(defthm capability-contract ((known i64) (resource i64) (action i64) (denied i64))
  (= (capability known resource action denied)
     (if (or (not (= known 1))
             (not (= resource 1))
             (not (= action 1))
             (not (= denied 0))) 0 1)))

(print (if (= (argc) 4)
  (capability
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1)) 0))
