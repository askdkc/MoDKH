;; 0 deny, 1 allow, 2 require exact human approval.
(defun authorize ((grant i64) (denied i64) (budget i64) (running i64) (audit i64) (approval i64)) i64
  (ensures (and (>= result 0) (<= result 2)))
  (if (and (= grant 1) (= denied 0) (= budget 1) (= running 1) (= audit 1))
      (cond ((= approval 1) 1) ((= approval 0) 2) (else 0))
      0))

(defthm authority ((g i64) (d i64) (b i64) (r i64) (a i64) (p i64))
  (= (authorize g d b r a p)
     (if (or (not (= g 1)) (not (= d 0)) (not (= b 1)) (not (= r 1)) (not (= a 1))) 0
         (if (= p 0) 2 (if (= p 1) 1 0)))))

(print (if (= (argc) 6)
  (authorize (arg-int-or 0 -1) (arg-int-or 1 -1) (arg-int-or 2 -1)
             (arg-int-or 3 -1) (arg-int-or 4 -1) (arg-int-or 5 -1)) 0))
