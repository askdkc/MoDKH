;; 0 untrusted, 1 observed, 2 verified, 3 human approved. Join never promotes.
(defun information-flow ((left i64) (right i64)) i64
  (ensures (and (>= result 0) (<= result 3)))
  (if (and (>= left 0) (<= left 3) (>= right 0) (<= right 3))
      (if (< left right) left right) 0))

(defthm information-flow-contract ((left i64) (right i64))
  (= (information-flow left right)
     (cond ((or (< left 0) (> left 3) (< right 0) (> right 3)) 0)
           ((< right left) right) (else left))))

(print (if (= (argc) 2)
  (information-flow
    (arg-int-or 0 -1) (arg-int-or 1 -1)) 0))
