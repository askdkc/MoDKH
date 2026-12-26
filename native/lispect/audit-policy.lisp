;; Only 1 grants permission. Unknown inputs fail closed.
(defun audit-policy ((required i64) (effect i64) (confirmed i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (or (= required 0) (= required 1))
           (or (= effect 0) (= effect 1))
           (or (= confirmed 0) (= confirmed 1))
           (or (= required 0) (= effect 0) (= confirmed 1))) 1 0))

(defthm audit-policy-contract ((required i64) (effect i64) (confirmed i64))
  (= (audit-policy required effect confirmed)
     (if (or (not (or (= required 0) (= required 1)))
             (not (or (= effect 0) (= effect 1)))
             (not (or (= confirmed 0) (= confirmed 1)))
             (not (or (= required 0) (= effect 0) (= confirmed 1)))) 0 1)))

(print (if (= (argc) 3)
  (audit-policy
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)) 0))
