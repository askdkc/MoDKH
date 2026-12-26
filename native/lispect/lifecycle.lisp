;; 0 queued, 1 running, 2 waiting, 3 suspended, 4 complete, 5 failed, 6 cancelled, 7 unknown, 8 reconciling, 9 retryable.
(defun lifecycle ((prior i64) (next i64)) i64
  (ensures (and (>= result 0) (<= result 1)))
  (if (or (and (= prior 0) (or (= next 1) (= next 6)))
          (and (= prior 1) (or (= next 2) (= next 3) (= next 4) (= next 5) (= next 6) (= next 7)))
          (and (= prior 2) (or (= next 1) (= next 3) (= next 6) (= next 7)))
          (and (= prior 3) (or (= next 0) (= next 6)))
          (and (= prior 7) (= next 8))
          (and (= prior 8) (or (= next 3) (= next 4) (= next 5) (= next 9)))
          (and (= prior 9) (or (= next 0) (= next 6)))) 1 0))

(defthm lifecycle-contract ((prior i64) (next i64))
  (and (= (lifecycle 7 8) 1)
       (= (lifecycle 7 1) 0)
       (or (= (lifecycle prior next) 0)
           (and (>= prior 0) (<= prior 9) (>= next 0) (<= next 9)
                (or (not (= prior 7)) (= next 8))
                (or (not (= next 1)) (= prior 0) (= prior 2))
                (or (< prior 4) (> prior 6))))))

(defthm lifecycle-reconciliation-contract ((next i64))
  (= (lifecycle 8 next) (if (or (= next 3) (= next 4) (= next 5) (= next 9)) 1 0)))

(print (if (= (argc) 2)
  (lifecycle
    (arg-int-or 0 -1) (arg-int-or 1 -1)) 0))
