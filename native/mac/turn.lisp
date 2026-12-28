;; Finish codes: 0 missing/error, 1 aborted, 2 length, 3 stop, 4 tool-calls.
;; Decisions: 0 fail, 1 interrupt, 2 handle truncation, 3 answer, 4 execute.
(defun turn ((finish i64) (cancelled i64) (calls i64) (reporting i64)) i64
  (ensures (and (>= result 0) (<= result 4)))
  (cond ((or (/= cancelled 0) (= finish 1)) 1)
        ((= finish 2) 2)
        ((or (< calls 0) (< finish 3) (> finish 4)) 0)
        ((or (= calls 0) (/= reporting 0)) 3)
        (else 4)))

(defthm execute-only-complete ((finish i64) (cancelled i64) (calls i64) (reporting i64))
  (= (= (turn finish cancelled calls reporting) 4)
     (and (= cancelled 0) (or (= finish 3) (= finish 4)) (> calls 0) (= reporting 0))))

(print (if (= (argc) 4)
  (turn (arg-int-or 0 0) (arg-int-or 1 1) (arg-int-or 2 -1) (arg-int-or 3 1)) 0))
