;; 0 review, 1 foreground suite succeeded, 2 syntax checked after a finding.
;; check: 0 no command, 1 successful suite, 2 other or uncertain.
(defun gate ((single i64) (check i64) (checked-fix i64)) i64
  (ensures (and (>= result 0) (<= result 2)))
  (cond ((/= single 1) 0)
        ((= check 1) 1)
        ((and (= check 0) (= checked-fix 1)) 2)
        (else 0)))

(defthm skip-only-eligible ((single i64) (check i64) (checked-fix i64))
  (= (> (gate single check checked-fix) 0)
     (and (= single 1) (or (= check 1) (and (= check 0) (= checked-fix 1))))))

(print (if (= (argc) 3)
  (gate (arg-int-or 0 0) (arg-int-or 1 2) (arg-int-or 2 0)) 0))
