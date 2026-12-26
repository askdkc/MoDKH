;; Reject negative limits. Otherwise return the tightest ceiling.
(defun scheduler ((requested i64) (memory i64) (provider i64) (cpu i64)) i64
  (ensures (and (>= result 0) (or (= result 0) (and (<= result requested) (<= result memory) (<= result provider) (<= result cpu)))))
  (let ((a (if (< requested memory) requested memory))
        (b (if (< provider cpu) provider cpu)))
    (if (or (< a 0) (< b 0)) 0 (if (< a b) a b))))

(defthm scheduler-contract ((requested i64) (memory i64) (provider i64) (cpu i64))
  (let ((n (scheduler requested memory provider cpu)))
    (if (or (< requested 0) (< memory 0) (< provider 0) (< cpu 0))
        (= n 0)
        (and (<= n requested) (<= n memory) (<= n provider) (<= n cpu)
             (or (= n requested) (= n memory) (= n provider) (= n cpu))))))

(print (if (= (argc) 4)
  (scheduler
    (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
    (arg-int-or 3 -1)) 0))
