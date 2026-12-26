;; 0 running, 1 requested, 2 revoking, 3 draining, 4 stopped.
(defun emergency-stop ((prior i64) (next i64) (pending i64) (explicit i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (and (>= pending 0) (or (= explicit 0) (= explicit 1))
           (or (and (>= prior 0) (< prior 3) (= next (+ prior 1)))
               (and (= prior 3) (= next 4) (= pending 0))
               (and (= prior 4) (= next 0) (= explicit 1)))) 1 0))

(defthm emergency-stop-contract ((prior i64) (next i64) (pending i64) (explicit i64))
  (or (= (emergency-stop prior next pending explicit) 0)
      (and (or (not (= next 4)) (and (= prior 3) (= pending 0)))
           (or (not (= next 0)) (and (= prior 4) (= explicit 1))))))

(print (if (= (argc) 4)
  (emergency-stop
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1)) 0))
