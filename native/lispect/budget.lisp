;; Remaining tokens, cost units and milliseconds before admission.
(defun budget ((tokens i64) (cost i64) (time i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (> tokens 0)
           (> cost 0)
           (> time 0)) 1 0))

(defthm budget-contract ((tokens i64) (cost i64) (time i64))
  (= (budget tokens cost time)
     (if (or (not (> tokens 0))
             (not (> cost 0))
             (not (> time 0))) 0 1)))

(print (if (= (argc) 3)
  (budget
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)) 0))
