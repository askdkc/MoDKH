;; One line per argument. Emit only roles, never values or credentials.
(defun option ((s str)) bool
  (and (>= (bytes s) 2) (= (slice s 0 2) "--")))

(defun role ((s str) (has-command bool) (has-value bool)) str
  (cond ((or (= s "-h") (= s "--help")) "help")
        ((or (= s "-v") (= s "--version")) "version")
        ((= s "--install-lean") "install-lean")
        ((= s "--apikey") (if has-value "key" "missing"))
        ((and (>= (bytes s) 9) (= (slice s 0 9) "--apikey=")) "attached")
        ((option s) (if has-value "pair" "flag"))
        (has-command "positional")
        (else "command")))

(defun arguments ((input str)) node
  (let ((items (node "")))
    (fold (i 0 (bytes input)) (start 0)
      (if (= (byte-at input i) 10)
          (progn (push! items (node (slice input start i))) (+ i 1))
          start))
    items))

(defun parse ((items node)) unit
  ;; States 0 and 1 track the command. Adding 2 consumes an option value.
  (let ((n (size items)))
    (fold (i 0 n) (state 0)
      (if (>= state 2) (- state 2)
          (let* ((next (+ i 1))
                 (value (and (< next n) (not (option (tag (at items next))))))
                 (kind (role (tag (at items i)) (= state 1) value)))
            (print kind)
            (cond ((= kind "command") 1)
                  ((or (= kind "pair") (= kind "key")) (+ state 2))
                  (else state)))))
    (write "")))

(parse (arguments (read-file "-")))
